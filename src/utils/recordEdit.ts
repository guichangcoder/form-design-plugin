/**
 * 「提交后可编辑」的纯逻辑层（不依赖 React / Semi，回归测试可在 Node 中直接跑）。
 *
 * 为什么把这些抽出来：
 * 1. 「哪些字段真的被改了」是**值形态比较**（Date / 数组 / 对象 / 空值），
 *    靠源码正则断言证明不了运行时产出，抽成纯函数测试才能喂真实值验证。
 * 2. 「这个错误是不是权限拒绝」决定**要不要降级为只读**，判错的后果是
 *    用户改了十分钟的内容被误判丢弃，或有写权限却被误锁 —— 必须可测。
 * 3. 「待写入的子表记录要新增哪几条」直接决定会不会误删/误改数据。
 *
 * 🔴 权限铁律：本模块**不判断**用户有没有权限，只负责
 *   ① 把宿主的原生权限裁决翻译成可读结论；② 计算写入差异。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { FieldConfig, FormValues, SubTableConfig } from '../types';
import { optionFormValue } from './optionValue';

/**
 * 飞书「权限被拒」的原生错误码（来自 SDK 的 OpenErrorCode 枚举）。
 *
 * - 10214997 RecordPermissionDeniedError：整条记录不可写
 * - 10216997 CellPermissionDeniedError  ：该单元格不可写（字段级权限）
 * - 10212997 TablePermissionDeniedError ：整张表不可写（连读都可能不行）
 *
 * 注意与「不存在」区分：10214998 / 10212998 是 NotFound，那是配置过期，
 * 应提示重新配置，而不是「你被锁定了」。
 */
export const PERMISSION_DENIED_CODES: number[] = [
  10214997, // Record 权限不足
  10216997, // Cell 权限不足
  10212997, // Table 权限不足
];

/** 记录/表「不存在」的原生错误码（配置过期，不是权限问题） */
export const NOT_FOUND_CODES: number[] = [10214998, 10212998];

/**
 * 「拿不到 code 时」的权限拒绝文案特征。
 * ⚠️ 必须足够窄：宿主报错文案五花八门，宽泛匹配会把网络错误误判成权限拒绝，
 *    导致有写权限的用户被莫名锁成只读。
 */
const PERMISSION_DENIED_PATTERNS: RegExp[] = [
  /permission\s*denied/i,
  /no\s*permission/i,
  /not\s*allowed\s*to\s*(edit|modify|write)/i,
  /record\s*permission\s*denied/i,
  /cell\s*permission\s*denied/i,
  /table\s*permission\s*denied/i,
  /权限不足|无编辑权限|没有编辑权限|不可编辑|无权编辑/,
];

/** 从任意异常中尽力取出数字错误码 */
function pickErrorCode(e: unknown): number | undefined {
  if (!e || typeof e !== 'object') return undefined;
  const o = e as Record<string, unknown>;
  for (const k of ['code', 'errCode', 'detailCode']) {
    const v = o[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  }
  return undefined;
}

/** 从任意异常中取出可读文案 */
function pickErrorMessage(e: unknown): string {
  if (!e) return '';
  if (typeof e === 'string') return e;
  const o = e as Record<string, unknown>;
  const msg = o.message ?? o.msg;
  if (typeof msg === 'string' && msg) return msg;
  try {
    return String(e);
  } catch {
    return '';
  }
}

/**
 * 判断一个写失败是否属于「多维表格原生权限拒绝」。
 *
 * 判定顺序：① 显式错误码（最可靠）→ ② 文案特征兜底。
 * 只认这两者，其余一律返回 false —— 宁可让用户看到真实错误，
 * 也不能把网络故障、参数错误误判成「你被锁定了」。
 */
export function isPermissionDeniedError(e: unknown): boolean {
  const code = pickErrorCode(e);
  if (code !== undefined) return PERMISSION_DENIED_CODES.includes(code);
  const text = pickErrorMessage(e);
  if (!text) return false;
  return PERMISSION_DENIED_PATTERNS.some((p) => p.test(text));
}

/** 是否为「记录/表已不存在」（配置过期或被删，需重新配置） */
export function isRecordNotFoundError(e: unknown): boolean {
  const code = pickErrorCode(e);
  if (code !== undefined) return NOT_FOUND_CODES.includes(code);
  const text = pickErrorMessage(e);
  if (!text) return false;
  return /record\s*not\s*found|table\s*not\s*found|记录不存在|数据表不存在/i.test(text);
}

/**
 * 把表单值归一化成「可稳定比较」的形态，用于判断字段是否真的被改动。
 *
 * 归一化规则（每一条都是为了消除「看起来变了其实没变」的假阳性）：
 * - 空值统一为 `''`：undefined / null / '' / 空数组 都视作空
 *   （否则「空字符串 → undefined」会被判成一次改动，白白触发写入）
 * - Date → 毫秒时间戳（DatePicker 可能产出不同实例但同一时刻）
 * - 数组 → 递归归一后按序比较（多选/人员/关联的顺序有意义）
 * - 对象 → 按键排序后递归（避免 key 顺序差异造成假阳性）
 * - 数字字符串与数字**不做**互相转换：类型变化本身就是一次真实改动
 */
export function normalizeValueForDiff(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof Date) {
    const ms = v.getTime();
    return Number.isFinite(ms) ? `@${ms}` : '';
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return '';
    // 关联/人员字段的表单值是 recordId 或 open_id 字符串数组；
    // 从记录里读回来时可能是 {id,text} 对象数组 —— 统一取其 id 再比，
    // 否则「值没变但形态不同」会被判成改动，产生无意义的写入。
    return v
      .map((item) => {
        const inner = normalizeValueForDiff(item);
        return inner;
      })
      .join('\u0001');
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    // 单选/多选的单元格形态 {id,text} / 关联 {recordIds} / 人员 {id,name}：
    // 都优先用 id 作为身份，没有 id 再退回 text/name
    const idLike = o.id ?? o.recordId ?? o.record_id;
    if (typeof idLike === 'string' && idLike) return `#${idLike}`;
    const textLike = o.text ?? o.name;
    if (typeof textLike === 'string') return String(textLike);
    const linkIds = o.recordIds ?? o.record_ids;
    if (Array.isArray(linkIds) && linkIds.length > 0) {
      return linkIds.map((x) => `#${String(x)}`).join('\u0001');
    }
    const keys = Object.keys(o).sort();
    return `{${keys.map((k) => `${k}:${normalizeValueForDiff(o[k])}`).join(',')}}`;
  }
  return String(v);
}

/** 两个表单值在语义上是否相同（用于判断「这个字段用户到底改了没有」） */
export function isSameFieldValue(a: unknown, b: unknown): boolean {
  return normalizeValueForDiff(a) === normalizeValueForDiff(b);
}

/**
 * ★ 当前记录值 → 表单值。
 *
 * 从 `getRecordById` / `getRecordsByPage` 读回来的单元格是**展示形态**
 * （单选是 {id,text}，关联是 {recordIds,text}，人员是 [{id,name}]…），
 * 而表单控件要的是**录入形态**（单选是 option.id 字符串，关联是 recordId 数组）。
 * 两者不转换就会被判成「全都改过了」→ 保存时把没碰的字段一起重写。
 *
 * 转换规则按字段类型分流；拿不准的一律**不放进**返回值（该字段当作「未从记录载入」），
 * 让上层把它标记为只读展示，绝不猜测后写回。
 */
export function cellToFormValue(field: FieldConfig, cell: unknown): { ok: boolean; value: unknown } {
  if (cell === undefined || cell === null) return { ok: true, value: undefined };
  switch (field.fieldType) {
    case FieldType.Text:
    case FieldType.Phone:
    case FieldType.Email:
    case FieldType.Url: {
      // 文本类可能是富文本段数组，取拼接后的纯文本
      if (typeof cell === 'string') return { ok: true, value: cell };
      if (Array.isArray(cell)) {
        const text = cell
          .map((seg) => {
            if (typeof seg === 'string') return seg;
            if (seg && typeof seg === 'object') {
              const s = seg as Record<string, unknown>;
              if (typeof s.text === 'string') return s.text;
              if (typeof s.link === 'string') return s.link;
            }
            return '';
          })
          .join('');
        return { ok: true, value: text };
      }
      return { ok: false, value: undefined };
    }
    case FieldType.Number:
    case FieldType.Currency:
    case FieldType.Progress:
    case FieldType.Rating: {
      if (typeof cell === 'number') return { ok: true, value: cell };
      if (typeof cell === 'string' && cell.trim() !== '' && Number.isFinite(Number(cell))) {
        return { ok: true, value: Number(cell) };
      }
      return { ok: false, value: undefined };
    }
    case FieldType.DateTime: {
      if (typeof cell === 'number' && Number.isFinite(cell)) return { ok: true, value: new Date(cell) };
      if (typeof cell === 'string') {
        const ms = new Date(cell).getTime();
        if (Number.isFinite(ms)) return { ok: true, value: new Date(ms) };
      }
      return { ok: false, value: undefined };
    }
    case FieldType.Checkbox:
      return { ok: true, value: !!cell };
    case FieldType.SingleSelect: {
      /**
       * 单选：{id,text} → **选项名**。
       *
       * 🔴 必须返回名字而不是 id（2026-11-06 用户截图缺陷）：
       *   FieldRenderer 的 optionList 是 `{value: o.name}`，值域是**选项名**。
       *   这里若返回 id，Semi Select 在 optionList 里找不到匹配项，会把 value
       *   原样当标签渲染 → 下拉框里直接露出 `optyPaKF8V`。
       *   取不到名字时 optionFormValue 会保留原值兜底（不丢值），
       *   由 buildStaticOptionList 补一条「未解析」占位，仍不把 id 显示给用户。
       */
      const r = optionFormValue(field, cell);
      return r.value === undefined ? { ok: false, value: undefined } : { ok: true, value: r.value };
    }
    case FieldType.MultiSelect: {
      if (!Array.isArray(cell)) return { ok: false, value: undefined };
      const names = cell
        .map((item) => optionFormValue(field, item).value)
        .filter((x): x is string => !!x);
      return { ok: true, value: names };
    }
    case FieldType.User: {
      // 人员：[{id,name}] → PersonSelector 需要的 {id,name}[]
      if (!Array.isArray(cell)) return { ok: false, value: undefined };
      const users = cell
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const o = item as Record<string, unknown>;
          const id = o.id ?? o.open_id ?? o.openId;
          if (typeof id !== 'string' || !id) return null;
          const name = typeof o.name === 'string' ? o.name : typeof o.enName === 'string' ? o.enName : '';
          return { id, name };
        })
        .filter((x): x is { id: string; name: string } => !!x);
      return { ok: true, value: users };
    }
    case FieldType.SingleLink:
    case FieldType.DuplexLink: {
      // 关联：{recordIds|record_ids} → recordId 数组（LinkSelector 的值形态）
      if (Array.isArray(cell) && cell.every((x) => typeof x === 'string')) {
        return { ok: true, value: cell };
      }
      if (cell && typeof cell === 'object' && !Array.isArray(cell)) {
        const o = cell as Record<string, unknown>;
        const ids = o.recordIds ?? o.record_ids;
        if (Array.isArray(ids)) {
          return { ok: true, value: ids.map((x) => String(x)) };
        }
      }
      return { ok: false, value: undefined };
    }
    case FieldType.Attachment: {
      /**
       * 附件：记录里是 [{name,size,type,token}]，表单控件持有的是 File[]。
       * 两者**无法互相转换**（已上传的附件没有本地 File），
       * 这里明确返回 ok:false —— 上层据此把附件字段在编辑态渲染为「只读展示已有附件」，
       * 而不是让用户看到空白后误以为附件丢了、或提交时把附件清空。
       */
      return { ok: false, value: undefined };
    }
    default:
      return { ok: false, value: undefined };
  }
}

/**
 * 把一条记录的主表值转成表单值。
 * @returns values：转换成功的字段值；unsupported：无法安全回填的字段 ID 集合
 */
export function recordToFormValues(
  fields: FieldConfig[],
  recordFields: Record<string, unknown>
): { values: FormValues; unsupported: string[] } {
  const values: FormValues = {};
  const unsupported: string[] = [];
  for (const f of fields) {
    const cell = recordFields[f.fieldId];
    const r = cellToFormValue(f, cell);
    if (r.ok) values[f.fieldId] = r.value;
    else unsupported.push(f.fieldId);
  }
  return { values, unsupported };
}

// ============ 写入差异计算 ============

/** 主表的写入计划：只含真正改动的字段 */
export interface MainUpdatePlan {
  /** 需要写入的字段（只含改动项） */
  changed: Record<string, { before: unknown; after: unknown }>;
  /** 改动字段的 ID 列表（顺序稳定，便于提示文案） */
  changedFieldIds: string[];
}

/**
 * 计算主表差异：**只提交真正改动过的字段**。
 *
 * 🔴 为什么必须只提交差异（而不是整条覆盖）：
 * ① 未列出的字段能避免被「表单里没渲染的字段」清空（附件/只读字段尤其危险）；
 * ② 用户没碰的字段不会被写入 → 不会刷新它们的修改人/修改时间，也不触发联动重算；
 * ③ 若宿主语义是「局部更新」，只提交差异没有任何副作用；
 *    若宿主语义是「整条覆盖」，只提交差异同样是**更安全**的那一侧。
 *
 * 因此无论 `setRecord` 是局部还是覆盖，本策略都成立 —— 这是对
 * 「局部更新」这个尚待实测确认的假设所做的**结构性防御**。
 *
 * @param fields 参与编辑的字段配置（会跳过隐藏字段 —— 与新建提交的语义一致）
 * @param original 打开记录时的原始值（表单形态）
 * @param current 用户当前填写的值（表单形态）
 * @param hiddenFieldIds 当前被条件规则隐藏的字段（其值不提交）
 */
export function buildMainUpdatePlan(
  fields: FieldConfig[],
  original: FormValues,
  current: FormValues,
  hiddenFieldIds?: Set<string>
): MainUpdatePlan {
  const changed: Record<string, { before: unknown; after: unknown }> = {};
  const changedFieldIds: string[] = [];
  for (const f of fields) {
    if (hiddenFieldIds?.has(f.fieldId)) continue;
    // 关联字段与附件字段在编辑态由专门通道处理（见 recordUpdateService），此处不算差异
    if (f.fieldType === FieldType.Attachment) continue;
    const before = original[f.fieldId];
    const after = current[f.fieldId];
    if (isSameFieldValue(before, after)) continue;
    changed[f.fieldId] = { before, after };
    changedFieldIds.push(f.fieldId);
  }
  return { changed, changedFieldIds };
}

/** 子表行的写入分类 */
export interface SubRowPlan {
  /** 需要更新的已有记录：recordId + 改动字段 */
  updates: { recordId: string; changedFieldIds: string[]; values: FormValues }[];
  /** 需要新增的行（表单值） */
  adds: FormValues[];
  /** 未改动、原样保留的记录 ID（不写入） */
  unchanged: string[];
}

/**
 * ★ 计算子表差异：把当前行分成「改已有 / 新增 / 不动」三类。
 *
 * 关键约束（用户明确要求）：**不允许删除行**。
 * 因此这里**没有** deletes 输出 —— 表单里少掉的行（理论上不会出现，
 * 因为 UI 不提供删除按钮）一律视为「不动」，绝不触发 deleteRecords。
 *
 * 记录与行的对应关系：靠行上挂的 `__recordId` 标记（由 recordUpdateService
 * 在载入时注入，不进入用户的字段值空间 —— 它不是一个字段 ID）。
 *
 * @param fields 子表字段配置
 * @param originalRows 载入时的行（含 __recordId）
 * @param currentRows 当前行（含 __recordId；新加的行没有）
 * @param hiddenByRow 每行被隐藏的字段集合（行级条件规则）
 */
export function buildSubRowPlan(
  fields: FieldConfig[],
  originalRows: FormValues[],
  currentRows: FormValues[],
  hiddenByRow?: Array<Set<string>>
): SubRowPlan {
  const plan: SubRowPlan = { updates: [], adds: [], unchanged: [] };
  const originalById = new Map<string, FormValues>();
  for (const row of originalRows) {
    const id = row.__recordId;
    if (typeof id === 'string' && id) originalById.set(id, row);
  }

  currentRows.forEach((row, idx) => {
    const recordId = typeof row.__recordId === 'string' ? row.__recordId : '';
    const hidden = hiddenByRow?.[idx];
    if (!recordId) {
      // 新加的行：只要有任何可见字段有值就纳入新增，空行忽略
      const hasValue = fields.some(
        (f) => !hidden?.has(f.fieldId) && !isEmptyish(row[f.fieldId])
      );
      if (hasValue) plan.adds.push(row);
      return;
    }
    const before = originalById.get(recordId);
    if (!before) {
      // 有 recordId 但不在原始集合里：状态不一致（理论上不会发生）。
      // 保守处理为「不动」—— 宁可少改，也不误改一条来路不明的记录。
      plan.unchanged.push(recordId);
      return;
    }
    const changedFieldIds: string[] = [];
    for (const f of fields) {
      if (hidden?.has(f.fieldId)) continue;
      if (f.fieldType === FieldType.Attachment) continue;
      if (isSameFieldValue(before[f.fieldId], row[f.fieldId])) continue;
      changedFieldIds.push(f.fieldId);
    }
    if (changedFieldIds.length === 0) {
      plan.unchanged.push(recordId);
      return;
    }
    plan.updates.push({ recordId, changedFieldIds, values: row });
  });

  return plan;
}

/** 与 validator.isEmptyValue 同义，但本模块不引入依赖，避免测试时被 SDK 拖入 */
function isEmptyish(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

/**
 * 判断「本次编辑是否有任何实质改动」—— 没有改动就不该发起写入请求
 * （既省一次可能失败的写，也避免无意义地刷新修改时间/修改人）。
 */
export function planHasChanges(main: MainUpdatePlan, subs: Record<string, SubRowPlan>): boolean {
  if (main.changedFieldIds.length > 0) return true;
  return Object.values(subs).some((p) => p.updates.length > 0 || p.adds.length > 0);
}

/**
 * 生成「改动摘要」文案，用于保存前确认与保存后回执。
 * 例：主表 2 项、子表「合同明细」改 1 条、新增 1 条
 */
export function describePlan(
  main: MainUpdatePlan,
  subs: Record<string, SubRowPlan>,
  tableLabel: (tableId: string) => string
): string {
  const parts: string[] = [];
  if (main.changedFieldIds.length > 0) parts.push(`主表 ${main.changedFieldIds.length} 项`);
  for (const [tableId, p] of Object.entries(subs)) {
    const seg: string[] = [];
    if (p.updates.length > 0) seg.push(`改 ${p.updates.length} 条`);
    if (p.adds.length > 0) seg.push(`新增 ${p.adds.length} 条`);
    if (seg.length > 0) parts.push(`子表「${tableLabel(tableId)}」${seg.join('、')}`);
  }
  return parts.length > 0 ? parts.join('；') : '没有改动';
}

/**
 * 合并子表的写入计划到一个扁平列表，按「先新增、后更新」排序。
 *
 * 为什么先新增后更新：更新可能因为记录被他人删除而失败，
 * 先新增能保证「新增的明细」不会因为前面的更新失败而整批放弃。
 * 两者互不影响，但顺序决定了失败时已完成的范围。
 */
export interface SubWriteTask {
  tableId: string;
  kind: 'add' | 'update';
  /** update 时的目标记录 */
  recordId?: string;
  values: FormValues;
  changedFieldIds?: string[];
}

export function flattenSubTasks(
  subTables: SubTableConfig[],
  plans: Record<string, SubRowPlan>
): SubWriteTask[] {
  const adds: SubWriteTask[] = [];
  const updates: SubWriteTask[] = [];
  for (const sub of subTables) {
    const p = plans[sub.tableId];
    if (!p) continue;
    for (const row of p.adds) {
      adds.push({ tableId: sub.tableId, kind: 'add', values: row });
    }
    for (const u of p.updates) {
      updates.push({
        tableId: sub.tableId,
        kind: 'update',
        recordId: u.recordId,
        values: u.values,
        changedFieldIds: u.changedFieldIds,
      });
    }
  }
  return [...adds, ...updates];
}

/** 行记录的 recordId 挂载键（不是字段 ID，仅存在于表单值对象上） */
export const SUB_ROW_RECORD_ID_KEY = '__recordId';

/**
 * ============ 保存后回读防护（用户第 7 条明确要求） ============
 *
 * 背景：`setRecord` 到底是「局部更新」还是「整条覆盖」，SDK 文档没有写明。
 * 我们已用「只提交差异字段」做了**结构性防御**，但那只是"尽力避免"，
 * 无法证明宿主没做别的事。唯一可信的验证方式是：**写完立刻读回来比对**。
 *
 * 回读要回答两个问题：
 *   Q1 我改的字段，真的改成我想要的值了吗？（未生效 → 静默失败）
 *   Q2 我**没碰**的字段，有没有被顺手清空/改掉？（整条覆盖 → 数据被毁）
 *
 * Q2 是更危险的一类：用户看不到、也不会想到去检查，
 * 等到别人发现某字段莫名变空时已经无法追溯。所以必须显式检测并告警。
 */
export interface WriteBackIssue {
  /** 问题类型 */
  kind: 'not-applied' | 'collateral-damage';
  /** 涉及的字段 */
  fieldId: string;
  /** 字段显示名（告警文案用） */
  label: string;
  /** 期望的值（not-applied 用）或原本的值（collateral-damage 用） */
  expected: unknown;
  /** 读回来的实际值 */
  actual: unknown;
}

/** 回读比对结果 */
export interface WriteBackReport {
  issues: WriteBackIssue[];
  /** 比对过多少个字段（用于判断报告可信度：0 个 = 没比对，不能宣称"已验证"） */
  checked: number;
  /** 是否所有被检查的字段都符合预期 */
  ok: boolean;
}

/**
 * 把「保存后的记录」与「我们的期望」比对。
 *
 * @param fields 参与编辑的字段配置（只看这些字段，不看表单外的字段）
 * @param expected 期望保存后的值（= 用户提交的表单值）
 * @param actual 回读到的表单值（重新载入记录后转换出的值）
 * @param touchedFieldIds 本次**确实写入**的字段 ID 集合（差异字段）
 * @param skippedFieldIds 因隐藏/附件/类型不支持而**未参与**写入的字段（既不校验生效性，也不算被毁）
 */
export function verifyWriteBack(
  fields: FieldConfig[],
  expected: FormValues,
  actual: FormValues,
  touchedFieldIds: Iterable<string>,
  skippedFieldIds?: Iterable<string>
): WriteBackReport {
  const touched = new Set<string>(touchedFieldIds);
  const skipped = new Set<string>(skippedFieldIds ?? []);
  const issues: WriteBackIssue[] = [];
  let checked = 0;

  for (const f of fields) {
    const id = f.fieldId;
    if (skipped.has(id)) continue;
    // 附件字段的写入/回读结构差异大（附件需要先上传才有 token），不参与比对，避免假警报
    if (f.fieldType === FieldType.Attachment) continue;
    const label = f.label || f.fieldName || id;
    const want = expected[id];
    const got = actual[id];

    if (touched.has(id)) {
      checked += 1;
      if (!isSameFieldValue(want, got)) {
        issues.push({ kind: 'not-applied', fieldId: id, label, expected: want, actual: got });
      }
    } else {
      /**
       * 未写入的字段：**必须仍是原样**。
       * 注意这里拿 `expected` 当基准 —— 调用方应把 expected 传成
       * 「原值 + 本次改动」合并后的完整期望态，这样未触碰字段的期望值就是它的原值。
       */
      checked += 1;
      if (!isSameFieldValue(want, got)) {
        issues.push({ kind: 'collateral-damage', fieldId: id, label, expected: want, actual: got });
      }
    }
  }

  return { issues, checked, ok: issues.length === 0 };
}

/**
 * 回读问题的成因分类。
 *
 * 🔴 为什么要分类（2026-11-06 用户反馈）：
 *   旧实现对 collateral-damage 一律写「⚠️ 以下未修改的字段被**意外改变**了」。
 *   但这一分支混着两种**性质完全不同**的成因，措辞把用户吓到了：
 *     ① 「别人在编辑期间改了这条记录」→ 这才是真正的「意外」；
 *     ② 「本次提交本身就没写进去 / 值形态不匹配」→ 是我们自己这一侧的事，
 *        既不是「意外」，也不该让用户去别处找原因。
 *   用户原话：「如果新增了记录，则如实提示，不必是"意外改动"，
 *   只有并发被别人改动时才是意外改动。」
 *   → 由调用方把**已知的**并发结论传进来，措辞据此分流，不硬套一种说法。
 */
export type WriteBackCause = 'concurrent' | 'self-side';

/** describeWriteBackIssues 的上下文 */
export interface WriteBackDescribeContext {
  /**
   * 是否**已知**存在并发改动（调用方检测到修改时间基线变了才传 true）。
   * 缺省 false → 按「本次提交自身」措辞，绝不无端说「被别人改了」。
   */
  concurrent?: boolean;
}

/**
 * 把回读问题转成一句人话（用于 toast / 告警条）。
 *
 * 措辞分流（用户明确要求「如实」）：
 *   - `not-applied`（改了的没生效）→ 说清「未生效」，并给出下一步（重试 / 联系管理员）；
 *   - `collateral-damage` 且 concurrent=true → 「已被他人修改」+ 请重新打开确认最新内容；
 *   - `collateral-damage` 且 concurrent=false → 中性如实：「这些字段与打开时不同」+
 *     请核对。**不再使用「意外」** —— 没有证据表明是意外。
 */
export function describeWriteBackIssues(
  report: WriteBackReport,
  ctx?: WriteBackDescribeContext
): string {
  if (report.ok) return '';
  const collateral = report.issues.filter((i) => i.kind === 'collateral-damage');
  const notApplied = report.issues.filter((i) => i.kind === 'not-applied');
  const parts: string[] = [];
  if (notApplied.length > 0) {
    parts.push(
      `以下字段的修改未能生效：${notApplied
        .slice(0, 3)
        .map((i) => i.label)
        .join('、')}${notApplied.length > 3 ? ` 等 ${notApplied.length} 项` : ''}` +
        '。请重试；若反复失败，可能是该字段被设为了只读或类型已变更，请联系多维表格管理员'
    );
  }
  if (collateral.length > 0) {
    const names = `${collateral
      .slice(0, 3)
      .map((i) => i.label)
      .join('、')}${collateral.length > 3 ? ` 等 ${collateral.length} 项` : ''}`;
    if (ctx?.concurrent) {
      parts.push(
        `⚠️ 这条记录在你编辑期间已被他人修改，以下字段不是你本次提交的值：${names}。` +
          '请重新打开该记录确认最新内容后再修改'
      );
    } else {
      parts.push(
        `⚠️ 以下未修改的字段与打开时不一致：${names}。请到多维表格核对这些字段`
      );
    }
  }
  return parts.join('；');
}

/**
 * ★ 把子表草稿合并进「载入时的行」——**按 `__recordId` 对齐，绝不按下标对齐**。
 *
 * 为什么不能用下标（这是草稿最容易做错的地方）：
 *   新建态的草稿可以用「第 i 行覆盖第 i 行」——那时初始值只有一份空行，顺序就是内容。
 *   但编辑态不一样：初始行来自数据表（有 __recordId），而草稿里既可能多出
 *   用户新增的行（没有 __recordId），也可能因为用户调整过顺序 => 下标完全错位。
 *   一旦按下标合并，A 明细的修改就会被写进 B 明细 —— 数据被静默改错，且用户看不出来。
 *
 * 合并语义：
 *   1. 草稿行带 `__recordId` 且原行集合里存在 → 用草稿值覆盖同名字段（保留原 `__recordId`）；
 *   2. 草稿行不带 `__recordId` → 视为用户新加的行，追加到末尾（位置可能不完美，
 *      但内容绝对归属正确 —— 优先保证不串行）；
 *   3. 原行在草稿里找不到 → **保留原行**（编辑态不允许删行，草稿也不该隐式删行）。
 *
 * @param originalRows 载入时从数据表读到的行（含 __recordId）
 * @param draftRows 草稿还原出来的行（可能带/不带 __recordId）
 */
export function mergeDraftSubRows(
  originalRows: FormValues[],
  draftRows: FormValues[] | undefined
): FormValues[] {
  if (!draftRows || draftRows.length === 0) return originalRows;
  const draftById = new Map<string, FormValues>();
  const draftAdds: FormValues[] = [];
  for (const row of draftRows) {
    const id = typeof row?.[SUB_ROW_RECORD_ID_KEY] === 'string' ? (row[SUB_ROW_RECORD_ID_KEY] as string) : '';
    if (id) draftById.set(id, row);
    else draftAdds.push(row);
  }

  const merged: FormValues[] = originalRows.map((orig) => {
    const id = typeof orig?.[SUB_ROW_RECORD_ID_KEY] === 'string' ? (orig[SUB_ROW_RECORD_ID_KEY] as string) : '';
    const d = id ? draftById.get(id) : undefined;
    if (!d) return orig; // 草稿没碰过这一行 → 原样保留
    const out: FormValues = { ...orig };
    for (const [k, v] of Object.entries(d)) {
      if (k === SUB_ROW_RECORD_ID_KEY) continue; // 🔴 身份键只能来自原行，不能被草稿改写
      out[k] = v;
    }
    return out;
  });

  // 草稿里的新行追加在后面（过滤掉完全空白的行，避免草稿里残留的空行把界面撑乱）
  for (const row of draftAdds) {
    const meaningful = Object.entries(row).some(
      ([k, v]) => k !== SUB_ROW_RECORD_ID_KEY && !isEmptyish(v)
    );
    if (meaningful) merged.push(row);
  }
  return merged;
}

/**
 * 判断「编辑草稿里是否真有改动」——用于决定要不要提示「发现上次未保存的修改」。
 *
 * 单纯比较序列化字符串会把「Date 实例 vs 时间戳包装」判成不同，
 * 所以两侧都走 `normalizeValueForDiff` 归一化后再比。
 * 另外 `__recordId` 本身不参与比较（它不是用户可改的内容）。
 */
export function draftDiffersFromOriginal(
  originalMain: FormValues,
  draftMain: FormValues | undefined,
  originalSubs: Record<string, FormValues[]>,
  draftSubs: Record<string, FormValues[]> | undefined
): boolean {
  const rowSig = (row: FormValues | undefined) => {
    if (!row) return '';
    const keys = Object.keys(row)
      .filter((k) => k !== SUB_ROW_RECORD_ID_KEY)
      .sort();
    return keys.map((k) => `${k}=${normalizeValueForDiff(row[k])}`).join('|');
  };

  if (rowSig(originalMain) !== rowSig(draftMain)) return true;

  for (const [tableId, rows] of Object.entries(originalSubs ?? {})) {
    const dRows = draftSubs?.[tableId];
    // 没写进草稿的子表 → 视为没改
    if (dRows === undefined) continue;
    const a = (rows ?? []).map(rowSig).join('||');
    const b = (dRows ?? []).map(rowSig).join('||');
    if (a !== b) return true;
  }
  return false;
}