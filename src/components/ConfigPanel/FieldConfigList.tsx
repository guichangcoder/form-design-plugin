import React, { useState } from 'react';
import { DateAutoFillConfig, FieldConfig, FormFieldRef, OptionReference, PersonReference, type CustomerApiConfig, type CustomerLookupConfig } from '../../types';
import { FIELD_TYPE_LABEL } from '../../utils/fieldMapper';
import { FieldTypeIcon } from '../../utils/fieldTypeIcons';
import { describeOffset } from '../../utils/dateCalc';
import { Button, Input, Switch, Typography } from '@douyinfe/semi-ui';
import { IconSearch, IconLink, IconCalendar, IconLayers, IconMember, IconApartment, IconCheckList } from '@douyinfe/semi-icons';
import {
  advancedEntryOptionsFor,
  canConfigCustomerLookup,
  canConfigDefaultOptionEntry,
  canConfigFormRef,
  canConfigOptionRef,
  canUniqueCheckType as canUniqueCheck,
  hasAnyAdvancedEntry,
  isDateFieldType as isDateField,
  isUserFieldType as isUserField,
  applyDupMode,
  dupModeOf,
} from '../../utils/configEntry';
import { defaultOptionOf } from '../../utils/defaultOption';
import { OptionRefEditor } from './OptionRefEditor';
import { DateAutoFillEditor } from './DateAutoFillEditor';
import { FormRefEditor, RefBlockOption } from './FormRefEditor';
import { PersonRefEditor } from './PersonRefEditor';
import { CustomerLookupEditor } from './CustomerLookupEditor';
import { DefaultOptionEditor } from './DefaultOptionEditor';

interface Props {
  fields: FieldConfig[];
  onChange: (fields: FieldConfig[]) => void;
  /**
   * ★ 本字段所在区块的 tableId（用于「表单取值」的来源候选里排除自身区块）。
   * 未传时「表单取值」入口不显示 —— 保证未接入的调用方行为完全不变。
   */
  currentTableId?: string;
  /**
   * ★ 本表单中的其它区块（主表 + 其它子表），供「表单取值」选择来源。
   * 未传 / 为空时「表单取值」入口不显示。
   */
  otherBlocks?: RefBlockOption[];
  /**
   * ★ 表单级「客户档案录入接口」注册表（2026-12-03 新增）。
   * 未传 / 为空时**「客户档案录入」入口仍然显示**（与 formRef 的「不传就隐藏」不同），
   * 因为它不依赖任何候选数据、数据源就在配置面板里：
   * 注册表为空时点进去会明确提示「请先登记接口」，这比「入口莫名消失」友好得多。
   */
  customerApis?: CustomerApiConfig[];
}

/**
 * 高级配置区入口判定（isSelectField / canConfigOptionRef / canConfigFormRef …）
 * 已抽到 `src/utils/configEntry.ts` —— 纯函数，回归测试可真实调用，
 * 避免「只靠源码正则证明字样存在、证明不了运行时产出」的假绿。
 *
 * ★ 唯一性 / 日期 / 人员 三个**类型级**判定同样上提到 configEntry
 *   （`canUniqueCheckType` / `isDateFieldType` / `isUserFieldType`），
 *   并由 `advancedEntryOptionsFor(f.fieldType)` 统一推导整块守门的入参 ——
 *   保证「渲染侧」与「回归测试」用的是**同一条判定链路**，不会各写一套而漂移。
 */

export function FieldConfigList({ fields, onChange, currentTableId, otherBlocks, customerApis }: Props) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  // P2-10：字段搜索（大表下快速定位字段）。搜索时禁用拖拽排序，避免索引错乱。
  const [keyword, setKeyword] = useState('');
  // 引用选项编辑器：正在编辑的字段索引（null = 关闭）
  const [refEditIndex, setRefEditIndex] = useState<number | null>(null);
  // 表单取值编辑器：正在编辑的字段索引（null = 关闭）
  const [formRefEditIndex, setFormRefEditIndex] = useState<number | null>(null);
  // 日期联动预填编辑器：正在编辑的字段索引（null = 关闭）
  const [dateEditIndex, setDateEditIndex] = useState<number | null>(null);
  // 人员名册引用编辑器：正在编辑的字段索引（null = 关闭）
  const [personRefEditIndex, setPersonRefEditIndex] = useState<number | null>(null);
  // 客户档案录入编辑器：正在编辑的字段索引（null = 关闭）
  const [customerEditIndex, setCustomerEditIndex] = useState<number | null>(null);
  // 默认选项编辑器：正在编辑的字段索引（null = 关闭）
  const [defaultOptEditIndex, setDefaultOptEditIndex] = useState<number | null>(null);

  /** 是否可用「表单取值」：调用方提供了其它区块候选（旧调用方不传 → 入口不出现，零变化） */
  const formRefAvailable = (otherBlocks?.length ?? 0) > 0;

  const update = (idx: number, patch: Partial<FieldConfig>) => {
    onChange(fields.map((f, i) => (i === idx ? { ...f, ...patch } : f)));
  };

  // —— 拖拽排序 ——
  const handleDragStart = (e: React.DragEvent, idx: number) => {
    setDragIndex(idx);
    e.dataTransfer.effectAllowed = 'move';
    // 兼容 Firefox：必须设置 dataTransfer.setData 才能触发拖拽
    e.dataTransfer.setData('text/plain', String(idx));
  };

  const handleDragOver = (e: React.DragEvent, idx: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (overIndex !== idx) {
      setOverIndex(idx);
    }
  };

  const handleDragLeave = () => {
    setOverIndex(null);
  };

  const handleDrop = (e: React.DragEvent, targetIdx: number) => {
    e.preventDefault();
    if (dragIndex === null || dragIndex === targetIdx) {
      setDragIndex(null);
      setOverIndex(null);
      return;
    }
    const next = [...fields];
    const [removed] = next.splice(dragIndex, 1);
    next.splice(targetIdx, 0, removed);
    onChange(next);
    setDragIndex(null);
    setOverIndex(null);
  };

  const handleDragEnd = () => {
    setDragIndex(null);
    setOverIndex(null);
  };

  if (!fields.length) {
    return <div className="empty-tip">请先选择数据表，字段将自动载入</div>;
  }

  const kw = keyword.trim().toLowerCase();
  // 搜索时按关键字过滤展示；索引仍对应原始 fields，保证 update 正确
  const visibleIndexes = fields
    .map((f, idx) => ({ f, idx }))
    .filter(({ f }) => !kw || (f.fieldName ?? '').toLowerCase().includes(kw) || (f.label ?? '').toLowerCase().includes(kw));

  return (
    <div>
      {fields.length >= 8 && (
        <Input
          size="small"
          prefix={<IconSearch />}
          placeholder={`搜索字段（共 ${fields.length} 个）`}
          value={keyword}
          onChange={(v: string) => setKeyword(v)}
          style={{ marginBottom: 8 }}
          showClear
        />
      )}
      {visibleIndexes.length === 0 && (
        <div className="empty-tip">没有匹配「{keyword}」的字段</div>
      )}
      {visibleIndexes.map(({ f, idx }) => {
        const isDragging = dragIndex === idx;
        const isOver = overIndex === idx;
        return (
          <div
            key={f.fieldId}
            className={`cfg-field-row ${f.visible ? '' : 'hidden'} ${isDragging ? 'dragging' : ''} ${isOver ? 'drag-over' : ''}`}
            draggable={!kw}
            onDragStart={(e) => handleDragStart(e, idx)}
            onDragOver={(e) => handleDragOver(e, idx)}
            onDragLeave={handleDragLeave}
            onDrop={(e) => handleDrop(e, idx)}
            onDragEnd={handleDragEnd}
          >
            {/* 第一行：拖拽把手 + 类型图标 + 字段名 + 类型徽标 */}
            <div className="cfg-field-main">
              <span className="drag-handle" title="拖拽调整顺序">
                <span className="drag-dots" />
              </span>
              <span className="f-type-icon" title={FIELD_TYPE_LABEL[f.fieldType] ?? String(f.fieldType)}>
                <FieldTypeIcon type={f.fieldType} />
              </span>
              <span className="f-name" title={f.fieldName}>
                {f.fieldName}
              </span>
              <span className="f-type">{FIELD_TYPE_LABEL[f.fieldType] ?? f.fieldType}</span>
            </div>
            {/* 第二行：显示标签输入 + 显示/必填开关（窄面板下保证全部可见可配） */}
            <div className="cfg-field-controls">
              <div className="f-label-input">
                <Input
                  placeholder="显示标签"
                  value={f.label}
                  onChange={(v: string) => update(idx, { label: v })}
                  size="small"
                />
              </div>
              <label className="f-toggle">
                <Switch
                  size="small"
                  checked={f.visible}
                  onChange={(v: boolean) => update(idx, { visible: v })}
                />
                显示
              </label>
              <label className="f-toggle">
                <Switch
                  size="small"
                  checked={f.required}
                  disabled={!f.visible}
                  onChange={(v: boolean) => update(idx, { required: v })}
                />
                必填
              </label>
            </div>
            {/* 第三行：字段级高级配置 —— 唯一性校验 / 日期联动 / 引用选项 / 客户档案录入 */}
            {/* 🔴 整块守门走 `hasAnyAdvancedEntry` 纯函数（不再手写内联表达式）：
                此前这里是内联的 `canUniqueCheck(..) || isDateField(..) || ...`，
                与 configEntry 的同名纯函数各判一套 —— 新增高级入口时只改一处 →
                整块父容器不渲染 → 子项按钮再对也看不见（正是「配置过的东西莫名消失」）。
                收敛为单一实现后，回归测试对纯函数的断言才真正覆盖线上渲染条件。 */}
            {hasAnyAdvancedEntry(f, advancedEntryOptionsFor(f.fieldType)) && (
              <div className="cfg-field-optionref">
                {canUniqueCheck(f.fieldType) && (
                  <label
                    className="f-toggle"
                    title="输入完成（失焦）时全量校验该值在数据表中是否已存在，并在输入框右侧提示；重复时阻止提交。⚠️ 与「客户档案库判重」二选一：本开关打开会自动关掉档案库判重，反之亦然"
                  >
                    <Switch
                      size="small"
                      /**
                       * 🔴 勾选态取**真实生效口径**（`dupModeOf === 'table'`），不裸取 `f.unique?.enabled`：
                       *   存量配置里两者可能同时为真，而运行时 `isUniqueChecked` 判为 `'library'`
                       *   （表内让位）。若这里仍按 `f.unique.enabled` 显示成「已开」，
                       *   就会出现「界面开着、实际不跑」——用户怎么查都查不出为什么。
                       */
                      checked={dupModeOf(f) === 'table'}
                      disabled={!f.visible}
                      onChange={(v: boolean) => {
                        /**
                         * ★ 互斥由 `applyDupMode` 单点产出（2026-12-08）：
                         *   打开本开关 → 同时把 `checkDupInLibrary` 关掉（二选一）；
                         *   关闭本开关 → 回到 `'none'`（两者都关）。
                         *   🔴 不手写 `update(idx, { unique: ... })` —— 那样不会碰另一档，
                         *     结果是两个键同时为真、`dupModeOf` 只认一个，另一个变幽灵配置。
                         */
                        update(idx, applyDupMode(f, v ? 'table' : 'none'));
                      }}
                    />
                    唯一性校验
                  </label>
                )}
                {isDateField(f.fieldType) && (
                  <Button
                    size="small"
                    theme="borderless"
                    type={f.dateAutoFill ? 'primary' : 'tertiary'}
                    icon={<IconCalendar />}
                    onClick={() => setDateEditIndex(idx)}
                  >
                    {f.dateAutoFill
                      ? `联动预填 ${describeOffset(f.dateAutoFill)}`
                      : '联动预填…'}
                  </Button>
                )}
                {canConfigOptionRef(f) && (
                  <Button
                    size="small"
                    theme="borderless"
                    type={f.optionRef && !f.formRef ? 'primary' : 'tertiary'}
                    icon={<IconLink />}
                    onClick={() => setRefEditIndex(idx)}
                    title="选项来自源数据表的历史记录（读服务端，需源表查看权限）"
                  >
                    {f.optionRef
                      ? `已启用引用选项${(f.optionRef.conditions ?? []).length ? `（${(f.optionRef.conditions ?? []).length} 个条件）` : ''}`
                      : '引用选项…'}
                  </Button>
                )}
                {canConfigFormRef(f) && formRefAvailable && (
                  <Button
                    size="small"
                    theme="borderless"
                    type={f.formRef ? 'primary' : 'tertiary'}
                    icon={<IconLayers />}
                    onClick={() => setFormRefEditIndex(idx)}
                    title="选项来自本表单其他区块已录入的值（纯本地、零请求、实时联动）"
                  >
                    {f.formRef ? '已启用表单取值' : '表单取值…'}
                  </Button>
                )}
                {isUserField(f.fieldType) && (
                  <label
                    className="f-toggle"
                    title="打开表单时该人员字段自动填入当前填写者；填写人可自行改选或删除，改过后不再回填"
                  >
                    <Switch
                      size="small"
                      checked={!!f.defaultToCurrentUser}
                      disabled={!f.visible}
                      onChange={(v: boolean) => update(idx, { defaultToCurrentUser: v || undefined })}
                    />
                    默认当前用户
                  </label>
                )}
                {isUserField(f.fieldType) && (
                  <Button
                    size="small"
                    theme="borderless"
                    type={f.personRef ? 'primary' : 'tertiary'}
                    icon={<IconMember />}
                    onClick={() => setPersonRefEditIndex(idx)}
                    title="候选来自受控的员工名册表（由管理员维护、全员可读），因此不受「本表记录可见范围」限制 —— 部分权限的用户也能搜到指定人员"
                  >
                    {f.personRef ? '已启用名册引用' : '人员名册引用…'}
                  </Button>
                )}
                {canConfigDefaultOptionEntry(f) && (
                  <Button
                    size="small"
                    theme="borderless"
                    type={defaultOptionOf(f) ? 'primary' : 'tertiary'}
                    icon={<IconCheckList />}
                    onClick={() => setDefaultOptEditIndex(idx)}
                    title="打开表单时该单选字段预先选中这个选项；用户仍可改选。若该选项后来被改名/删除，则不预填"
                  >
                    {defaultOptionOf(f) ? `默认 ${defaultOptionOf(f)}` : '默认选项…'}
                  </Button>
                )}
                {canConfigCustomerLookup(f) && (
                  <Button
                    size="small"
                    theme="borderless"
                    type={f.customerLookup?.enabled ? 'primary' : 'tertiary'}
                    icon={<IconApartment />}
                    onClick={() => setCustomerEditIndex(idx)}
                    title="录入时查询权威企业库，用户从「规范公司全称」候选中选定后才录入，防止同一客户出现多种写法"
                  >
                    {f.customerLookup?.enabled ? '已启用客户档案录入' : '客户档案录入…'}
                  </Button>
                )}
              </div>
            )}
          </div>
        );
      })}
      <Typography.Text type="tertiary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
        拖拽左侧把手可调整字段显示顺序 · 隐藏字段不参与录入与必填校验
      </Typography.Text>
      {dateEditIndex !== null && fields[dateEditIndex] && (
        <DateAutoFillEditor
          visible
          field={fields[dateEditIndex]}
          siblingFields={fields}
          onCancel={() => setDateEditIndex(null)}
          onSave={(cfg: DateAutoFillConfig | undefined) => {
            update(dateEditIndex, { dateAutoFill: cfg });
            setDateEditIndex(null);
          }}
        />
      )}
      {refEditIndex !== null && fields[refEditIndex] && (
        <OptionRefEditor
          visible
          field={fields[refEditIndex]}
          siblingFields={fields}
          onCancel={() => setRefEditIndex(null)}
          onSave={(optionRef: OptionReference | undefined) => {
            update(refEditIndex, { optionRef });
            setRefEditIndex(null);
          }}
        />
      )}
      {formRefEditIndex !== null && fields[formRefEditIndex] && (
        <FormRefEditor
          visible
          field={fields[formRefEditIndex]}
          currentTableId={currentTableId ?? ''}
          otherBlocks={otherBlocks ?? []}
          onCancel={() => setFormRefEditIndex(null)}
          onSave={(formRef: FormFieldRef | undefined) => {
            update(formRefEditIndex, { formRef });
            setFormRefEditIndex(null);
          }}
        />
      )}
      {personRefEditIndex !== null && fields[personRefEditIndex] && (
        <PersonRefEditor
          visible
          field={fields[personRefEditIndex]}
          onCancel={() => setPersonRefEditIndex(null)}
          onSave={(personRef: PersonReference | undefined) => {
            update(personRefEditIndex, { personRef });
            setPersonRefEditIndex(null);
          }}
        />
      )}
      {customerEditIndex !== null && fields[customerEditIndex] && (
        <CustomerLookupEditor
          visible
          field={fields[customerEditIndex]}
          apis={customerApis ?? []}
          /**
           * ★ 本区块全部字段：供「关键字公式」点选插入引用。
           * 🔴 传**本区块**的 `fields`（不是表单全部字段）——
           *   关键字公式读的是「同一次填写里的另一个字段」，
           *   跨区块（子表 N 行）引用到底读哪一行无法解释，从形态上就不该允许。
           */
          siblingFields={fields}
          onCancel={() => setCustomerEditIndex(null)}
          onSave={(customerLookup: CustomerLookupConfig | undefined, patch?: Partial<FieldConfig>) => {
            /**
             * ★ 合并两件事（2026-12-08）：
             *   ① `customerLookup`（本弹窗的主体）；
             *   ② `patch`（查重方式二选一的互斥结果，由 `applyDupMode` 产出）——
             *      它可能同时要改 `field.unique`（字段列表那个开关）与 `checkDupInLibrary`。
             *   🔴 顺序：先铺 patch 再写 customerLookup，确保弹窗的主体结果**最终生效**，
             *     不会被 patch 里可能存在的 customerLookup 覆盖。
             */
            update(customerEditIndex, { ...(patch ?? {}), customerLookup });
            setCustomerEditIndex(null);
          }}
        />
      )}
      {defaultOptEditIndex !== null && fields[defaultOptEditIndex] && (
        <DefaultOptionEditor
          visible
          field={fields[defaultOptEditIndex]}
          onCancel={() => setDefaultOptEditIndex(null)}
          onSave={(defaultOption: string | undefined) => {
            /**
             * 🔴 明确指出「清空 = 不设默认选项」：传 `undefined` 会被浅合并保留成
             *   `defaultValue: undefined`。序列化侧（configSize）按「缺省值不落盘」剥离它，
             *   运行时 `resolveDefaultValue` 也把 undefined 当「没配」——两条链路一致，
             *   不会留下幽灵值。
             */
            update(defaultOptEditIndex, { defaultValue: defaultOption });
            setDefaultOptEditIndex(null);
          }}
        />
      )}
    </div>
  );
}
