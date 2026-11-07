/**
 * 「我的记录」卡片上显示哪些字段（纯逻辑，Node 可测）。
 *
 * 🔴 要解决的线上问题（用户截图反馈）：
 *   一条记录的**主字段内容在卡片上出现了三次** —— 标题一次、状态标签一次、
 *   摘要行一次。用户原话：「显示重复三次第一个字段内容，感觉不太好，
 *   重新设计，可以显示前三个字段内容。」
 *
 * 根因是配置端允许把**主字段**同时选成「状态字段」和「摘要字段」，
 * 而三处渲染逻辑各自独立、互不知情，于是同一个值被画了三遍。
 * 修复不能只靠「配置端别让用户选」—— 老配置里已经选上了，刷新就复现。
 * 所以**渲染层必须自己兜底去重**，本文件就是这个兜底。
 *
 * 三条规则（顺序即优先级）：
 *   ① 主字段永不进入明细行（它已经是标题）；状态字段也不进明细行（它已经是标签）；
 *   ② 同一个字段只出现一次，空值字段直接跳过（不占位、不留「—」）；
 *   ③ 最多显示 MAX_LIST_DETAIL_FIELDS 个，超出截断。
 */

/** 卡片明细行最多显示几个字段（用户要求「显示前三个字段内容」） */
export const MAX_LIST_DETAIL_FIELDS = 3;

/** 卡片明细行的一项 */
export interface ListDetailItem {
  fieldId: string;
  /** 字段显示名（label 优先，回落 fieldName） */
  label: string;
  /** 该字段的文本值（已确认非空） */
  text: string;
}

/** 参与挑选的字段信息（只保留挑选逻辑需要的部分） */
export interface ListableField {
  fieldId: string;
  label: string;
  /** 该字段的文本值（空串 / undefined 视为空） */
  text: string;
  /**
   * 是否为系统字段（创建时间 / 修改时间 / 创建人 / 修改人 / 自动编号等）。
   * 系统字段作为「附加信息」已经在卡片底部单独展示（创建于 X），
   * 再放进明细行只会重复一次，故默认排除。
   */
  isSystem?: boolean;
  /**
   * 表单里是否可见（`FieldConfig.visible`）。
   * ⚠️ 本函数**不看**这个字段 —— 「自动挑选」的调用方会先用它过滤，
   *    「管理员显式配置」的调用方则不滤（显式配置了就该显示）。
   *    这里保留只是为了调用方能在同一个对象上携带它，避免类型上多一层包装。
   */
  visible?: boolean;
}

/**
 * 系统字段类型集合（决定「自动挑选」时是否跳过）。
 *
 * 🔴 这里刻意写**数字字面量**而不是 `import { FieldType }`：
 *   本文件是要被 Node 回归测试直接 import 的纯逻辑模块，
 *   一旦引入 SDK 就会把整个 SDK 拖进测试运行时（且 dev 环境没装宿主）。
 *   数值取自 `@lark-base-open/js-sdk` 的 `FieldType` 枚举，
 *   下方注释即一一对应的枚举名，SDK 若变更此处需同步。
 */
export const SYSTEM_META_FIELD_TYPES: ReadonlySet<number> = new Set<number>([
  19, // FieldType.Lookup
  20, // FieldType.Formula
  1001, // FieldType.CreatedTime
  1002, // FieldType.ModifiedTime
  1003, // FieldType.CreatedUser
  1004, // FieldType.ModifiedUser
  1005, // FieldType.AutoNumber
]);

/**
 * 挑选卡片明细行要显示的字段。
 *
 * @param candidates 候选字段（按希望展示的优先级排列；调用方通常按表格字段顺序给）
 * @param opts.excludeFieldIds 需要排除的字段 ID（主字段、状态字段）
 * @param opts.limit 上限（缺省 MAX_LIST_DETAIL_FIELDS）
 * @param opts.includeSystemFields 是否允许系统字段进入明细行。
 *   **缺省 false**（自动挑选时的行为）：创建时间/创建人等系统字段已经在卡片底部
 *   单独展示（「创建于 X」），再进明细行就是重复。
 *   管理员**显式配置**了某个系统字段时传 true —— 那是明确的意图，应当尊重。
 */
export function pickListDetailFields(
  candidates: ListableField[],
  opts?: { excludeFieldIds?: Iterable<string>; limit?: number; includeSystemFields?: boolean }
): ListDetailItem[] {
  const exclude = new Set<string>(opts?.excludeFieldIds ?? []);
  const limit = opts?.limit && opts.limit > 0 ? opts.limit : MAX_LIST_DETAIL_FIELDS;
  const includeSystem = opts?.includeSystemFields === true;
  const out: ListDetailItem[] = [];
  const seen = new Set<string>();

  for (const f of candidates) {
    if (out.length >= limit) break;
    if (!f || !f.fieldId) continue;
    // ① 排除主字段 / 状态字段 / 已选过的字段
    if (exclude.has(f.fieldId)) continue;
    if (seen.has(f.fieldId)) continue;
    // ② 空值不占位（「没有值」本身不构成信息，占位反而挤掉真正有值的字段）
    const text = typeof f.text === 'string' ? f.text.trim() : '';
    if (!text) continue;
    // ③ 系统字段已在底部单独展示，不进明细行（显式配置时例外）
    if (f.isSystem && !includeSystem) continue;
    seen.add(f.fieldId);
    out.push({ fieldId: f.fieldId, label: f.label || f.fieldId, text });
  }
  return out;
}

/**
 * 把明细行拼成一行文本（`客户名称：XX · 合同号：YY`）。
 *
 * ★ 为什么带字段名：不带名字时用户只看到「否」「2026-11-06」，
 *   根本不知道这是哪个字段的值（这是用户上一个截图里的另一个问题）。
 *
 * ★ 用途：渲染层把它挂在明细行的 `title` 上 —— 明细行是
 *   `white-space: nowrap` + 省略号，3 个「字段名：值」很容易超出卡片宽度被截断，
 *   悬浮时能看到完整内容。（同时也是整行文本形态的唯一出处，供测试与将来复用。）
 */
export function formatListDetailLine(items: ListDetailItem[], separator = ' · '): string {
  // label 缺失时回落 fieldId：宁可显示 `fid9：v`，也不能渲染出 `undefined：v`
  return items.map((i) => `${i.label || i.fieldId}：${i.text}`).join(separator);
}