import React from 'react';
import { FieldType } from '@lark-base-open/js-sdk';
import { SubTableConfig, FormValues, ConditionalState, FieldError, UniqueFieldState } from '../../types';
import { isFieldRequired, isHiddenField } from '../../utils/validator';
import { getOptionRefDependencies } from '../../utils/optionRef';
import { FormScope } from '../../utils/formFieldRef';
import {
  appendRow,
  applyRowFieldChange,
  canAppendRow,
  removeRowAt,
  resolveSubLayout,
} from '../../utils/subTableLayout';
import { toast } from '../../utils/toast';
import { FieldRenderer } from './FieldRenderer';
import { SubFormTable } from './SubFormTable';
import { Button } from '@douyinfe/semi-ui';
import { IconPlus, IconMinus } from '@douyinfe/semi-icons';

interface Props {
  sub: SubTableConfig;
  rows: FormValues[];
  onChange: (rows: FormValues[]) => void;
  cond: ConditionalState;
  /** 提交校验后的字段级错误（按行 + 字段下方红字提示） */
  errors?: FieldError[];
  /** 唯一性校验状态，key = `<rowIndex>:<fieldId>` */
  uniqueState?: Record<string, UniqueFieldState>;
  /** 字段失焦回调（触发唯一性校验），需带行索引 */
  onFieldBlur?: (fieldId: string, rowIndex: number) => void;
  /** 配置态实时预览：数据驱动控件不加载数据 */
  preview?: boolean;
  /**
   * ★ 记录编辑态：透传给引用选项控件，禁止「默认选项失效撤回」误删记录里的既有值。
   * 编辑态的值来自记录，与配置的默认选项无关（2026-12-25 审计）。
   */
  editMode?: boolean;
  /** ★ 全表单值作用域（仅当有字段配置了 formRef 时才下传） */
  formScope?: FormScope | null;
  /**
   * ★ 记录编辑态（提交后修改）：
   * - true → **禁止删除行**（删除是不可逆操作，用户明确要求不允许）；
   * - false/undefined → 沿用原有行为（新建表单允许删行）。
   * 新增行是否允许由 `allowAddRows` 单独控制。
   */
  lockRows?: boolean;
  /** 是否允许新增行（undefined = 沿用 sub.allowMultiple 的原语义） */
  allowAddRows?: boolean;
}

/**
 * 子表渲染入口：按 sub.layout 分流到两种展现形式。
 * - 'vertical'（缺省）→ 纵向卡片式，每条记录一张卡片
 * - 'table'          → 横向表格式，每条记录一行，超宽可左右滑动
 * 两者的行变更 / 级联清空 / 默认值填充都走 utils/subTableLayout.ts 的同一组纯函数。
 * ★ React.memo 包裹：理由同 MainForm —— 阻断日期联动写回引发的全树重渲染。
 */
export const SubForm = React.memo(function SubForm(props: Props) {
  if (resolveSubLayout(props.sub) === 'table') {
    return <SubFormTable {...props} />;
  }
  return <SubFormVertical {...props} />;
});

function SubFormVertical({
  sub,
  rows,
  onChange,
  cond,
  errors,
  uniqueState,
  onFieldBlur,
  preview,
  editMode,
  formScope,
  lockRows,
  allowAddRows,
}: Props) {
  const updateRow = (idx: number, fieldId: string, v: unknown) =>
    onChange(rows.map((r, i) => (i === idx ? applyRowFieldChange(sub.fields, r, fieldId, v) : r)));

  /** 新增行：记录编辑态由 allowAddRows 决定，新建态沿用 sub.allowMultiple */
  const canAdd =
    typeof allowAddRows === 'boolean' ? allowAddRows : sub.allowMultiple;

  const addRow = () => {
    if (!canAdd) {
      toast('当前状态下不允许新增行', 'warning');
      return;
    }
    if (!canAppendRow(sub.maxRows, rows.length)) {
      toast(`最多添加 ${sub.maxRows} 条`, 'warning');
      return;
    }
    /**
     * ★ 传入 `formScope`：新增行时主表已填的值就在其中，
     *   因此「选项来自表单取值」的默认选项**在这一刻是可判的**
     *   （与「打开表单时不预填」并不矛盾 —— 那时主表还是空的，域为空）。
     */
    onChange(appendRow(rows, sub.fields, formScope));
  };

  /**
   * ★ 删除行：记录编辑态一律禁止。
   * 这是刻意的硬约束 —— 用户在插件里删掉的子记录会真的从数据表消失，
   * 而编辑场景没有「撤销」通道。需要删明细请到多维表格里操作。
   */
  const removeRow = (idx: number) => {
    if (lockRows) {
      toast('编辑已有记录时不允许删除明细，如需删除请到多维表格中操作', 'warning');
      return;
    }
    onChange(removeRowAt(rows, idx));
  };

  // 仅排除「指向主表的关联字段」本身（提交逻辑自动注入主表 recordId，hydrate 时也会从
  // sub.fields 剔除）；其他关联字段照常渲染为记录选择器，供用户从目标表挑选记录。
  // 条件隐藏按「全表级 + 当前行级」判断（P2-9：子表规则逐行生效）。
  const visibleInRow = (f: SubTableConfig['fields'][number], rowIndex: number) =>
    f.visible &&
    f.fieldId !== sub.linkFieldId &&
    !isHiddenField(cond, sub.tableId, f.fieldId, rowIndex);

  return (
    <div>
      {rows.map((row, idx) => (
        <div key={idx} className="sub-row">
          <div className="sub-row-head">
            <span className="row-num">第 {idx + 1} 条</span>
            {/*
              删除按钮：
              - 记录编辑态（lockRows）**不渲染**，避免用户误点后才发现删了真实数据；
              - 新建态保持原样（allowMultiple 且多于一行时才显示）。
            */}
            {!lockRows && sub.allowMultiple && rows.length > 1 && (
              <Button
                theme="borderless"
                type="danger"
                size="small"
                icon={<IconMinus />}
                className="row-del"
                onClick={() => removeRow(idx)}
              >
                删除此行
              </Button>
            )}
          </div>
          {sub.fields.filter((f) => visibleInRow(f, idx)).map((f) => {
            const err = errors?.find(
              (e) => e.tableId === sub.tableId && e.fieldId === f.fieldId && e.rowIndex === idx
            );
            return (
              <div key={f.fieldId} className={`field-row ${err ? 'field-row--error' : ''}`}>
                <label className="field-label">
                  {isFieldRequired(f, sub.tableId, cond, idx) && (
                    <span className="required-star">*</span>
                  )}
                  {f.label || f.fieldName}
                </label>
                <FieldRenderer
                  field={f}
                  tableId={sub.tableId}
                  value={row[f.fieldId]}
                  onChange={(v) => updateRow(idx, f.fieldId, v)}
                  disabled={f.readonly}
                  formValues={row}
                  formScope={formScope}
                  onBlur={onFieldBlur ? () => onFieldBlur(f.fieldId, idx) : undefined}
                  uniqueStatus={
                    f.unique?.enabled
                      ? (uniqueState?.[`${idx}:${f.fieldId}`]?.status ?? 'idle')
                      : undefined
                  }
                  uniqueHint={uniqueState?.[`${idx}:${f.fieldId}`]?.detail}
                  preview={preview}
                  editMode={editMode}
                />
                {err && <div className="field-err">{err.message}</div>}
              </div>
            );
          })}
        </div>
      ))}
      {canAdd && (
        <Button className="add-row-btn" icon={<IconPlus />} onClick={addRow}>
          添加一行
        </Button>
      )}
    </div>
  );
}
