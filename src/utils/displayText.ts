/**
 * 「单元格值 → 可读文本」的统一判定（纯逻辑，Node 可测）。
 *
 * 🔴 要解决的线上问题（用户截图反馈）：
 *   详情页里关联字段显示 `recvw0QDZX442f`、单选/多选显示 `optxxxxxxxx`。
 *
 * 根因是**表单值与单元格值形态不同**：
 *   表单控件认 id（单选 = option.id，多选 = option.id[]，关联 = recordId[]），
 *   `cellToFormValue` 忠实地把单元格转成了 id 形态 —— 于是渲染时手上只有 id。
 *
 * 所以「显示什么」必须在**渲染前**显式判定一次，绝不能把原始值 `String(v)` 打上去。
 *
 * 三条铁律：
 *   ① 能换成文本就必须换（option id → 选项名、recordId → 目标表主字段文本）；
 *   ② **换不到时宁可不显示，也不显示 id** —— 界面上冒出一串 `rec...` / `opt...`
 *      会让用户以为数据坏了，比留空更有害；
 *   ③ 判定集中在这一个函数里，避免每个渲染分支各自猜类型（之前正是这样漏掉关联字段的）。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { FieldConfig } from '../types';
import { stringifyCellValue } from './cellText';
import type { LinkLabelLookup } from './linkLabel';

/** 显示形态：多值用标签，单值用文本 */
export type DisplayKind = 'empty' | 'text' | 'tags';

export interface DisplayResult {
  kind: DisplayKind;
  /** 待显示的文本项（多值 → 多个） */
  texts: string[];
  /**
   * 有值但无法解析成文本的个数（如关联记录无权限读、选项已被删除）。
   * > 0 时渲染层应给出中性提示，而不是假装这一格是空的。
   */
  unresolved: number;
}

const EMPTY: DisplayResult = { kind: 'empty', texts: [], unresolved: 0 };

/** 关联类型判定 */
function isLinkType(t: FieldType | undefined): boolean {
  return t === FieldType.SingleLink || t === FieldType.DuplexLink;
}

/**
 * 单选 / 多选：把 option.id 还原成选项名。
 *
 * ⚠️ 为什么不能只做「id → name」查表：写入路径 `toSelectCellValue` 在找不到选项时
 * 会把**原值**直接当 id 与 text 一起写（{id:'浙江', text:'浙江'}），
 * 于是回读时 value 可能就是名字本身。两种情况都要能正确显示。
 */
function resolveOptionTexts(
  field: FieldConfig,
  value: unknown
): { texts: string[]; unresolved: number } {
  const options = field.options ?? [];
  const byId = new Map(options.map((o) => [o.id, o.name]));
  const names = new Set(options.map((o) => o.name));

  const one = (raw: unknown): string => {
    if (typeof raw !== 'string' || !raw) return '';
    const asName = byId.get(raw);
    if (asName) return asName;
    // 值本身已经是选项名（见上面注释）
    if (names.has(raw)) return raw;
    // 选项已被删除 / 配置里没有该选项 → 不能显示 id
    return '';
  };

  if (Array.isArray(value)) {
    const texts = value.map(one).filter(Boolean);
    return { texts, unresolved: value.length - texts.length };
  }
  if (value === undefined || value === null || value === '') return { texts: [], unresolved: 0 };
  const t = one(value);
  return t ? { texts: [t], unresolved: 0 } : { texts: [], unresolved: 1 };
}

/** 人员：{id,name}[] → 姓名列表（缺 name 时不显示 id） */
function resolvePersonTexts(value: unknown): { texts: string[]; unresolved: number } {
  if (!Array.isArray(value)) return { texts: [], unresolved: value ? 1 : 0 };
  const texts: string[] = [];
  let unresolved = 0;
  for (const item of value) {
    const o = (item ?? {}) as Record<string, unknown>;
    const name =
      (typeof o.name === 'string' && o.name) || (typeof o.enName === 'string' && o.enName) || '';
    if (name) texts.push(name);
    else unresolved += 1;
  }
  return { texts, unresolved };
}

/** 附件：单元格是 [{name,size,type,token}]（表单态拿不到 File，故只能读原始值） */
function resolveAttachmentTexts(value: unknown): { texts: string[]; unresolved: number } {
  if (!Array.isArray(value)) return { texts: [], unresolved: value ? 1 : 0 };
  const texts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item) {
      texts.push(item);
      continue;
    }
    const o = (item ?? {}) as Record<string, unknown>;
    if (typeof o.name === 'string' && o.name) texts.push(o.name);
  }
  return { texts, unresolved: 0 };
}

/**
 * 把某字段的值转成「可直接显示」的文本。
 *
 * @param field   字段配置（要 options / linkTableId / fieldType）
 * @param value   表单态值（可能已是 Date / id / id[]）
 * @param lookup  关联标签查询（缺省 → 关联字段一律视为未解析，只显示占位）
 * @param rawCell 原始单元格（可选）。附件等「表单态无法承载」的字段从这里取。
 */
export function displayCellValue(
  field: FieldConfig,
  value: unknown,
  lookup?: LinkLabelLookup,
  rawCell?: unknown
): DisplayResult {
  const t = field.fieldType;

  // 附件：表单态恒为 undefined（cellToFormValue 明确不转换）→ 必须走原始单元格
  if (t === FieldType.Attachment) {
    const r = resolveAttachmentTexts(rawCell ?? value);
    if (r.texts.length === 0) return r.unresolved > 0 ? { kind: 'text', texts: [], unresolved: r.unresolved } : EMPTY;
    return { kind: 'tags', texts: r.texts, unresolved: 0 };
  }

  if (value === undefined || value === null || value === '') {
    // 值为空但原始单元格有内容（如未知类型字段）→ 退回通用文本化，避免「有数据却显示空」
    if (rawCell !== undefined && rawCell !== null) {
      const fallback = stringifyCellValue(rawCell).trim();
      if (fallback) return { kind: 'text', texts: [fallback], unresolved: 0 };
    }
    return EMPTY;
  }

  if (t === FieldType.Checkbox) {
    return { kind: 'text', texts: [value ? '是' : '否'], unresolved: 0 };
  }

  if (t === FieldType.DateTime) {
    const d = value instanceof Date ? value : new Date(value as any);
    return {
      kind: 'text',
      texts: [Number.isFinite(d.getTime()) ? d.toLocaleString() : String(value)],
      unresolved: 0,
    };
  }

  if (t === FieldType.Currency) {
    const n = typeof value === 'number' ? value : Number(value);
    return {
      kind: 'text',
      texts: [Number.isFinite(n) ? `¥ ${n.toLocaleString()}` : String(value)],
      unresolved: 0,
    };
  }

  if (t === FieldType.Progress) {
    const n = typeof value === 'number' ? value : Number(value);
    return { kind: 'text', texts: [Number.isFinite(n) ? `${n}%` : String(value)], unresolved: 0 };
  }

  if (t === FieldType.SingleSelect || t === FieldType.MultiSelect) {
    const r = resolveOptionTexts(field, value);
    if (r.texts.length === 0) {
      return { kind: 'text', texts: [], unresolved: Math.max(1, r.unresolved) };
    }
    return {
      kind: t === FieldType.MultiSelect ? 'tags' : 'text',
      texts: r.texts,
      unresolved: r.unresolved,
    };
  }

  if (t === FieldType.User) {
    const r = resolvePersonTexts(value);
    if (r.texts.length === 0) return { kind: 'text', texts: [], unresolved: Math.max(1, r.unresolved) };
    return { kind: 'tags', texts: r.texts, unresolved: r.unresolved };
  }

  if (isLinkType(t)) {
    const ids = Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && !!x) : [];
    if (ids.length === 0) return EMPTY;
    const tableId = field.linkTableId || '';
    const texts: string[] = [];
    let unresolved = 0;
    for (const id of ids) {
      // 没有目标表 ID 就不去猜表（猜错表会显示别处记录的名字，比不显示更糟）
      const label = tableId && lookup ? lookup(tableId, id) : undefined;
      if (label) texts.push(label);
      else unresolved += 1;
    }
    if (texts.length === 0) return { kind: 'text', texts: [], unresolved };
    return { kind: 'tags', texts, unresolved };
  }

  // 其余（文本 / 电话 / 邮箱 / 超链接 / 数字 / 评分 / 未知）→ 通用文本化
  const text = stringifyCellValue(value).trim();
  return text ? { kind: 'text', texts: [text], unresolved: 0 } : EMPTY;
}

/** 未解析项的提示文案（渲染层 hover 用；不暴露 id） */
export function unresolvedHint(count: number): string {
  if (count <= 0) return '';
  return `${count} 项无法显示名称（可能是记录已被删除，或你没有查看它的权限）`;
}