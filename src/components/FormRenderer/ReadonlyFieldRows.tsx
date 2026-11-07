import React from 'react';
import { Tag } from '@douyinfe/semi-ui';
import { ConditionalState, FieldConfig, FormValues } from '../../types';
import { displayCellValue, unresolvedHint } from '../../utils/displayText';
import { fieldGridSpan, isMultiColumn, resolveMainColumns } from '../../utils/mainLayout';
import { isFieldRequired, isHiddenField } from '../../utils/validator';
import { useLinkLabelOf } from './LinkLabelContext';

/**
 * 只读字段的展示值。
 *
 * 🔴 需求（用户截图反馈）：「编辑页面中也要显示内容文本而非单元格代码」。
 *
 * 所以这里**唯一**的取值路径是 `displayCellValue`（纯函数，Node 可测）：
 *   单选/多选的 option.id → 选项名；关联 recordId → 目标表主字段文本；
 *   人员 id → 姓名；附件 → 文件名。任何一项解析不出来都**不显示 id**，
 *   改成浅灰的「无法显示名称」并带 hover 说明 —— 显示 `recvw0QDZX442f`
 *   会让用户以为数据坏了，比留空有害得多。
 *
 * ⚠️ 为什么不用 FieldRenderer 加 disabled：
 *   那仍是控件形态（下拉框/日期选择器），视觉上「能点开却点不动」，
 *   与「查看」语义不符；且控件在 disabled 下对未解析 id 依然会渲染出 id。
 */
export function ReadonlyFieldValue({
  field,
  value,
  rawCell,
}: {
  field: FieldConfig;
  value: unknown;
  /** 原始单元格（附件等表单态承载不了的字段从这里取） */
  rawCell?: unknown;
}) {
  const labelOf = useLinkLabelOf();
  const d = displayCellValue(field, value, labelOf, rawCell);

  if (d.kind === 'empty' && d.unresolved === 0) {
    return <span className="ro-empty">—</span>;
  }

  // 完全解析不出来：给中性占位 + 说明，绝不回落 id
  if (d.texts.length === 0 && d.unresolved > 0) {
    return (
      <span className="ro-unresolved" title={unresolvedHint(d.unresolved)}>
        无法显示名称（{d.unresolved} 项）
      </span>
    );
  }

  if (d.kind === 'tags') {
    return (
      <span className="ro-tags">
        {d.texts.map((t, i) => (
          <Tag key={`${t}-${i}`} size="small" type="light">
            {t}
          </Tag>
        ))}
        {d.unresolved > 0 && (
          <span className="ro-unresolved-inline" title={unresolvedHint(d.unresolved)}>
            +{d.unresolved} 项无法显示
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="ro-value-text">
      {d.texts.join('、')}
      {d.unresolved > 0 && (
        <span className="ro-unresolved-inline" title={unresolvedHint(d.unresolved)}>
          （另有 {d.unresolved} 项无法显示）
        </span>
      )}
    </span>
  );
}

/**
 * 判断某字段值是否"有内容可展示"。
 *
 * 🔴 为什么不能只判 `!== undefined`：
 *   多选/关联/人员/附件的空值是 `[]`，文本的空值可能是 `''` 或纯空格。
 *   只判 undefined 会把一堆空数组当成"有值"，导致查看态被条件隐藏的字段
 *   全都冒出来 —— 与"不要翻出一屏空白"的目标刚好相反。
 *
 * 也刻意**不把 0 / false 当成空**：`0` 是合法金额、`false` 是明确的「否」，
 * 它们丢失比显示出来危害大得多。
 */
export function hasRenderableValue(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/**
 * 一排只读字段（与录入页 `MainForm` / `SubFormVertical` 完全同一套 field-row 布局）。
 *
 * 需求原话：「需要类似前面表单录入页面，几乎同样的排版布局」。
 * 因此这里刻意**复用同一组 class**（field-row / field-label / main-grid）：
 *   样式无需另写一份，录入与查看的描述文案、间距、标签位置天然一致，
 *   后续改录入页排版时查看页自动跟随，不会两边漂移。
 *
 * 🔴 隐藏 / 必填 / 跨列 一律在这里用**与 MainForm 同一组纯函数**推导，
 *   不接受调用方传入各自算好的结果 —— 两套判定必然漂移
 *   （录入页隐藏了字段、查看页却显示，是用户最容易发现的错）。
 */
export function ReadonlyFieldRows({
  fields,
  values,
  rawFields,
  tableId,
  columns: columnsRaw,
  cond,
  rowIndex,
}: {
  fields: FieldConfig[];
  values: FormValues;
  /** 原始单元格（附件等表单态承载不了的字段从这里取） */
  rawFields?: Record<string, unknown>;
  /** 所属表 ID（隐藏 / 必填判定需要表维度） */
  tableId: string;
  /** 排布列数（缺省取 1，与 MainForm 缺省一致） */
  columns?: number;
  /** 条件状态（隐藏规则）。缺省 → 不做隐藏判定，全部展示 */
  cond?: ConditionalState;
  /**
   * 子表行序号：条件规则可以**按行**隐藏字段（rowHiddenFields）。
   * 不传 → 只应用整表级隐藏；传了才与录入页的按行规则完全对齐。
   */
  rowIndex?: number;
}) {
  const columns = resolveMainColumns(columnsRaw);
  const multi = isMultiColumn(columns);

  const rows = fields
    .filter((f) => {
      if (!f.visible) return false;
      // 没有 cond 就不做隐藏判定；有则与录入页同一判定函数（含按行规则）
      if (!cond) return true;
      const hidden = isHiddenField(cond, tableId, f.fieldId, rowIndex);
      if (!hidden) return true;
      /**
       * 🔴 被条件隐藏、但**已有值** → 仍然显示（2026-11-05）。
       *
       * 录入态的隐藏是"引导"：类型选「个人」就别填「公司名称」。
       * 查看态的隐藏是"藏数据"：用户上周填了公司名称，这周类型改成个人，
       *   打开详情页发现那格没了 —— 他会以为数据丢了，甚至去重建。
       *
       * 所以查看态的正确语义是：**有值就展示**，隐藏只用来过滤"没值的无关字段"，
       * 这样既不会翻出一屏空白项，也绝不会把已存在的数据藏起来。
       */
      return hasRenderableValue(values[f.fieldId]);
    })
    .map((f) => {
      const span = fieldGridSpan(f.fieldType, columns);
      return (
        <div
          key={f.fieldId}
          className="field-row"
          style={multi ? { gridColumn: `span ${span}` } : undefined}
        >
          <label className="field-label">
            {/* 只读态不显示必填星：已提交的记录谈论"必填"没有意义 */}
            {f.label || f.fieldName}
          </label>
          <ReadonlyFieldValue
            field={f}
            value={values[f.fieldId]}
            rawCell={rawFields?.[f.fieldId]}
          />
        </div>
      );
    });

  if (!multi) return <div>{rows}</div>;

  return (
    <div
      className="main-grid"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {rows}
    </div>
  );
}