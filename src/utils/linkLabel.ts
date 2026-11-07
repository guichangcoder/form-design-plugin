/**
 * 关联字段「recordId → 显示文本」的解析（纯逻辑部分，Node 可测）。
 *
 * 🔴 要解决的线上问题（用户截图反馈）：
 *   编辑/查看记录时，关联字段显示成一串 `recvw0QDZX442f`。
 *
 * 根因不在渲染层，而在**数据形态**：
 *   `cellToFormValue` 把关联单元格 `{text, recordIds}` 转成 `recordIds: string[]`
 *   （因为表单控件 LinkSelector 认的是 recordId 数组）。
 *   于是到渲染时手上只有 id，没有文本 —— 谁不认识这个 id，就只能把 id 打到屏幕上。
 *
 * 正确做法：**批量**把 id 换成目标表主字段的文本，一次请求解决整屏，
 * 而不是每个字段各自去捞（那会变成 N 个请求 + 每个都可能在等权限）。
 *
 * 本模块只负责「该去解析哪些 id」（纯函数），真正的取数在 services/linkLabelService.ts。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { FieldConfig, FormValues } from '../types';

/** 标签缓存的复合键分隔符（用不可见字符，避免与 id 自身字符冲突） */
export const LINK_LABEL_SEP = '\u0000';

/** 生成「目标表 + 记录」的缓存键 */
export function linkLabelKey(tableId: string, recordId: string): string {
  return `${tableId}${LINK_LABEL_SEP}${recordId}`;
}

/** 一批待解析的 id（按目标表分组） */
export interface LinkIdDemand {
  tableId: string;
  ids: string[];
}

/**
 * 关联标签查询函数：给定目标表与 recordId 返回文本（未解析到返回 undefined）。
 *
 * 🔴 只定义在这里一处（2026-11-05）：`displayText.ts` 曾各自定义了一份同名类型，
 *   两处独立演化会让「谁能查、查不到算什么」在两套渲染路径下分叉。
 *   单一来源 = 单一判定。
 */
export type LinkLabelLookup = (tableId: string, recordId: string) => string | undefined;

/** 关联字段的取值形态判定：是不是关联类型 */
export function isLinkField(field: FieldConfig): boolean {
  return (
    field.fieldType === FieldType.SingleLink || field.fieldType === FieldType.DuplexLink
  );
}

/**
 * 从一行/多行表单值里收集「需要解析显示文本的关联 recordId」。
 *
 * @param fields 字段配置（只处理关联类型）
 * @param rows 表单值行（主表传 1 行，子表传全部行 —— 主子表共用同一份缓存）
 * @returns 按目标表分组、**去重并已排除已缓存** 的 id 列表
 * @param known 已有标签的键集合（`linkLabelKey`）；命中即不再请求
 */
export function collectLinkIds(
  fields: FieldConfig[],
  rows: FormValues[],
  known?: Set<string>
): LinkIdDemand[] {
  const byTable = new Map<string, Set<string>>();

  for (const f of fields) {
    if (!isLinkField(f)) continue;
    /**
     * 目标表 ID 必须来自字段配置（`linkTableId` 由 hydrate 从元信息补齐）。
     * 缺了就**不去猜**：猜错表会把别的表的记录文本显示在这里，
     * 属于「看起来正常但内容是错的」，比显示 id 更危险。
     */
    const targetTable = f.linkTableId || '';
    if (!targetTable) continue;

    for (const row of rows) {
      const v = row?.[f.fieldId];
      if (!Array.isArray(v)) continue;
      for (const item of v) {
        if (typeof item !== 'string' || !item) continue;
        const key = linkLabelKey(targetTable, item);
        if (known?.has(key)) continue;
        let set = byTable.get(targetTable);
        if (!set) {
          set = new Set<string>();
          byTable.set(targetTable, set);
        }
        set.add(item);
      }
    }
  }

  return [...byTable.entries()].map(([tableId, ids]) => ({
    tableId,
    ids: [...ids],
  }));
}