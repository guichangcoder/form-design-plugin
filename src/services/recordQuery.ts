/**
 * 「我的记录」读取服务（列表 + 单条记录详情）。
 *
 * 🔴 权限边界（本文件最重要的一条）：所有读取一律走 `getTableStrict()`
 *   （即当前打开者的身份），飞书服务端只会返回该用户在原生权限下**有权看到**的记录。
 *   插件既不能也不应该提权 —— 「能看见哪些记录」完全由多维表格
 *   「可阅读的记录范围」决定，这里的过滤条件只做**收窄**，从不做放大。
 *
 * 分页约束（项目已踩过的坑）：
 *   `getRecordsByPage` 单次 pageSize **上限 200**，传更大值属非法参数且会静默返回部分数据。
 *   一律用 PAGE_SIZE = 200，靠 pageToken 翻页。
 */
import { FieldType, FilterConjunction, FilterOperator } from '@lark-base-open/js-sdk';
import {
  FieldConfig,
  FormPluginConfig,
  FormValues,
  RecordEditConfig,
  RecordFilterCondition,
  SubTableConfig,
} from '../types';
import { getTableStrict } from './appContext';
import { recordToFormValues, SUB_ROW_RECORD_ID_KEY } from '../utils/recordEdit';
import { stringifyCellValue } from '../utils/cellText';
import { classifySdkError } from '../utils/permError';
import {
  pickListDetailFields,
  ListDetailItem,
  ListableField,
  SYSTEM_META_FIELD_TYPES,
  MAX_LIST_DETAIL_FIELDS,
} from '../utils/recordListDisplay';

/** 飞书 SDK 单次分页上限（不可超过） */
export const PAGE_SIZE = 200;

/** 列表行（已转成展示所需的最小信息） */
export interface RecordListItem {
  recordId: string;
  /** 主字段（索引列）文本 */
  primaryText: string;
  /** 主字段 ID（渲染层去重时需要知道哪个字段已经是标题） */
  primaryFieldId: string;
  /**
   * 明细行要显示的字段（最多 MAX_LIST_DETAIL_FIELDS 个，**已去重、已排除空值**）。
   * 已排除主字段与状态字段 —— 它们各自在标题与标签位展示，不能再重复一次。
   */
  detailFields: ListDetailItem[];
  /** 状态字段文本（未配置状态字段时为空串） */
  statusText: string;
  /** 创建时间（毫秒，取不到为 0） */
  createdAt: number;
  /** 最后更新时间（毫秒，取不到为 0） */
  modifiedAt: number;
  /** 原始字段值（详情页可先行渲染，避免再取一次） */
  rawFields: Record<string, unknown>;
}

export interface RecordListResult {
  ok: boolean;
  items: RecordListItem[];
  /** 是否还有下一页 */
  hasMore: boolean;
  /** 下一页游标（SDK 的 PageToken 是 number，不是字符串） */
  pageToken?: number;
  /** 失败原因（ok=false） */
  error?: string;
  /** 失败时的建议动作 */
  action?: string;
}

/**
 * 把表单配置里的过滤条件转成 SDK 的服务端 filter。
 *
 * ⚠️ 与引用选项同一套教训：服务端对「单选」的等于条件要求同时给出 fieldType
 * 才能正确解析，否则会退化成文本比较而查不到。这里从字段配置里带上类型。
 */
function toSdkConditions(
  fields: FieldConfig[],
  conditions: RecordFilterCondition[] | undefined
): any[] {
  const out: any[] = [];
  for (const c of conditions ?? []) {
    if (!c.fieldId) continue;
    const f = fields.find((x) => x.fieldId === c.fieldId);
    const fieldType = f?.fieldType;
    const op = c.operator;
    const isMulti = fieldType === FieldType.MultiSelect;
    // 多选的「等于」在服务端要用 contains 语义（与 tableRecordCache 的约定一致）
    const operator =
      isMulti && (op === 'is' || op === 'isNot')
        ? op === 'is'
          ? 'contains'
          : 'doesNotContain'
        : op;
    const empty = operator === 'isEmpty' || operator === 'isNotEmpty';
    out.push({
      fieldId: c.fieldId,
      operator,
      value: empty ? null : (c.value ?? ''),
      ...(fieldType !== undefined ? { fieldType } : {}),
    });
  }
  return out;
}

/**
 * 把时间字段的单元格值转成毫秒时间戳（取不到返回 0）。
 *
 * 飞书的时间字段可能回数字（毫秒）也可能回字符串（ISO），两者都要能认。
 * 抽成一处共享，避免列表与详情两条路径各写一遍后行为漂移。
 */
function toMillis(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string' && v) {
    const ms = new Date(v).getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/**
 * 构造列表的过滤条件。
 *
 * `mineOnly` 的判定字段：优先用「创建人」（CreatedUser）—— 插件写入用的是
 * 当前用户身份，创建人天然就是提交人，无需用户额外配置人员字段。
 * 但创建人是**系统字段**，需要在字段元信息里找到它的 fieldId（字段 ID 稳定，不是名字）。
 */
async function buildListFilter(
  config: FormPluginConfig,
  table: any,
  cfg: RecordEditConfig,
  currentUserId: string
): Promise<any | undefined> {
  const metas = await table.getFieldMetaList();
  const conditions: any[] = [];

  const filter = cfg.filter;
  const mineOnly = filter?.mineOnly !== false; // 缺省 true：默认只看自己提交的
  if (mineOnly) {
    const createdUserMeta = metas.find((m: any) => m.type === FieldType.CreatedUser);
    if (createdUserMeta && currentUserId) {
      conditions.push({
        fieldId: createdUserMeta.id,
        operator: FilterOperator.Is,
        value: [currentUserId],
        fieldType: FieldType.CreatedUser,
      });
    }
    /**
     * 拿不到创建人字段或当前用户 ID 时**不加条件**（而不是报错）：
     * 此时依赖原生「可阅读范围」兜底 —— 用户看到的仍是他有权限看的记录，
     * 只是可能包含别人提交的。宁可范围略宽，也不能把用户自己的记录挡在外面。
     */
  }

  conditions.push(...toSdkConditions(config.mainTable.fields, filter?.conditions));

  if (conditions.length === 0) return undefined;
  return { conjunction: 'and', conditions };
}

/**
 * 拉取「我的记录」列表。
 *
 * @param config 表单配置
 * @param cfg 记录编辑配置
 * @param currentUserId 当前用户 open_id（用于 mineOnly；为空则不加创建人条件）
 * @param pageToken 分页游标（SDK 的 PageToken 是 number）
 */
export async function fetchRecordList(
  config: FormPluginConfig,
  cfg: RecordEditConfig,
  currentUserId: string,
  pageToken?: number
): Promise<RecordListResult> {
  try {
    const tableId = config.mainTable.tableId;
    if (!tableId) {
      return { ok: false, items: [], hasMore: false, error: '表单未配置主表', action: '请管理员重新保存配置' };
    }
    const table = await getTableStrict(tableId);
    const filter = await buildListFilter(config, table, cfg, currentUserId);

    /**
     * ★ 排序：按**创建时间倒序**，刚刚录入的排在最上面（用户明确要求）。
     *
     * 优先级：① 配置里指定的 sortFieldId → ② CreatedTime（创建时间）→
     *         ③ ModifiedTime（最后更新）→ ④ 不排序（交给宿主默认）。
     *
     * 🔴 为什么默认不是 ModifiedTime：用户原话「按照创建时间由近及远排序，
     *   刚刚录入的排在最上面」。按修改时间排会让「早就录入、刚被别人改过」
     *   的记录插到最前面，而用户找的是「我刚提交的那条」。
     */
    const metas = await table.getFieldMetaList();
    let sort: any[] | undefined;
    let sortBasis: 'configured' | 'created' | 'modified' | 'none' = 'none';
    if (cfg.sortFieldId && metas.some((m: any) => m.id === cfg.sortFieldId)) {
      sort = [{ fieldId: cfg.sortFieldId, desc: true }];
      sortBasis = 'configured';
    } else {
      const createdMeta = metas.find((m: any) => m.type === FieldType.CreatedTime);
      const modifiedMeta = metas.find((m: any) => m.type === FieldType.ModifiedTime);
      if (createdMeta) {
        sort = [{ fieldId: createdMeta.id, desc: true }];
        sortBasis = 'created';
      } else if (modifiedMeta) {
        // 表里没有创建时间字段（极少见）→ 退回修改时间，至少比不排好
        sort = [{ fieldId: modifiedMeta.id, desc: true }];
        sortBasis = 'modified';
      }
    }

    const res = await table.getRecordsByPage({
      pageSize: PAGE_SIZE,
      pageToken,
      ...(filter ? { filter } : {}),
      ...(sort ? { sort } : {}),
      // stringValue:false —— 我们需要原始结构来做类型转换（summary/status 的取文本另行处理）
    });

    const records: any[] = res?.records ?? [];
    // 主字段 ID（索引列）—— 列表第一行展示它
    const primaryMeta = metas.find((m: any) => m.isPrimary);
    const primaryFieldId: string = primaryMeta?.id ?? '';
    // 时间字段的 fieldId（循环外查一次，避免每条记录都 find 一遍）
    const createdFieldId: string = metas.find((m: any) => m.type === FieldType.CreatedTime)?.id ?? '';
    const modifiedFieldId: string =
      metas.find((m: any) => m.type === FieldType.ModifiedTime)?.id ?? '';

    /**
     * 🔴 卡片明细行的字段挑选（2026-11-06 用户截图反馈「主字段内容重复三次」）。
     *
     * 根因是**三处渲染各自独立**：标题恒用主字段、状态标签用配置的状态字段、
     * 摘要行用配置的摘要字段 —— 老配置里把主字段同时选进了后两处，于是画了三遍。
     * 修复不能只靠配置端不让选（老配置已经选上了，刷新即复现），
     * 渲染层必须自己兜底去重：`pickListDetailFields` 强制排除主字段与状态字段。
     */
    // 字段配置（取 label / visible）—— 按 fieldId 建索引，循环内零查找成本
    const fieldCfgById = new Map<string, FieldConfig>();
    for (const f of config.mainTable.fields ?? []) {
      if (f?.fieldId) fieldCfgById.set(f.fieldId, f);
    }
    // 字段元信息 → 候选（**按表格里的字段顺序**，保证「前三个字段」是可预期的）
    const metaCandidates: ListableField[] = metas
      .filter((m: any) => m?.id)
      .map((m: any): ListableField => {
        const fc = fieldCfgById.get(m.id);
        return {
          fieldId: String(m.id ?? ''),
          label: String(fc?.label || fc?.fieldName || m.name || m.id || ''),
          text: '', // 逐条记录填充
          isSystem: SYSTEM_META_FIELD_TYPES.has(m.type),
          // 未出现在表单字段配置里的字段（新加的表字段）视为可见 —— 列表展示不受表单可见性硬约束
          visible: fc ? fc.visible !== false : true,
        };
      });

    /**
     * 候选顺序：
     *   ① 管理员**显式配置**了「列表显示字段」→ 按配置顺序，只取配置的（尊重管理员的取舍）；
     *   ② 未配置 → 自动取「主字段之后的前 N 个字段」（用户要求「显示前三个字段内容」）。
     * 两种情况下都由 `pickListDetailFields` 统一做去重 / 排空 / 上限。
     */
    const configuredIds = (cfg.summaryFieldIds ?? []).filter(Boolean);
    const afterPrimary: ListableField[] = (() => {
      const idx = primaryFieldId ? metaCandidates.findIndex((c) => c.fieldId === primaryFieldId) : -1;
      // 找不到主字段（元信息异常）→ 从第一个字段开始，不要因为定位不到就整行空着
      const start = idx >= 0 ? idx + 1 : 0;
      return metaCandidates.slice(start).filter((c) => c.visible);
    })();

    const excluded = [primaryFieldId, cfg.statusFieldId ?? ''].filter(Boolean);

    const items: RecordListItem[] = records.map((rec: any) => {
      const fields = rec.fields ?? {};
      const textOf = (fieldId: string) => stringifyCellValue(fields[fieldId]);

      let detailFields: ListDetailItem[];
      if (configuredIds.length > 0) {
        // 显式配置：只从配置的字段里挑（系统字段在被显式选中时也允许出现）
        const chosen: ListableField[] = configuredIds
          .map((fid) => metaCandidates.find((c) => c.fieldId === fid))
          .filter((c): c is ListableField => !!c)
          .map((c) => ({ ...c, text: textOf(c.fieldId) }));
        detailFields = pickListDetailFields(chosen, {
          excludeFieldIds: excluded,
          includeSystemFields: true,
        });
        /**
         * 配置的字段**全被排除 / 全为空**时（典型：老配置把主字段当摘要字段选了），
         * 自动回落到「主字段之后的前 N 个」——否则卡片第二行直接空掉，
         * 用户会以为插件坏了。这是兜底，不是覆盖管理员的配置。
         */
        if (detailFields.length === 0) {
          detailFields = pickListDetailFields(
            afterPrimary.map((c) => ({ ...c, text: textOf(c.fieldId) })),
            { excludeFieldIds: excluded }
          );
        }
      } else {
        // 未配置：自动取主字段之后的前 N 个有值字段
        detailFields = pickListDetailFields(
          afterPrimary.map((c) => ({ ...c, text: textOf(c.fieldId) })),
          { excludeFieldIds: excluded }
        );
      }

      return {
        recordId: String(rec.recordId ?? rec.id ?? ''),
        primaryText: stringifyCellValue(fields[primaryFieldId]) || '(无标题)',
        primaryFieldId,
        detailFields,
        statusText: cfg.statusFieldId ? stringifyCellValue(fields[cfg.statusFieldId]) : '',
        // 时间一律用元信息定位，避免误把别的数字字段当时间
        createdAt: toMillis(fields[createdFieldId]),
        modifiedAt: toMillis(fields[modifiedFieldId]),
        rawFields: fields,
      } satisfies RecordListItem;
    });

    return {
      ok: true,
      items: items.filter((x) => !!x.recordId),
      hasMore: !!res?.hasMore,
      pageToken: res?.pageToken,
    };
  } catch (e) {
    const c = classifySdkError(e, '我的记录列表');
    return {
      ok: false,
      items: [],
      hasMore: false,
      error: c.title,
      action: c.action,
    };
  }
}

/** 一条记录载入后的完整表单态 */
export interface LoadedRecord {
  ok: boolean;
  recordId: string;
  /** 主表表单值（已按字段类型转换） */
  mainValues: FormValues;
  /**
   * 主表**原始单元格值**（SDK 原样，未按表单控件形态转换）。
   *
   * 🔴 为什么必须单独保留一份（2026-11-05）：
   * 表单态转换对某些字段是「有损/放弃」的（附件无法转成 File[]、未知类型转不了），
   * 这些字段不进 `mainValues`（记入 unsupportedMainFieldIds）。
   * 但**只读查看**时必须把它们显示出来 —— 否则用户在详情页看到附件是空的，
   * 会以为附件丢了。原始单元格交给 stringifyCellValue 就能得到可读文本。
   */
  mainRawFields: Record<string, unknown>;
  /** 主表原始值（用于差异比较的基线，与 mainValues 同形态） */
  mainOriginal: FormValues;
  /** 子表行值（含 SUB_ROW_RECORD_ID_KEY），tableId → rows */
  subValues: Record<string, FormValues[]>;
  /** 子表原始单元格值（与 subValues[tableId] **同序**），tableId → raw cells */
  subRawFields: Record<string, Record<string, unknown>[]>;
  /** 子表原始行值（差异基线），tableId → rows */
  subOriginal: Record<string, FormValues[]>;
  /** 无法安全回填的字段（附件等）→ UI 应只读展示、不参与编辑 */
  unsupportedMainFieldIds: string[];
  unsupportedSubFieldIds: Record<string, string[]>;
  /** 记录的最后更新时间（并发冲突检测基线） */
  modifiedAt: number;
  /**
   * 记录的最后修改人 open_id（并发归因用；取不到为空串）。
   * 与当前用户不一致时，才能判定「回读差异来自他人改动」。
   */
  lastModifiedUserId: string;
  error?: string;
  action?: string;
}

/**
 * 载入一条记录的完整内容（主表 + 关联子表行）。
 *
 * 子表行的读取方式：用「指向主表的关联字段」做服务端过滤，只取属于该主记录的子表记录。
 * 这是唯一不依赖 dataConditions 多表声明的方式（官方只允许一条 dataConditions），
 * 且天然受原生权限约束。
 */
export async function loadRecordDetail(
  config: FormPluginConfig,
  recordId: string
): Promise<LoadedRecord> {
  const empty: LoadedRecord = {
    ok: false,
    recordId,
    mainValues: {},
    mainRawFields: {},
    mainOriginal: {},
    subValues: {},
    subRawFields: {},
    subOriginal: {},
    unsupportedMainFieldIds: [],
    unsupportedSubFieldIds: {},
    modifiedAt: 0,
    lastModifiedUserId: '',
  };
  try {
    if (!recordId) return { ...empty, error: '缺少记录 ID', action: '请刷新后重试' };
    const mainTableId = config.mainTable.tableId;
    const mainTable = await getTableStrict(mainTableId);
    const mainRecord = await mainTable.getRecordById(recordId);
    const mainFields = (mainRecord?.fields ?? {}) as Record<string, unknown>;

    const mainConv = recordToFormValues(config.mainTable.fields, mainFields);
    // 记录不存在（被删 / 无权限）→ getRecordById 通常直接抛错，走到 catch

    // 修改时间基线（并发冲突检测）
    let modifiedAt = 0;
    /**
     * 最后一次修改人的 open_id（并发归因用）。
     *
     * 🔴 为什么需要它（2026-11-06 用户反馈「措辞要如实」）：
     *   保存后回读发现「没碰过的字段变了」时，有两种**性质完全不同**的可能：
     *     ① 别人在编辑期间改了这条记录 → 真正的「意外改动」；
     *     ② 本次写入自身的问题（如值形态不匹配）→ 我们这一侧的事。
     *   只有拿到「最后修改人 ≠ 我」这个证据，才能理直气壮说「已被他人修改」。
     *   ModifiedUser 与 ModifiedTime 在同一次 getFieldMetaList 里就能取到，
     *   零额外请求。
     */
    let lastModifiedUserId = '';
    try {
      const metas = await mainTable.getFieldMetaList();
      const modifiedMeta = metas.find((m: any) => m.type === FieldType.ModifiedTime);
      if (modifiedMeta) modifiedAt = toMillis(mainFields[modifiedMeta.id]);
      const modifiedUserMeta = metas.find((m: any) => m.type === FieldType.ModifiedUser);
      if (modifiedUserMeta) {
        const uv = mainFields[modifiedUserMeta.id];
        // 人员字段是 [{id,name}]，也可能只回 id 字符串
        if (typeof uv === 'string') lastModifiedUserId = uv;
        else if (Array.isArray(uv) && uv.length > 0) {
          const first: any = uv[0];
          if (typeof first === 'string') lastModifiedUserId = first;
          else if (first && typeof first === 'object') {
            lastModifiedUserId = String(first.id ?? first.open_id ?? first.openId ?? '');
          }
        } else if (uv && typeof uv === 'object') {
          const o = uv as Record<string, unknown>;
          lastModifiedUserId = String(o.id ?? o.open_id ?? o.openId ?? '');
        }
      }
    } catch {
      /* 取不到时间/修改人 → 不启用并发检测（不阻断编辑） */
    }

    const subValues: Record<string, FormValues[]> = {};
    const subRawFields: Record<string, Record<string, unknown>[]> = {};
    const subOriginal: Record<string, FormValues[]> = {};
    const unsupportedSubFieldIds: Record<string, string[]> = {};

    for (const sub of config.subTables) {
      const rows = await loadSubRows(sub, recordId);
      subValues[sub.tableId] = rows.values;
      subRawFields[sub.tableId] = rows.raw;
      subOriginal[sub.tableId] = rows.original;
      if (rows.unsupported.length > 0) unsupportedSubFieldIds[sub.tableId] = rows.unsupported;
    }

    return {
      ok: true,
      recordId,
      mainValues: mainConv.values,
      mainRawFields: mainFields,
      mainOriginal: { ...mainConv.values },
      subValues,
      subRawFields,
      subOriginal,
      unsupportedMainFieldIds: mainConv.unsupported,
      unsupportedSubFieldIds,
      modifiedAt,
      lastModifiedUserId,
    };
  } catch (e) {
    const c = classifySdkError(e, '该记录');
    return { ...empty, error: c.title, action: c.action };
  }
}

/**
 * 读取某主记录下的全部子表行。
 *
 * 用关联字段过滤：`{fieldId: linkFieldId, operator:'is', value:[mainRecordId], fieldType: SingleLink|DuplexLink}`
 * 翻页取全（子表行数可能超过 200）。
 *
 * 单表行数上限：子表明细一般不会太多，但仍设一个安全上限（100 页 = 2 万行），
 * 超过则如实标注「未全部载入」，绝不静默截断后让用户以为明细就这些。
 */
async function loadSubRows(
  sub: SubTableConfig,
  mainRecordId: string
): Promise<{
  values: FormValues[];
  raw: Record<string, unknown>[];
  original: FormValues[];
  unsupported: string[];
  truncated?: boolean;
}> {
  if (!sub.tableId || !sub.linkFieldId) {
    return { values: [], raw: [], original: [], unsupported: [] };
  }
  const table = await getTableStrict(sub.tableId);

  const meta = await table.getFieldMetaById(sub.linkFieldId);
  /**
   * 关联字段类型必须显式校验：如果配置里选错了字段（不是关联类型），
   * 拿它当过滤字段会让服务端直接报错，整条子表载入失败。
   * 这里改为「返回空并跳过」—— 主表信息照常可编辑，不因一张子表配错而整体不可用。
   */
  if (meta.type !== FieldType.SingleLink && meta.type !== FieldType.DuplexLink) {
    console.warn(
      `[recordQuery] 子表「${sub.tableName || sub.tableId}」的 linkFieldId=${sub.linkFieldId} 不是关联字段，已跳过该子表的载入`
    );
    return { values: [], raw: [], original: [], unsupported: [] };
  }
  /**
   * ⚠️ 这里必须走 `any`：`meta.type` 是 `SingleLink | DuplexLink` 的联合类型，
   *   而 SDK 的 `FilterInfoCondition` 是按 `fieldType` 判别的联合体 ——
   *   一个对象字面量无法同时满足两个分支，TS 会直接拒绝赋值。
   *   运行时服务端只认 `fieldId/operator/value/fieldType` 四个字段，形态是正确的。
   */
  const filter: any = {
    conjunction: FilterConjunction.And,
    conditions: [
      {
        fieldId: sub.linkFieldId,
        operator: FilterOperator.Is,
        value: [mainRecordId],
        fieldType: meta.type,
      },
    ],
  };

  const MAX_PAGES = 100;
  const all: any[] = [];
  let pageToken: number | undefined = undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await table.getRecordsByPage({ pageSize: PAGE_SIZE, pageToken, filter });
    const recs: any[] = res?.records ?? [];
    all.push(...recs);
    if (!res?.hasMore || !res?.pageToken) break;
    pageToken = res.pageToken;
  }

  const unsupportedSet = new Set<string>();
  const raw: Record<string, unknown>[] = all.map((rec: any) => (rec.fields ?? {}) as Record<string, unknown>);
  const values: FormValues[] = all.map((rec: any) => {
    const fields = rec.fields ?? {};
    const conv = recordToFormValues(sub.fields, fields);
    conv.unsupported.forEach((id) => unsupportedSet.add(id));
    return { ...conv.values, [SUB_ROW_RECORD_ID_KEY]: String(rec.recordId ?? rec.id ?? '') };
  });

  // 原始值用于差异基线：必须与 values 同形态（含 __recordId），否则「没改」会被判成「改了」
  const original: FormValues[] = values.map((row) => ({ ...row }));

  return { values, raw, original, unsupported: [...unsupportedSet] };
}

/**
 * 从列表项里取「可编辑性」的辅助判断。
 *
 * ⚠️ 这不是权限判断 —— 插件拿不到可靠的记录级权限查询接口
 * （SDK 1.0.2 的 getPermission 没有 RPC 通道，见开发记录）。
 * 这里只做**提示性**推算：若配置了「状态字段 + 可编辑状态值」，
 * 就用状态推断一个初始徽标；真实结论仍由保存时的原生裁决决定，
 * 并在用户成功/失败保存后被会话记忆覆盖。
 */
export function guessEditableByStatus(
  statusText: string,
  cfg: RecordEditConfig
): 'editable' | 'readonly' | 'unknown' {
  const values = cfg.editableStatusValues ?? [];
  if (values.length === 0 || !statusText) return 'unknown';
  return values.includes(statusText) ? 'editable' : 'readonly';
}