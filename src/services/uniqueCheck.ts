/**
 * 唯一性校验（失焦实时校验 + 提交前兜底）。
 *
 * 判定策略（两级，先准后全）：
 * 1. **服务端精确过滤**（主路径，与表大小无关）：用 getRecords 的 filter 让飞书服务端按「等于」筛出命中记录，
 *    再对返回的记录做本地归一化严格比对确认 —— 2 万条、20 万条的表都是一次请求，不会因为扫描上限漏判。
 *    - 返回的记录里能找到严格相等的值 → 判重复；
 *    - 返回的记录只是「包含」该值 → 说明过滤生效但无精确重复 → 判不重复；
 *    - 返回的记录与该值毫无关系（或接口报错）→ 判定为该环境不支持过滤 → 回退第 2 路。
 * 2. **整列分页全量拉取**（兜底）：优先 `field.getFieldValueListByPage`（只取这一列，payload 最小，
 *    且 `stringValue:true` 直接拿字符串，避免单元格结构差异导致解析为空），失败再回退
 *    `getRecordsByPage` / `getRecords`。结果按「表+字段」缓存。
 *
 * 历史坑（勿回退）：
 * - SDK 的 `getRecords` 单次 pageSize **最大 200**，传 500 属非法参数；
 * - 曾经的 `MAX_RECORDS = 20000` 扫描上限会让 2 万+ 行的表漏判（现已改为 20 万，且主路径不依赖扫描）。
 *
 * 比较规则：转文本 → 去首尾空格 → 不区分大小写。
 *
 * 并发边界（多人同时录入，必须读）：
 * 1. 本模块所有缓存都是**进程内**的 —— 插件跑在每个用户自己的浏览器里，
 *    缓存只属于当前用户，看不到别的用户写了什么，也收不到跨用户变更通知。
 *    所以：「重复=true」可以短期缓存（重复是稳定事实）；「不重复=false」**绝不能缓存**
 *    （别人随时可能写入，缓存它会让本进程长期误放行 → 重复数据）。
 * 2. 残余窗口：`checkDuplicates`（查重）与 `addRecord`（写入）之间没有任何锁，
 *    两个人若在几毫秒内提交同一个值，都可能通过查重。飞书 Bitable 未提供事务/悲观锁，
 *    插件层只能缩小窗口、**无法彻底消除**。
 * 3. 根治手段在平台侧：对该字段开启飞书原生「字段校验 → 唯一值」，
 *    由服务端强校验（重复时返回 1252012），才能真正确保唯一。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import {
  ConditionalState,
  FieldConfig,
  FieldError,
  FormPluginConfig,
  FormValues,
  UNIQUE_CHECKABLE_TYPES,
} from '../types';
import { isEmptyValue, isHiddenField } from '../utils/validator';
import { classifySdkError } from '../utils/permError';
import { getBase, getTableStrict } from './appContext';
import { dupApiIdOf, type CustomerApiLike } from '../utils/customerLookup';
/**
 * 🔴 查重口径（表内 / 档案库 / 无）的**唯一定义源**在 `utils/configEntry.dupModeOf`。
 *   `isUniqueChecked` 消费它来裁决「表内校验是否让位给档案库判重」（二选一铁律）。
 *   依赖方向安全：configEntry 不 import uniqueCheck（只 import optionRef/formFieldRef/customerLookup）。
 */
import { dupModeOf } from '../utils/configEntry';

/** 分页大小（飞书 SDK 单次上限就是 200，不可超过） */
const PAGE_SIZE = 200;
/** 全量扫描的条数上限（兜底路径的安全阀；主路径不依赖它） */
export const MAX_RECORDS = 200_000;
/** 预加载探测阈值：表记录数超过这个值就不预先全量拉取，直接用服务端过滤判定 */
export const FULL_SCAN_TOTAL_LIMIT = 5_000;

export interface ExistingSet {
  ok: boolean;
  /** 归一化后的已有取值集合 */
  values: Set<string>;
  /** 实际扫描的记录数 */
  scanned: number;
  /** 是否因达到上限被截断（截断后校验可能不完整） */
  truncated: boolean;
  /** 表太大、未做全量扫描（走服务端过滤判定） */
  skipped?: boolean;
  /** 读取失败原因（ok=false） */
  reason?: string;
  /** 读取失败时的建议动作 */
  action?: string;
}

export interface DuplicateFailure {
  tableId: string;
  fieldId: string;
  label: string;
  reason: string;
}

export interface DuplicateCheckResult {
  errors: FieldError[];
  failures: DuplicateFailure[];
}

export type UniqueStatus = 'ok' | 'dup' | 'error';

export interface SingleCheckResult {
  status: UniqueStatus;
  /** 展示给用户的提示 */
  message: string;
  /** 读取失败时的详细原因（status=error） */
  detail?: string;
  /** 因达到上限截断导致校验可能不完整 */
  truncated?: boolean;
}

/** 模块级缓存：同一「表+字段」只全量拉一次 */
const cache = new Map<string, Promise<ExistingSet>>();
/**
 * 全量集合缓存的写入时间，用于 TTL 判定。
 *
 * 并发场景（多人同时录入）：全量集合是本进程拉的一份**快照**，
 * 看不到别人之后写入的记录。永不过期会让「别人刚提交的值」长期被判可用 → 重复数据。
 * 因此给它一个较短的保鲜期，过期后重新拉。
 */
const cacheAt = new Map<string, number>();
/**
 * 全量集合缓存的保鲜期（毫秒）。
 * 用可变变量而非 const，是为了让测试能把它改小以真实验证 TTL 行为
 * （否则只能靠「断言源码里有 TTL」这种证明不了运行时行为的弱断言）。
 */
export let FULL_CACHE_TTL_MS = 60_000;
/** 仅供测试：临时设定 TTL */
export function __setFullCacheTtlForTest(ms: number): void {
  FULL_CACHE_TTL_MS = ms;
}
/**
 * 服务端过滤判定结果缓存（同一值不重复请求）。
 *
 * ⚠️ 只能缓存「重复=true」的肯定结果，不能缓存「不重复=false」。
 *
 * 原因（多人并发场景的真实缺陷）：本插件跑在每个用户自己的浏览器进程里，
 * 这个缓存**只属于当前用户**，看不到别的用户刚提交的记录。
 * 缓存「不重复」会让 A 用户查过的值在 B 用户提交后仍然判「可用」——
 * 而 A 自己的进程里永远收不到 B 的写入通知，缓存也就永远不会失效。
 * 实测复现：① 空表查 001 → 可用；② 表里落了 001 后同进程再查 → 仍「可用」（错）；
 *          ③ 清缓存后 → 「已存在」（对）。
 * 因此这里只保留「确实重复」的短期结论（重复是稳定事实，不会因为别人写入而变假），
 * 「不重复」每次实时问服务端（一次带 filter 的轻量请求）。
 */
const filterCache = new Map<string, { hit: true; at: number }>();
const FILTER_CACHE_MAX = 500;
/** 「重复」结论的最长保留时间（毫秒）：跨用户删除记录后也要能自愈 */
const FILTER_HIT_TTL_MS = 30_000;

const cacheKey = (tableId: string, fieldId: string) => `${tableId}::${fieldId}`;
const filterCacheKey = (tableId: string, fieldId: string, n: string) =>
  `${tableId}::${fieldId}::${n}`;

/** 清空缓存（切换数据源 / 需要强制刷新时调用） */
export function invalidateExistingCache(tableId?: string, fieldId?: string): void {
  filterCache.clear();
  if (!tableId) {
    cache.clear();
    cacheAt.clear();
    return;
  }
  if (fieldId) {
    cache.delete(cacheKey(tableId, fieldId));
    cacheAt.delete(cacheKey(tableId, fieldId));
    return;
  }
  for (const k of [...cache.keys()]) {
    if (k.startsWith(`${tableId}::`)) {
      cache.delete(k);
      cacheAt.delete(k);
    }
  }
}

/**
 * 提交成功后：清掉该字段的过滤判定缓存。
 *
 * 注意：**不能**依赖它来感知别人的写入 —— 本进程只知道自己提交了什么。
 * 别人的写入靠「不缓存『不重复』结论」保证：每次提交都把值实时发到服务端问一次，
 * 从而看到别人在此期间写入的数据（缩小窗口，但无法彻底消除 —— 见文件头部「已知边界」）。
 */
export function noteSubmittedValues(tableId: string, fieldId: string, raws: unknown[]): void {
  for (const k of [...filterCache.keys()]) {
    if (k.startsWith(`${tableId}::${fieldId}::`)) filterCache.delete(k);
  }
  const p = cache.get(cacheKey(tableId, fieldId));
  if (!p) return; // 没缓存过就无需维护（下次会重新全量拉）
  p.then((s) => {
      if (!s.ok) return;
      for (const r of raws) {
        const n = normalizeForCompare(r);
        if (n) s.values.add(n);
      }
    })
    .catch(() => {
      /* 缓存加载失败则忽略 */
    });
}

/** 比较用归一化：转文本 → trim → 小写。非文本结构（对象）取 text/name。 */
export function normalizeForCompare(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.trim().toLowerCase();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).trim().toLowerCase();
  if (Array.isArray(v)) {
    return v
      .map((i) => normalizeForCompare(i))
      .filter(Boolean)
      .join(' ')
      .trim()
      .toLowerCase();
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text.trim().toLowerCase();
    if (typeof o.name === 'string') return o.name.trim().toLowerCase();
    if (typeof o.value === 'string') return o.value.trim().toLowerCase();
    return '';
  }
  return String(v).trim().toLowerCase();
}

/**
 * 该字段是否开启「表内唯一性校验」（配置开启 + 类型支持 + 未隐藏 + **查重口径是表内**）。
 *
 * 🔴🔴 2026-12-08 新增末条「口径」判定：唯一性校验与「客户档案库判重」是**二选一**
 *   （用户明确要求）。两者同时为真时（存量配置可能出现），`dupModeOf` 判为 `'library'`
 *   —— 此时**表内校验必须让位**，不能两条链路都跑：
 *     ① 同一份提交会打两次查重、弹两套提示，用户不知道该听哪条；
 *     ② 更糟的是「表内说重复、档案库说没有」这类**结论冲突**，界面上无法解释。
 *   ⇒ 让位是**刻意**的：口径由 `dupModeOf` 单点裁决，此处只消费它的结论，不自行判断。
 */
export function isUniqueChecked(
  field: FieldConfig,
  cond: ConditionalState,
  tableId: string,
  rowIndex?: number
): boolean {
  if (!field.unique?.enabled) return false;
  /**
   * 🔴 互斥守卫：已开启档案库判重（dupModeOf === 'library'）→ 表内校验让位。
   *   见上方长注释（口径必须单点裁决，两条链路不得同时跑）。
   */
  if (dupModeOf(field) === 'library') return false;
  if (!UNIQUE_CHECKABLE_TYPES.includes(field.fieldType)) return false;
  if (isHiddenField(cond, tableId, field.fieldId, rowIndex)) return false;
  return true;
}

/** 可用服务端「等于」过滤判重的字段类型（数值类过滤语义差异大，走全量兜底） */
const FILTERABLE_TYPES: FieldType[] = [
  FieldType.Text,
  FieldType.Phone,
  FieldType.Email,
  FieldType.Url,
  FieldType.Barcode,
];

function supportsFilter(fieldType?: FieldType): boolean {
  if (!fieldType) return true; // 未传类型时按文本过滤尝试
  return FILTERABLE_TYPES.includes(fieldType);
}

function filterValueOf(raw: unknown, fieldType?: FieldType): string | number | null {
  if (fieldType === FieldType.Number || fieldType === FieldType.Currency) {
    const num = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    return Number.isFinite(num) ? num : null;
  }
  return String(raw ?? '');
}

/**
 * 服务端精确过滤查重：一次请求，与表大小无关。
 * @returns true=已存在；false=不存在；undefined=该环境过滤不可用（需回退全量）
 */
async function filterFindDup(
  tableId: string,
  fieldId: string,
  n: string,
  raw: unknown,
  fieldType?: FieldType
): Promise<boolean | undefined> {
  const fv = filterValueOf(raw, fieldType);
  if (fv === null) return undefined;
  try {
    const table = await getTableStrict(tableId);
    const res: any = await table.getRecords({
      pageSize: 20,
      filter: {
        conjunction: 'and',
        conditions: [{ fieldId, operator: 'is', value: fv }],
      },
    } as any);
    const records: any[] = res?.records ?? [];
    if (records.length === 0) return false; // 服务端没筛到 → 无重复

    // 自证：过滤若生效，返回的记录必然「等于 / 包含」该值
    let contains = false;
    for (const rec of records) {
      const v = normalizeForCompare((rec?.fields as Record<string, unknown> | undefined)?.[fieldId]);
      if (v === n) return true; // 严格相等 → 确认重复
      if (n && v.includes(n)) contains = true;
    }
    // 有「包含」但无「相等」→ 过滤生效，只是没有精确重复
    // 返回的记录与该值毫无关系 → 过滤未生效，交给全量兜底
    return contains ? false : undefined;
  } catch (e) {
    console.warn(
      `[uniqueCheck] 服务端过滤查重不可用，回退全量扫描：${(e as Error)?.message ?? String(e)}`
    );
    return undefined;
  }
}

/** 分页遍历的通用循环：统一处理 hasMore / pageToken / 死循环保护 */
async function paginate(
  fetchPage: (token?: any) => Promise<{
    items: unknown[];
    hasMore: boolean;
    pageToken?: any;
    total?: number;
  }>,
  collect: (item: any) => void,
  opts?: { shouldAbort?: (total: number | undefined) => boolean }
): Promise<{ scanned: number; truncated: boolean; total?: number; aborted?: boolean }> {
  let scanned = 0;
  let truncated = false;
  let total: number | undefined;
  let pageToken: any;
  let guard = 0;

  do {
    const res = await fetchPage(pageToken);
    if (typeof res.total === 'number') total = res.total;
    // 拿到总数后发现超过阈值 → 立即停止，不再翻页（否则 2 万条要发上百次请求，
    // 还会把用户的失焦校验请求堵在队列后面 —— 这正是「第一次校验等很久」的根因）
    if (opts?.shouldAbort?.(total)) {
      return { scanned, truncated: false, total, aborted: true };
    }
    const items = res.items ?? [];
    if (items.length === 0) break;
    for (const it of items) {
      scanned += 1;
      collect(it);
      if (scanned >= MAX_RECORDS) {
        truncated = true;
        break;
      }
    }
    const next = res.hasMore && !truncated ? res.pageToken : undefined;
    guard += 1;
    // 死循环保护：token 没推进，或翻页次数异常多（>1000 页 = 20 万条）
    if (next !== undefined && (next === pageToken || guard > 1000)) {
      truncated = true;
      console.warn('[uniqueCheck] 分页游标未推进，已提前结束扫描（校验可能不完整）');
      break;
    }
    pageToken = next;
  } while (pageToken);

  return { scanned, truncated, total };
}

/**
 * 全量拉取某字段在数据表内的已有取值。
 * - 优先「整列取值」接口（payload 最小 + stringValue 直接拿字符串）；
 * - 逐级回退到 getRecordsByPage / getRecords（旧宿主兼容）。
 * - 同一「表+字段」并发调用复用同一个 Promise。
 */
export function loadAllExistingValues(
  tableId: string,
  fieldId: string,
  label?: string,
  opts?: { force?: boolean; totalLimit?: number }
): Promise<ExistingSet> {
  const key = cacheKey(tableId, fieldId);
  if (!opts?.force) {
    const hit = cache.get(key);
    if (hit) {
      const at = cacheAt.get(key) ?? 0;
      // ★ TTL：过期即重新拉，避免跨用户写入被长期漏判
      if (Date.now() - at < FULL_CACHE_TTL_MS) return hit;
      cache.delete(key);
      cacheAt.delete(key);
    }
  }

  const p = (async (): Promise<ExistingSet> => {
    const values = new Set<string>();
    const shouldSkip = (total: number | undefined) =>
      !!opts?.totalLimit && typeof total === 'number' && total > opts.totalLimit;

    const finish = (scanned: number, truncated: boolean, total?: number): ExistingSet => {
      // 表太大：不缓存空集合，标记为 skipped，改走服务端过滤
      if (shouldSkip(total)) {
        console.log(
          `[uniqueCheck] 字段「${label ?? fieldId}」共 ${total} 条记录，超过预加载阈值 ${opts?.totalLimit}，改用服务端过滤判定`
        );
        return { ok: true, values: new Set(), scanned: 0, truncated: false, skipped: true };
      }
      console.log(
        `[uniqueCheck] 全量扫描完成：字段「${label ?? fieldId}」共扫描 ${scanned} 条，${values.size} 个不同取值${truncated ? '（已截断，校验可能不完整）' : ''}`
      );
      return { ok: true, values, scanned, truncated };
    };

    try {
      const table = await getTableStrict(tableId);

      // —— 路径 1：整列取值（推荐）——
      try {
        const field: any = await (table as any).getField(fieldId);
        if (field?.getFieldValueListByPage) {
          const r = await paginate(
            async (token) => {
              const res: any = await field.getFieldValueListByPage({
                pageSize: PAGE_SIZE,
                stringValue: true,
                ...(token !== undefined ? { pageToken: token } : {}),
              });
              return {
                items: (res?.fieldValues ?? []) as Array<{ value: unknown }>,
                hasMore: !!res?.hasMore,
                pageToken: res?.pageToken,
                total: typeof res?.total === 'number' ? res.total : undefined,
              };
            },
            (item) => {
              const n = normalizeForCompare(item?.value);
              if (n) values.add(n);
            },
            { shouldAbort: shouldSkip }
          );
          return finish(r.scanned, r.truncated, r.total);
        }
      } catch (e) {
        console.warn(
          `[uniqueCheck] 整列取值接口不可用，回退记录分页：${(e as Error)?.message ?? String(e)}`
        );
      }

      // —— 路径 2/3：记录分页 ——
      const byPage: boolean = typeof (table as any).getRecordsByPage === 'function';
      const r = await paginate(
        async (token) => {
          const params: any = {
            pageSize: PAGE_SIZE,
            ...(token !== undefined ? { pageToken: token } : {}),
          };
          const res: any = byPage
            ? await (table as any).getRecordsByPage(params)
            : await (table as any).getRecords(params);
          return {
            items: (res?.records ?? []) as Array<{ fields?: Record<string, unknown> }>,
            hasMore: !!res?.hasMore,
            pageToken: res?.pageToken,
            total: typeof res?.total === 'number' ? res.total : undefined,
          };
        },
        (rec) => {
          const n = normalizeForCompare(rec?.fields?.[fieldId]);
          if (n) values.add(n);
        },
        { shouldAbort: shouldSkip }
      );
      return finish(r.scanned, r.truncated, r.total);
    } catch (e) {
      const c = classifySdkError(e, label || '该字段的已有数据');
      cache.delete(key); // 失败不缓存，允许下次重试
      return {
        ok: false,
        values: new Set<string>(),
        scanned: 0,
        truncated: false,
        reason: c.title,
        action: c.action,
      };
    }
  })();

  cache.set(key, p);
  cacheAt.set(key, Date.now());
  return p;
}

/**
 * 判定单个值是否与已有数据重复。
 * 先走服务端过滤（准确、与表大小无关）；过滤不可用再回退全量集合。
 *
 * 并发正确性：**「不重复」绝不缓存**（见 filterCache 注释）。
 * 「不重复」只是「此刻服务端看不到」，别人随时可能写入；
 * 本进程收不到跨用户变更通知，缓存它就会长期误放行 → 重复数据。
 */
async function isDuplicate(
  tableId: string,
  fieldId: string,
  raw: unknown,
  fieldType?: FieldType
): Promise<{ dup: boolean; truncated?: boolean; error?: { reason: string; action?: string } }> {
  const n = normalizeForCompare(raw);
  if (!n) return { dup: false };

  if (supportsFilter(fieldType)) {
    const fk = filterCacheKey(tableId, fieldId, n);
    // ① 只复用「确实重复」的结论，且有 TTL（别人删除记录后可自愈）
    const cachedHit = filterCache.get(fk);
    if (cachedHit && Date.now() - cachedHit.at < FILTER_HIT_TTL_MS) {
      return { dup: true };
    }
    if (cachedHit) filterCache.delete(fk);

    // ② 「是否重复」每次都实时问服务端（一次带 filter 的轻量请求）
    const r = await filterFindDup(tableId, fieldId, n, raw, fieldType).catch(() => undefined);
    if (r === true) {
      if (filterCache.size >= FILTER_CACHE_MAX) filterCache.clear();
      filterCache.set(fk, { hit: true, at: Date.now() });
      return { dup: true };
    }
    if (r === false) return { dup: false }; // ★ 刻意不缓存
    // undefined → 过滤不可用，继续走全量
  }

  let set = await loadAllExistingValues(tableId, fieldId);
  if (set.ok && set.skipped) {
    // 之前因表太大跳过全量，而过滤又不可用 → 强制全量拉一次
    set = await loadAllExistingValues(tableId, fieldId, undefined, { force: true });
  }
  if (!set.ok) {
    return {
      dup: false,
      error: { reason: set.reason ?? '读取已有数据失败', action: set.action },
    };
  }
  return { dup: set.values.has(n), truncated: set.truncated };
}

/**
 * 失焦时校验单个值是否与已有数据重复。
 * 空值直接返回 ok（不提示、不查表）。
 */
export async function checkOneValue(
  tableId: string,
  fieldId: string,
  raw: unknown,
  message?: string,
  fieldType?: FieldType
): Promise<SingleCheckResult> {
  if (isEmptyValue(raw)) return { status: 'ok', message: '' };

  const r = await isDuplicate(tableId, fieldId, raw, fieldType);
  if (r.error) {
    return {
      status: 'error',
      message: '无法校验',
      detail: `${r.error.reason}${r.error.action ? `。${r.error.action}` : ''}`,
    };
  }
  if (r.dup) {
    return {
      status: 'dup',
      message: message?.trim() || '已存在，请更换',
      truncated: r.truncated,
    };
  }
  return { status: 'ok', message: '可用', truncated: r.truncated };
}

/**
 * 提交前兜底查重：与表内已有数据比对 + 子表本次提交多行互查。
 * 与失焦校验共用同一判定逻辑（优先服务端过滤）。
 */
export async function checkDuplicates(
  config: FormPluginConfig,
  mainValues: FormValues,
  subValues: Record<string, FormValues[]>,
  cond: ConditionalState
): Promise<DuplicateCheckResult> {
  const errors: FieldError[] = [];
  const failures: DuplicateFailure[] = [];
  const labelOf = (f: FieldConfig) => f.label || f.fieldName || f.fieldId;

  // —— 1. 主表：与表内已有数据比对 ——
  const mainTableId = config.mainTable.tableId;
  for (const field of config.mainTable.fields) {
    if (!isUniqueChecked(field, cond, mainTableId)) continue;
    const raw = mainValues[field.fieldId];
    if (isEmptyValue(raw)) continue;

    const r = await isDuplicate(mainTableId, field.fieldId, raw, field.fieldType);
    if (r.error) {
      failures.push({
        tableId: mainTableId,
        fieldId: field.fieldId,
        label: labelOf(field),
        reason: `${r.error.reason}${r.error.action ? `。${r.error.action}` : ''}`,
      });
      continue;
    }
    if (r.dup) {
      errors.push({
        tableId: mainTableId,
        fieldId: field.fieldId,
        message: field.unique?.message?.trim() || '该值在数据表中已存在，请更换',
      });
    }
  }

  // —— 2. 子表：与表内已有数据比对 + 本次提交多行互查 ——
  for (const sub of config.subTables) {
    const pending = new Map<string, { value: string; rowIndex: number }>();
    const rows = subValues[sub.tableId] ?? [];

    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];
      for (const field of sub.fields) {
        if (!isUniqueChecked(field, cond, sub.tableId, rowIndex)) continue;
        const raw = row[field.fieldId];
        if (isEmptyValue(raw)) continue;
        const n = normalizeForCompare(raw);
        if (!n) continue;

        // 2.1 本次提交行间互查（报在后出现的行）
        const prev = pending.get(field.fieldId);
        if (prev && prev.value === n) {
          errors.push({
            tableId: sub.tableId,
            fieldId: field.fieldId,
            rowIndex,
            message: `与第 ${prev.rowIndex + 1} 条填写重复，请更换`,
          });
          continue;
        }
        pending.set(field.fieldId, { value: n, rowIndex });

        // 2.2 与表内已有数据比对
        const r = await isDuplicate(sub.tableId, field.fieldId, raw, field.fieldType);
        if (r.error) {
          if (!failures.some((f) => f.tableId === sub.tableId && f.fieldId === field.fieldId)) {
            failures.push({
              tableId: sub.tableId,
              fieldId: field.fieldId,
              label: labelOf(field),
              reason: `${r.error.reason}${r.error.action ? `。${r.error.action}` : ''}`,
            });
          }
          continue;
        }
        if (r.dup) {
          errors.push({
            tableId: sub.tableId,
            fieldId: field.fieldId,
            rowIndex,
            message: field.unique?.message?.trim() || '该值在数据表中已存在，请更换',
          });
        }
      }
    }
  }

  return { errors, failures };
}

// ============================================================================
// 客户档案库判重（外部查重，2026-12-04）
// ============================================================================

/** 一次外部判重里某个字段的结论（供提交链路汇总成提示框） */
export interface LibraryDupHit {
  tableId: string;
  fieldId: string;
  rowIndex?: number;
  label: string;
  /** 被判定的值（弹框里回显，让用户知道是哪一条） */
  value: string;
  /** 重复时的提示正文（配置者可自定义） */
  message: string;
}

/** 无法完成外部判重的字段（接口挂 / 契约残缺 / 结论取不到） */
export interface LibraryDupFailure {
  tableId: string;
  fieldId: string;
  rowIndex?: number;
  label: string;
  reason: string;
}

export interface LibraryDupResult {
  /** 命中重复（必须阻止提交并弹提示框） */
  hits: LibraryDupHit[];
  /** 无法校验（同样必须阻止提交，但提示措辞不同） */
  failures: LibraryDupFailure[];
  /** 实际发起判重的字段/值数量（0 = 没有字段开启，调用方可据此跳过提示） */
  checked: number;
}

/**
 * 取出「开启了外部判重」的字段及其待判定值 —— **纯函数**（不请求，便于单测与复用）。
 *
 * 开启条件（三者同时满足，缺一不发请求）：
 *   ① 字段开启了 `customerLookup`（否则它根本不是客户名录入）；
 *   ② 字段打开了 `checkDupInLibrary`；
 *   ③ 值非空。
 *
 * 🔴 为什么要求 ①：外部判重的地址与凭证来自「客户档案录入」的接口注册表。
 *   若某字段没配客户档案录入却想单独做外部判重，它连接口都解析不出来 ——
 *   与其在提交时抛「接口不可用」，不如从形态上就不收集它。
 *
 * ★ 「判重该用哪个接口」在本函数内**一次定死**（2026-12-07 新增），规则：
 *   · 配了 `customerLookup.dupApiId`（判重接口）→ **用它**（可与搜索接口是两个不同地址）；
 *   · 没配 → 回落 `customerLookup.apiId`（= 升级前行为：搜索与判重共用一个接口）；
 *   · 两者都留空 → 保持 undefined，由 `resolveCustomerApi` 按「只有一个接口」的
 *     缺省语义回落到第一个（存量单接口配置的最常见形态）。
 *   🔴 下游只认 `target.apiId`，**不再判第二次** —— 否则「谁才是判重接口」会有
 *   两个真相来源，迟早漂移成「界面显示 A、实际请求 B」。
 */
export function collectLibraryDupTargets(
  config: FormPluginConfig,
  mainValues: FormValues,
  subValues: Record<string, FormValues[]>,
  cond: ConditionalState
): {
  tableId: string;
  fieldId: string;
  rowIndex?: number;
  label: string;
  value: string;
  /** ★ 已解析好的**判重接口** id（`dupApiId ?? apiId`），下游直接喂给 `resolveApi` */
  apiId?: string;
}[] {
  const out: {
    tableId: string;
    fieldId: string;
    rowIndex?: number;
    label: string;
    value: string;
    apiId?: string;
  }[] = [];
  const labelOf = (f: FieldConfig) => f.label || f.fieldName || f.fieldId;
  /**
   * ★ 判重接口 id：**判重接口优先，回落搜索接口**（2026-12-07 新增）。
   *
   * 🔴 口径的**唯一定义源**在 `utils/customerLookup.dupApiIdOf()` ——
   *   「选中即查」（CustomerLookupInput）与配置面板显示也调同一个函数。
   *   此前此处内联写过一份 `f.customerLookup?.dupApiId ?? f.customerLookup?.apiId`，
   *   与另两处各写一遍 ⇒ 将来改口径极易只改一处（本项目反复踩过这个坑）。
   */
  const want = (f: FieldConfig, tableId: string, rowIndex?: number) => {
    if (f.customerLookup?.enabled !== true) return false;
    if (f.customerLookup?.checkDupInLibrary !== true) return false;
    // 隐藏字段的值不会入库，没必要判重（与表内查重的口径保持一致）
    if (isHiddenField(cond, tableId, f.fieldId)) return false;
    return true;
  };

  const mainTableId = config.mainTable.tableId;
  for (const f of config.mainTable.fields) {
    if (!want(f, mainTableId)) continue;
    const raw = mainValues[f.fieldId];
    if (isEmptyValue(raw)) continue;
    const v = String(raw ?? '').trim();
    if (!v) continue;
    out.push({
      tableId: mainTableId,
      fieldId: f.fieldId,
      label: labelOf(f),
      value: v,
      apiId: dupApiIdOf(f.customerLookup),
    });
  }

  for (const sub of config.subTables) {
    const rows = subValues[sub.tableId] ?? [];
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];
      for (const f of sub.fields) {
        if (!want(f, sub.tableId, rowIndex)) continue;
        const raw = row?.[f.fieldId];
        if (isEmptyValue(raw)) continue;
        const v = String(raw ?? '').trim();
        if (!v) continue;
        out.push({
          tableId: sub.tableId,
          fieldId: f.fieldId,
          rowIndex,
          label: labelOf(f),
          value: v,
          apiId: dupApiIdOf(f.customerLookup),
        });
      }
    }
  }
  return out;
}

/**
 * 批量做外部判重（提交前调用）。
 *
 * 🔴 与「表内查重」的关系：**两者都要过**（用户明确选择）。
 *   本函数只负责外部这一半，调用方把两边的结论**并列**判定 ——
 *   任何一边说重复 / 无法校验，都阻止写入。
 *
 * 🔴 失败必须**显式**返回 failures，绝不吞成「通过」：
 *   接口挂了却放行，会让人以为校验过了，实际外部根本没核对上；
 *   而这类漏放出去的重复数据，事后极难追溯（谁也不知道当时接口是不是好的）。
 *
 * @param resolveApi 由调用方注入「apiId → 接口」的解析（本模块不直接依赖接口注册表结构）。
 *   🔴 传入的 id 已是**判重接口 id**（`dupApiId ?? apiId`，见 `collectLibraryDupTargets`），
 *     因此注入的实现只管按 id 精确解析，**不要在实现里再回落到搜索接口** ——
 *     那会让「配置者显式选了判重接口、实际却用了搜索接口」这种错无声发生。
 */
export async function checkLibraryDuplicates(
  config: FormPluginConfig,
  mainValues: FormValues,
  subValues: Record<string, FormValues[]>,
  cond: ConditionalState,
  resolveApi: (apiId?: string) => CustomerApiLike | null,
  checkOne: (api: CustomerApiLike, value: string) => Promise<{
    verdict: 'dup' | 'clear' | 'unknown';
    message: string;
    reason?: string;
  }>
): Promise<LibraryDupResult> {
  const targets = collectLibraryDupTargets(config, mainValues, subValues, cond);
  const hits: LibraryDupHit[] = [];
  const failures: LibraryDupFailure[] = [];

  for (const t of targets) {
    const api = resolveApi(t.apiId);
    const r = await checkOne(api as CustomerApiLike, t.value);
    if (r.verdict === 'dup') {
      hits.push({
        tableId: t.tableId,
        fieldId: t.fieldId,
        rowIndex: t.rowIndex,
        label: t.label,
        value: t.value,
        message: r.message || '此客户已存在',
      });
    } else if (r.verdict === 'unknown') {
      failures.push({
        tableId: t.tableId,
        fieldId: t.fieldId,
        rowIndex: t.rowIndex,
        label: t.label,
        reason: r.reason || '无法判定客户是否已存在',
      });
    }
  }
  return { hits, failures, checked: targets.length };
}
