import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Select, Typography } from '@douyinfe/semi-ui';
import { FieldConfig, OptionSourceMode } from '../../types';
import { resolveOptionMode } from '../../utils/formFieldRef';
import {
  defaultOptionOf,
  defaultOptionSourceHint,
  isDefaultOptionInDomain,
} from '../../utils/defaultOption';

interface Props {
  visible: boolean;
  /** 正在编辑的单选字段 */
  field: FieldConfig;
  onCancel: () => void;
  /** undefined 表示清除默认选项 */
  onSave: (defaultOption: string | undefined) => void;
}

/**
 * 单选字段「默认选项」编辑器（2026-12-08 新增）。
 *
 * 需求：「单选字段录入时，后台可选择配置 默认选项」——
 *   配置端挑一个默认选项，打开表单时该字段预先带上它。
 *
 * ★★ 为什么**不引入新的配置键**：
 *   落盘仍走既有的 `FieldConfig.defaultValue`（它的管道早就通了，
 *   只差一个能写它的界面）。详见 `utils/defaultOption.ts` 顶部说明。
 *
 * ★ 为什么用「可创建的下拉」而不是纯输入框：
 *   三种选项来源里，`static` 的候选是现成的（`field.options`），
 *   让用户从候选里选能**杜绝手打错字**（打成「进行中 」多一个空格就永远失效，
 *   而失效的默认值在填写态是静默的 —— 用户根本不知道为什么没预填）。
 *   而 `optionRef` / `formRef` 的候选此刻取不到（要读源表、要本表单已填值），
 *   只能允许手打。`allowCreate` 一个控件同时满足两种情形。
 *
 * 🔴 配置端**不在这里发请求**取 optionRef 候选：
 *   ① 为了给一个输入框填候选去扫源表，代价与收益完全不成比例；
 *   ② 源表读到一半失败时给出「候选为空」→ 用户以为没有选项可设；
 *   ③ 真正的域校验在运行时做（枚举完成后复核并撤回，见 RefOptionSelect）。
 */
export function DefaultOptionEditor({ visible, field, onCancel, onSave }: Props) {
  const [value, setValue] = useState<string | undefined>(undefined);
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    if (!visible) return;
    setValue(defaultOptionOf(field));
    setSaveError('');
  }, [visible, field]);

  const mode: OptionSourceMode = resolveOptionMode(field);
  const hint = defaultOptionSourceHint(field);

  /**
   * 候选清单：
   * - `static` → 字段自身的固定选项（可选、可靠）；
   * - 其它来源 → 空（候选要读源表/依赖已填值，配置期拿不到，只能手打）。
   *   但仍把**当前已配的值**补进候选，否则下拉框会把已配的值渲染成空白。
   */
  const optionList = useMemo(() => {
    const out: { value: string; label: string }[] = [];
    const seen = new Set<string>();
    if (mode === 'static') {
      for (const o of field.options ?? []) {
        const name = (o?.name ?? '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push({ value: name, label: name });
      }
    }
    const cur = defaultOptionOf(field);
    if (cur && !seen.has(cur)) out.push({ value: cur, label: cur });
    return out;
  }, [mode, field]);

  const handleSave = () => {
    const v = (value ?? '').trim();
    /**
     * ★ 配置期能同步判定的就当场拦下（`static` 来源）：
     *   让用户在**保存这一刻**就知道「这个值不在选项里」，
     *   而不是等到填写时发现「配了默认值却从不预填」——
     *   后者是静默的，用户几乎不可能自己找到原因。
     *
     * ⚠️ 只拦同步可判的来源。optionRef / formRef 在此刻无法判定，
     *   交给运行时（`isDefaultOptionInDomain` + `shouldRetractDefault`）。
     */
    if (v && mode === 'static') {
      const names = (field.options ?? []).map((o) => o.name);
      if (names.length > 0 && !names.includes(v)) {
        setSaveError('该值不在本字段的固定选项里，填写时无法预填。请从下拉候选中选择，或先到数据表里新增该选项。');
        return;
      }
    }
    onSave(v || undefined);
  };

  /** 当前值是否已失效（仅同步可判的来源会返回 true） */
  const invalidNow =
    !!value &&
    mode === 'static' &&
    !isDefaultOptionInDomain({ ...field, defaultValue: value }, null);

  return (
    <Modal
      title={`默认选项 — ${field.label || field.fieldName}`}
      visible={visible}
      onCancel={onCancel}
      onOk={handleSave}
      okText="保存"
      cancelText="取消"
      width={520}
    >
      <div className="optionref-label">默认选项</div>
      <Select
        style={{ width: '100%' }}
        filter
        allowCreate
        placeholder="从候选里选，或直接输入选项名"
        value={value}
        onChange={(v) => {
          setValue(v === undefined || v === null ? undefined : String(v));
          setSaveError('');
        }}
        optionList={optionList}
        emptyContent={
          mode === 'static'
            ? '本字段还没有固定选项，可直接输入一个选项名'
            : '候选需读取源数据/本表单已填值，配置阶段不加载；此处可直接输入选项名'
        }
      />
      {invalidNow && (
        <Typography.Text type="warning" size="small" style={{ display: 'block', marginTop: 8 }}>
          该值当前不在本字段的选项里。若保存，填写表单时不会预填这个值。
        </Typography.Text>
      )}

      <Typography.Text
        type="tertiary"
        size="small"
        style={{ display: 'block', marginTop: 12, lineHeight: 1.8 }}
      >
        {hint}
        <br />
        默认选项只在打开新表单（以及子表新增行）时生效一次；
        用户改过或清空后不会自动改回来 —— 与「默认当前用户」的行为一致。
        编辑已有记录时不会注入默认值。
      </Typography.Text>

      <Typography.Text
        type="tertiary"
        size="small"
        style={{ display: 'block', marginTop: 8, lineHeight: 1.8 }}
      >
        留空并保存 = 不设默认选项。
      </Typography.Text>

      {saveError && (
        <Typography.Text type="danger" size="small" style={{ display: 'block', marginTop: 8 }}>
          {saveError}
        </Typography.Text>
      )}
    </Modal>
  );
}
