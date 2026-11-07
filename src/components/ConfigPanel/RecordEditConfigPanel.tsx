import { useMemo } from 'react';
import { FieldType } from '@lark-base-open/js-sdk';
import { Input, TextArea, Select, Switch, Typography } from '@douyinfe/semi-ui';
import { FormPluginConfig, RecordEditConfig } from '../../types';
import { FIELD_TYPE_LABEL } from '../../utils/fieldMapper';

/**
 * 「05 记录查看与修改」配置区块。
 *
 * 需求（用户原文）：「当用户使用该表单插件提交内容后，对于已提交可编辑的记录
 * 可进行选择，并且编辑，权限由多维表格原生控制。」
 *
 * 🔴 本区块只配「看什么、怎么看」，**不配权限**：
 *   谁能读哪些记录 → 多维表格「可阅读的记录范围」；
 *   谁能改哪些记录 → 多维表格「可编辑的记录范围」。
 *   插件不自建权限模型，因此这里刻意没有任何「允许谁编辑」的选项 ——
 *   加一个只会与原生权限打架，且让管理员误以为改这里就生效。
 *
 * 🔴 列表范围也不能用「状态=进行中」这类会随流程变化的字段当过滤条件：
 *   一旦状态变更，记录就从列表里消失，用户连查都查不到，与「可查询、只读」冲突。
 *   状态字段只用于**徽标展示**和**只看可编辑**的便捷筛选。
 */

interface Props {
  config: FormPluginConfig;
  onChange: (next: RecordEditConfig) => void;
}

/**
 * 列表显示字段最多几个（用户要求「显示前三个字段内容」→ 2 改 3）。
 *
 * ⚠️ 与 `src/utils/recordListDisplay.ts` 的 `MAX_LIST_DETAIL_FIELDS`
 *    以及 `configSize.ts` 里 hydrate 的 `.slice(0, N)` **三处必须一致**：
 *    配置端放宽了、反序列化仍按 2 截断，用户选的第 3 个字段刷新后就没了。
 */
const MAX_LIST_DISPLAY_FIELDS = 3;

export function RecordEditConfigPanel({ config, onChange }: Props) {
  const cfg: RecordEditConfig = config.recordEdit ?? { enabled: false };

  /**
   * 主表字段选项（状态字段只能从主表字段里选）。
   * 排除主字段外的所有字段 —— 主字段恒作为卡片标题，选它只会造成重复展示。
   */
  const fieldOptions = useMemo(
    () =>
      config.mainTable.fields
        .filter((f) => f.visible !== false)
        .map((f) => ({
          value: f.fieldId,
          label: `${f.label || f.fieldName || f.fieldId}`,
          isPrimary: !!f.isPrimary,
        })),
    [config.mainTable.fields]
  );

  /** 列表显示字段候选：**排除主字段**（它已经是标题，选它必然重复三次） */
  const listDisplayOptions = useMemo(
    () => fieldOptions.filter((o) => !o.isPrimary).map(({ value, label }) => ({ value, label })),
    [fieldOptions]
  );

  /** 状态字段候选：单选 / 多选 / 文本（这些才可能承载「进行中 / 已提交」这类状态） */
  const statusFieldOptions = useMemo(() => {
    const allow = new Set<number>([
      FieldType.SingleSelect,
      FieldType.MultiSelect,
      FieldType.Text,
    ]);
    return config.mainTable.fields
      .filter((f) => f.visible !== false && allow.has(f.fieldType as number))
      // ★ 同样排除主字段：状态字段值会在卡片上独立显示成标签，
      //   主字段当状态字段 = 同一个值在一张卡片上出现两次
      .filter((f) => !f.isPrimary)
      .map((f) => ({
        value: f.fieldId,
        label: `${f.label || f.fieldName || f.fieldId}（${
          FIELD_TYPE_LABEL[f.fieldType as FieldType] ?? '字段'
        }）`,
      }));
  }, [config.mainTable.fields]);

  /**
   * 可编辑状态值的候选 = 状态字段的**静态选项**。
   * ⚠️ 引用选项（来自其他表）拿不到静态选项列表，此时退化为手工输入，
   *    因为配置阶段不应为了列几个候选值去读源表（可能没权限、也不该在预览态发请求）。
   */
  const statusValueOptions = useMemo(() => {
    if (!cfg.statusFieldId) return [];
    const f = config.mainTable.fields.find((x) => x.fieldId === cfg.statusFieldId);
    const opts = f?.options ?? [];
    return opts.map((o) => ({ value: o.name, label: o.name }));
  }, [cfg.statusFieldId, config.mainTable.fields]);

  const patch = (p: Partial<RecordEditConfig>) => {
    onChange({ ...cfg, ...p });
  };

  return (
    <div>
      {/* 开关 */}
      <div className="subcfg-row" style={{ marginBottom: 4 }}>
        <Typography.Text strong style={{ fontSize: 13 }}>
          启用「我的记录」
        </Typography.Text>
        <Switch
          checked={!!cfg.enabled}
          onChange={(v: boolean) => patch({ enabled: v })}
          size="small"
        />
      </div>
      <Typography.Text
        type="tertiary"
        style={{ display: 'block', fontSize: 12, lineHeight: 1.8, marginBottom: 10 }}
      >
        开启后，填写页会多一个「我的记录」页签：用户可查看自己提交过的记录，
        在有权限时直接修改。关闭则插件行为与现在完全一致。
      </Typography.Text>

      {cfg.enabled && (
        <>
          {/* 权限来源说明 —— 放在最前面，避免管理员白找「权限在哪配」 */}
          <div className="rec-perm-note">
            <div className="rpn-title">权限由多维表格原生控制（这里不用配）</div>
            <div className="rpn-body">
              谁能看见哪些记录 → 多维表格「<b>可阅读的记录范围</b>」；<br />
              谁能修改哪些记录 → 多维表格「<b>可编辑的记录范围</b>」。<br />
              例：可编辑范围设为「合同状态 = 进行中」，则状态一变，该记录自动变只读，
              但用户在列表里<b>仍能看到</b>、能查询，只是改不了。
            </div>
          </div>

          {/* 列表范围 */}
          <div className="subcfg-row" style={{ marginTop: 14 }}>
            <label className="field-label" style={{ minWidth: 88 }}>
              列表范围
            </label>
            <Switch
              checked={cfg.filter?.mineOnly !== false}
              onChange={(v: boolean) =>
                patch({ filter: { ...(cfg.filter ?? {}), mineOnly: v } })
              }
              size="small"
            />
            <Typography.Text type="tertiary" style={{ fontSize: 12, marginLeft: 6 }}>
              只显示我自己提交的记录
            </Typography.Text>
          </div>
          <Typography.Text
            type="tertiary"
            style={{ display: 'block', fontSize: 12, lineHeight: 1.8, marginLeft: 88 }}
          >
            关闭则列出「可阅读范围内」的全部记录（例如团队共享池）。
            无论开关，都只会显示你在多维表格里有查看权限的记录。
          </Typography.Text>

          {/* 列表显示字段 */}
          <div className="field-row" style={{ marginTop: 14 }}>
            <label className="field-label">
              列表显示字段
              <span className="cfg-hint">最多 {MAX_LIST_DISPLAY_FIELDS} 个</span>
            </label>
            <Select
              multiple
              maxTagCount={MAX_LIST_DISPLAY_FIELDS}
              style={{ width: '100%' }}
              placeholder="选填 · 如「合同号」「客户名称」，帮用户在列表里认出记录"
              value={cfg.summaryFieldIds ?? []}
              onChange={(v) => {
                const arr = (Array.isArray(v) ? v : []).slice(0, MAX_LIST_DISPLAY_FIELDS) as string[];
                patch({ summaryFieldIds: arr });
              }}
              optionList={listDisplayOptions}
              filter
              searchPlaceholder="搜索字段"
            />
            <Typography.Text
              type="tertiary"
              style={{ display: 'block', fontSize: 12, lineHeight: 1.7, marginTop: 4 }}
            >
              卡片上会显示这些字段的<b>字段名与值</b>（如「合同号：HT-2026-001」），最多 {MAX_LIST_DISPLAY_FIELDS} 个。
              留空则自动显示主字段之后的 {MAX_LIST_DISPLAY_FIELDS} 个字段。
              <br />
              主字段已自动作为卡片<b>标题</b>显示，故不在候选里；状态字段也一样（见下方）。            </Typography.Text>
          </div>

          {/* 状态字段 */}
          <div className="field-row">
            <label className="field-label">
              状态字段
              <span className="cfg-hint">仅用于展示与筛选</span>
            </label>
            <Select
              style={{ width: '100%' }}
              placeholder="选填 · 如「合同状态」，列表里显示成小标签"
              value={cfg.statusFieldId || undefined}
              onChange={(v) => patch({ statusFieldId: (v as string) || '' })}
              optionList={statusFieldOptions}
              filter
              searchPlaceholder="搜索字段"
              showClear
            />
            <Typography.Text
              type="tertiary"
              style={{ display: 'block', fontSize: 12, lineHeight: 1.7, marginTop: 4 }}
            >
              ⚠️ 状态字段只影响<b>列表上显示什么标签</b>，不参与权限判断 —— 是否真的能改，
              仍以多维表格的权限规则为准（插件不冒充权限来源）。
            </Typography.Text>
          </div>

          {/* 可编辑状态值 */}
          {cfg.statusFieldId && (
            <div className="field-row">
              <label className="field-label">
                视为「可编辑」的状态值
                <span className="cfg-hint">用于「只看可编辑」筛选</span>
              </label>
              {statusValueOptions.length > 0 ? (
                <Select
                  multiple
                  style={{ width: '100%' }}
                  placeholder="如「进行中」「草稿」"
                  value={cfg.editableStatusValues ?? []}
                  onChange={(v) => patch({ editableStatusValues: (v as string[]) ?? [] })}
                  optionList={statusValueOptions}
                  filter
                />
              ) : (
                <Input
                  placeholder="状态字段的选项取自其他表，请手工输入，多个用英文逗号分隔"
                  value={(cfg.editableStatusValues ?? []).join(',')}
                  onChange={(v: string) =>
                    patch({
                      editableStatusValues: v
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                />
              )}
              <Typography.Text
                type="tertiary"
                style={{ display: 'block', fontSize: 12, lineHeight: 1.7, marginTop: 4 }}
              >
                列表上的「只看可编辑」按钮会按这些值筛选。这只是便利开关，
                <b>不是权限来源</b> —— 真实可编辑性由原生权限在保存那一刻裁决。
              </Typography.Text>
            </div>
          )}

          {/* 子表增行 */}
          <div className="subcfg-row" style={{ marginTop: 14 }}>
            <label className="field-label" style={{ minWidth: 88 }}>
              明细行
            </label>
            <Switch
              checked={cfg.allowAddRows !== false}
              onChange={(v: boolean) => patch({ allowAddRows: v })}
              size="small"
            />
            <Typography.Text type="tertiary" style={{ fontSize: 12, marginLeft: 6 }}>
              编辑已有记录时允许「新增明细行」
            </Typography.Text>
          </div>
          <Typography.Text
            type="tertiary"
            style={{ display: 'block', fontSize: 12, lineHeight: 1.8, marginLeft: 88 }}
          >
            无论此开关如何，<b>都不允许通过本插件删除明细行</b>。删除不可逆、且容易误操作，
            需要删除请到多维表格里操作。
          </Typography.Text>

          {/* 只读提示文案 */}
          <div className="field-row" style={{ marginTop: 14, marginBottom: 0 }}>
            <label className="field-label">只读提示文案</label>
            <TextArea
              placeholder="留空使用内置文案。例：合同已提交，如需修改请联系商务管理员。"
              autosize
              rows={2}
              value={cfg.readonlyHint ?? ''}
              onChange={(v: string) => patch({ readonlyHint: v })}
            />
          </div>
        </>
      )}
    </div>
  );
}