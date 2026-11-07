/**
 * 选项字段的「值 ↔ 显示名」统一处理（纯逻辑，Node 可测）。
 *
 * 🔴 要解决的线上问题（用户截图反馈）：
 *   编辑态的单选/多选下拉框里直接露出了 `optyPaKF8V`（选项 ID）而不是选项名。
 *
 * 根因是**同一份值在链路上用了两种形态**：
 *   - `recordEdit.cellToFormValue` 从单元格读出 `{id, text}` 后返回了 **id**；
 *   - `FieldRenderer` 的 `optionList` 用的却是 **name**（`{value: o.name}`）。
 *   两者对不上 → Semi Select 在 optionList 里找不到匹配项，就把 value 原样当标签渲染。
 *
 * 约定（本文件是唯一裁决处）：
 *   ① 表单态里，选项字段的值**一律是选项名**（与 optionList 的 value 同形态）；
 *   ② 名字取不到时（选项被删 / 配置被瘦身剥离 / 老数据）**保留原值兜底**，
 *      绝不让值凭空消失 —— 但界面上要显示「未解析」，不允许把 id 露出来。
 *
 * 第 ② 条就是 `buildStaticOptionList` 存在的原因：给当前值补一条占位选项，
 * 让 Semi 有 label 可渲染，从而既能保住值、又不会把 id 显示给用户。
 */
import { FieldConfig } from '../types';

/** 「未解析」占位标签：告诉用户值还在，只是名字取不到了 */
export const UNRESOLVED_OPTION_LABEL = '⚠️ 未解析（原值已保留）';

/** 字段配置里 id → name 的查表 */
function nameByIdMap(field: FieldConfig): Map<string, string> {
  return new Map((field.options ?? []).map((o) => [o.id, o.name]));
}

/** 字段配置里已有的选项名集合 */
function nameSet(field: FieldConfig): Set<string> {
  return new Set((field.options ?? []).map((o) => o.name));
}

/**
 * 把**单元格里的一个选项**解析成显示名。
 *
 * 取值优先级（每一级都是为了「尽量给出人能看懂的文本」）：
 *   1. 单元格自带的 `text` —— 服务端直接给的选项名，最可信；
 *   2. 用 `id` 到字段配置的 options 里查 name —— 单元格没带 text 时的补救；
 *   3. 值本身已经是选项名（有些写入路径会把名字直接当值）；
 *   4. 都取不到 → 返回 null，由调用方决定兜底方式（绝不在这里默默返回 id 当显示名）。
 */
export function resolveOptionName(field: FieldConfig, raw: unknown): string | null {
  if (typeof raw === 'string') {
    if (!raw) return null;
    // 已是选项名 → 原样
    if (nameSet(field).has(raw)) return raw;
    // 是 id → 查名字
    const byId = nameByIdMap(field).get(raw);
    return byId ?? null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if (typeof o.text === 'string' && o.text) return o.text;
    if (typeof o.id === 'string' && o.id) {
      return nameByIdMap(field).get(o.id) ?? null;
    }
  }
  return null;
}

/**
 * 解析一个选项单元格 → **表单态值**（选项名），取不到名字时保留原值兜底。
 *
 * @returns `{ value, resolved }`：`resolved=false` 表示走的是兜底（值是 id 或空）
 */
export function optionFormValue(
  field: FieldConfig,
  raw: unknown
): { value: string | undefined; resolved: boolean } {
  const name = resolveOptionName(field, raw);
  if (name) return { value: name, resolved: true };
  // 兜底：保留原始 id，绝不丢值（显示层负责说「未解析」）
  if (typeof raw === 'string' && raw) return { value: raw, resolved: false };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if (typeof o.id === 'string' && o.id) return { value: o.id, resolved: false };
    if (typeof o.text === 'string' && o.text) return { value: o.text, resolved: false };
  }
  return { value: undefined, resolved: false };
}

/**
 * 构造静态选项的下拉列表。
 *
 * ★ 存在的意义：给「取不到名字但值仍在」的当前值补一条**占位选项**。
 *   不加这一步，Semi Select 找不到匹配项就会把原始 id 当作标签渲染出来 ——
 *   这正是用户截到的 `optyPaKF8V`。补上占位后：
 *     · 值仍然原样保留（保存时不会把它清掉）；
 *     · 界面显示「⚠️ 未解析（原值已保留）」，用户知道该重选一次。
 *
 * @param field 字段配置
 * @param value 当前表单值（单值是字符串；多选是字符串数组）
 */
export function buildStaticOptionList(
  field: FieldConfig,
  value: unknown
): { value: string; label: string }[] {
  const list = (field.options ?? []).map((o) => ({ value: o.name, label: o.name }));
  const known = new Set(list.map((o) => o.value));
  const current = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  for (const v of current) {
    if (typeof v !== 'string' || !v || known.has(v)) continue;
    known.add(v);
    list.push({ value: v, label: UNRESOLVED_OPTION_LABEL });
  }
  return list;
}
