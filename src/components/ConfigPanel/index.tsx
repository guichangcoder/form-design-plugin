import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FormPluginConfig, CONFIG_VERSION, genId, FieldConfig, CustomerApiConfig } from '../../types';
import { useTableMeta } from '../../hooks/useTableMeta';
import { useFieldMeta } from '../../hooks/useFieldMeta';
import { getLinkTargetTableId, metaToFieldConfig } from '../../services/baseService';
import { Input, TextArea, Select, Button, Typography } from '@douyinfe/semi-ui';
import { IconPlus } from '@douyinfe/semi-icons';
import { FieldConfigList } from './FieldConfigList';
import { CustomerApiEditor } from './CustomerApiEditor';
import { SubTableConfig } from './SubTableConfig';
import { RuleEditor } from './RuleEditor';
import { RecordEditConfigPanel } from './RecordEditConfigPanel';
import { BasePicker } from './BasePicker';
import { toast } from '../../utils/toast';
import { DEFAULT_THEME, PRESET_COLORS, applyThemeColor } from '../../utils/theme';
import { canListBases } from '../../services/appContext';
import { MAIN_COLUMNS_OPTIONS, resolveMainColumns } from '../../utils/mainLayout';
import { shouldAdoptIncoming } from '../../utils/configDraft';
import { contentFingerprint } from '../../utils/stableJson';

interface Props {
  initialConfig: FormPluginConfig | null;
  /**
   * ★ 表单级「客户档案录入接口」注册表（`PluginData.customerApis`，2026-12-07 新增）。
   *
   * 🔴 `initialConfig` 只承载**一份表单**，而注册表是**整份配置的顶层**成员，
   *   两者不在同一层，因此必须由父级单独传进来。不传 → 面板「05」区恒为空，
   *   且保存时会把已存注册表抹掉（详见组件内 useState 初始化处的长注释）。
   *
   * 缺省不传时行为与加入本 prop 之前一致（回退到 `initialConfig.customerApis`）。
   */
  initialCustomerApis?: CustomerApiConfig[];
  onSave: (config: FormPluginConfig) => void;
  onCancel: () => void;
  /** 应用模式：显示数据源（多维表格）选择器 */
  appMode?: boolean;
  /** 当前已选 baseToken（配置回填用） */
  baseToken?: string;
  /** 数据源切换回调：父级需要记录 baseToken 并清空旧草稿 */
  onBaseChange?: (baseToken: string, baseName: string) => void;
  /** 草稿实时变化回调：应用模式「左预览」用它渲染实时表单预览 */
  onDraftChange?: (draft: FormPluginConfig) => void;
  /**
   * ★ 配置区顶部插槽（体积条 + 导入/导出按钮）。
   *
   * 🔴 设计为**可选**：不传时渲染结果与加入本 prop 之前**完全一致**（零破坏）。
   *   它是「父级往配置面板里塞一块固定头部」的唯一入口，避免为此改动
   *   面板内部任何既有逻辑（保存校验 / 草稿同步 / Hook 顺序全部不动）。
   */
  headerExtra?: React.ReactNode;
}

/**
 * 新建空白表单的初始配置。
 *
 * 🔴 `id` 必须**一次生成、反复复用**（2026-11-06 整改 P1-7）。
 *
 * 原实现每次调用都 `genId()`，而 `defaultConfig()` 会被 `useState` 初始化函数调用，
 * 组件每重挂载一次（key 变化、配置态来回切换）就产生一个**新的表单 id**。
 * 上层 `handleSaveForm` 是按 `form.id` 匹配更新的：
 *   匹配到 → 更新那份；匹配不到 → **追加一份新表单**（`[...base.forms, form]`）。
 * 于是配置态多进出几次就多出几份"新建表单"，`defaultFormId` 还指向最初那份，
 * 用户看到的就是「我改的配置没生效」（其实改到了一份新的空壳上）。
 *
 * 修法：模块级懒生成一次，同一次页面会话内所有 `defaultConfig()` 共享同一个 id。
 * 语义上也正确：它代表「本会话正在创建的那份表单」，刷新后重新生成也无妨
 * （刷新时用户还没填任何内容，不会与已有表单冲突）。
 */
let pendingFormId: string | null = null;
function defaultConfig(): FormPluginConfig {
  if (!pendingFormId) pendingFormId = genId();
  return {
    id: pendingFormId,
    version: CONFIG_VERSION,
    formTitle: '新建表单',
    formDescription: '',
    themeColor: DEFAULT_THEME,
    mainTable: { tableId: '', tableName: '', sectionName: '', fields: [] },
    subTables: [],
    conditionalRules: [],
  };
}

/**
 * 配置保存成功（或用户明确放弃）后调用，让下一份新建表单拿到新 id。
 * 不调用也不会出错：同一会话内连续新建会复用同一 id，
 * 但 `handleSaveForm` 在第一次保存后就把它写进 forms，后续保存是「更新」而非「追加」，
 * 行为正确。显式重置是为了支持「一份配置里创建第二份独立表单」的场景。
 */
export function resetPendingFormId(): void {
  pendingFormId = null;
}

/** 分区卡片头：编号 + 标题 + 右侧说明 */
function SectionHead({ num, title, desc }: { num: string; title: string; desc?: string }) {
  return (
    <div className="sec-head">
      <span className="sec-num">{num}</span>
      <span className="sec-title">{title}</span>
      {desc && <span className="sec-desc">{desc}</span>}
    </div>
  );
}

export function ConfigPanel({ initialConfig, initialCustomerApis, onSave, onCancel, appMode, baseToken, onBaseChange, onDraftChange, headerExtra }: Props) {
  const { tables } = useTableMeta();
  const [draft, setDraft] = useState<FormPluginConfig>(() => {
    const base = initialConfig && initialConfig.mainTable ? initialConfig : defaultConfig();
    /**
     * 🔴🔴 表单级「客户档案录入接口」注册表必须随草稿一起初始化（2026-12-07 缺陷修复）。
     *
     * 该注册表在数据模型上属**整份配置的顶层**（`PluginData.customerApis`），
     * 而 `initialConfig` 传进来的只是其中**一份表单**（`FormPluginConfig`）。
     * 原实现只 `useState(() => initialConfig)` → 草稿里的 `customerApis` 恒为 undefined
     * → 面板「05 客户档案录入接口」总是空白（看起来"没保存"）；
     * → 而且保存时 `form.customerApis` 也是空的，等于把已存注册表**反向抹掉**。
     * 由父级显式传入（`initialCustomerApis`）才是这份环境信息的正确来源。
     */
    return initialCustomerApis
      ? { ...base, customerApis: initialCustomerApis }
      : { ...base, customerApis: base.customerApis };
  });
  const { fields: mainFields } = useFieldMeta(draft.mainTable.tableId || undefined);

  /**
   * 🔴 外部配置变化时同步草稿。
   *
   * 背景：`useState` 的初始化函数**只在首次挂载执行一次**，之后 `initialConfig`
   * 怎么变都不会再进 draft。于是「保存后只生效一次、再进配置态看不到上次配置、
   * 刷新后配置像丢了」——根因就在这一行没有监听。
   *
   * 🔴🔴 2026-11-06 修正：判定必须用**内容指纹**，不能用 `draftMountKey`。
   *   `draftMountKey` 只含结构（表单 id/版本/主表/列数/字段 id 序列/子表 id 序列），
   *   实测「只改 formTitle / label / visible / required / 条件规则」时指纹完全相同
   *   → shouldAdoptIncoming 返回 false → 草稿不采纳新配置 → 界面停在上一个对象。
   *   两者职责分离：
   *     · 父级传下来的 `key` 用 draftMountKey（结构变才重挂载，改文案不丢焦点）；
   *     · 这里用 contentFingerprint（内容变就必须采纳）。
   */
  const adoptedKeyRef = useRef<string | null>(null);
  const draftRef = useRef<FormPluginConfig>(draft);
  draftRef.current = draft;
  /**
   * ★ 「外部配置」的完整内容指纹 = 表单内容 + 接口注册表内容（2026-12-07）。
   * 🔴 必须把 `initialCustomerApis` 一并纳入：注册表与表单在数据模型上分属两层，
   *   只盯 `initialConfig` 会漏掉「别人改了接口注册表」这一种外部变化。
   */
  const externalKey = useMemo(
    () =>
      `${contentFingerprint(initialConfig ?? null)}#apis:${contentFingerprint(initialCustomerApis ?? null)}`,
    [initialConfig, initialCustomerApis]
  );
  // 首次挂载即记录当前指纹：避免挂载后立刻把自己覆盖一遍
  if (adoptedKeyRef.current === null) {
    adoptedKeyRef.current = externalKey;
  }
  useEffect(() => {
    const incomingKey = externalKey;
    const should = shouldAdoptIncoming(incomingKey, adoptedKeyRef.current, false);
    if (!should) return;
    if (initialConfig && initialConfig.mainTable) {
      console.log('[ConfigPanel] 检测到外部配置内容变化，同步草稿', incomingKey.length);
      /**
       * 🔴 采纳时必须带上注册表：只 `setDraft(initialConfig)` 会让草稿的 `customerApis`
       *   恒为 undefined（`initialConfig` 是单份表单，本就不含该字段）→
       *   保存时反向抹掉已存注册表（与 useState 初始化处同一个缺陷的第二次入口）。
       */
      setDraft({ ...initialConfig, customerApis: initialCustomerApis });
      adoptedKeyRef.current = incomingKey;
    } else {
      // 外部变成 null（例如切换数据源清空配置）：也要记下指纹，否则下次同样内容会再判一次
      adoptedKeyRef.current = incomingKey;
    }
  }, [externalKey, initialConfig, initialCustomerApis]);

  // 应用模式必须显式选择数据源后才能继续配置（P0-1：不混用默认 base）
  const needBase = !!appMode && canListBases();
  const baseReady = !needBase || !!baseToken;

  // 主题色实时预览：draft 变化即应用到页面
  useEffect(() => {
    applyThemeColor(draft.themeColor);
  }, [draft.themeColor]);

  // 草稿实时外抛（左预览布局用）
  useEffect(() => {
    onDraftChange?.(draft);
  }, [draft, onDraftChange]);

  // 主表选择后，自动用其字段初始化表单配置
  useEffect(() => {
    if (mainFields.length && draft.mainTable.fields.length === 0 && draft.mainTable.tableId) {
      setDraft((d) => ({
        ...d,
        mainTable: { ...d.mainTable, fields: mainFields.map(metaToFieldConfig) },
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mainFields]);

  /**
   * ★ 「表单取值」的来源候选区块 = 本表单的全部区块（主表 + 各子表）。
   * 调用方按需过滤掉「当前区块」（编辑器内也会再兜一层，避免自引用）。
   * 仅影响配置面板的可选项，不参与任何持久化。
   */
  const refBlocks = useMemo(() => {
    const out: { tableId: string; label: string; fields: FieldConfig[] }[] = [];
    if (draft.mainTable.tableId) {
      out.push({
        tableId: draft.mainTable.tableId,
        label: `${draft.mainTable.sectionName || draft.mainTable.tableName || '主表信息'}（主表）`,
        fields: draft.mainTable.fields,
      });
    }
    draft.subTables.forEach((s, i) => {
      if (!s.tableId) return;
      out.push({
        tableId: s.tableId,
        label: `${s.sectionName || s.tableName || `子表${i + 1}`}（子表）`,
        fields: s.fields,
      });
    });
    return out;
  }, [draft.mainTable, draft.subTables]);

  const updateMainTable = (tableId: any) => {
    const t = tables.find((x) => x.id === tableId);
    const newName = t?.name ?? '';
    setDraft((d) => {
      if (d.mainTable.tableId === tableId) return d;
      const prevSection = d.mainTable.sectionName ?? '';
      const prevName = d.mainTable.tableName;
      // 区块名称：未自定义（为空 或 仍等于旧表名）时，跟随新表名自动填充；
      // 已手动改过则保留用户的文字。
      const newSection = !prevSection || prevSection === prevName ? newName : prevSection;
      return {
        ...d,
        mainTable: { ...d.mainTable, tableId, tableName: newName, sectionName: newSection, fields: [] },
        // 主表变化后，旧子表关联和规则可能指向另一张主表，必须重新配置。
        subTables: [],
        conditionalRules: [],
      };
    });
  };

  const save = async () => {
    if (needBase && !baseToken) {
      toast('请先选择数据源多维表格', 'warning');
      return;
    }
    if (!draft.mainTable.tableId) {
      toast('请先选择主表', 'warning');
      return;
    }
    if (!draft.mainTable.fields.some((f) => f.visible)) {
      toast('主表至少需显示一个字段', 'warning');
      return;
    }
    for (const sub of draft.subTables) {
      if (!sub.tableId) {
        toast('存在未选择数据表的子表', 'warning');
        return;
      }
      if (!sub.linkFieldId) {
        toast(`子表「${sub.tableName}」未选择指向主表的关联字段`, 'warning');
        return;
      }
    }
    // 保存前用宿主元数据校验一次，避免旧配置/表结构变更后仍能进入填写态。
    const invalidLinks: string[] = [];
    for (const sub of draft.subTables) {
      try {
        const target = await getLinkTargetTableId(sub.tableId, sub.linkFieldId);
        if (target !== draft.mainTable.tableId) {
          invalidLinks.push(sub.tableName || sub.tableId);
        }
      } catch {
        invalidLinks.push(sub.tableName || sub.tableId);
      }
    }
    if (invalidLinks.length) {
      toast(`请重新选择关联字段：${invalidLinks.join('、')} 未指向主表`, 'error');
      return;
    }
    console.log('[ConfigPanel] 校验通过，准备 onSave', draft);
    Promise.resolve()
      .then(async () => {
        await onSave(draft);
      })
      .catch((e) => {
        console.error('[ConfigPanel] onSave 异常:', e);
        toast(`保存失败：${(e as Error)?.message ?? String(e)}`, 'error');
      });
  };

  return (
    <div>
      {/* 顶部插槽（体积条 / 导入导出）。放在 fieldset 外 —— fieldset[disabled] 会连按钮一起禁掉 */}
      {headerExtra}

      {/* 00 数据源（应用模式必选，官方 P0-1：Workspace 绑定） */}
      {needBase && (
        <div className="section-card">
          <SectionHead num="00" title="数据源" desc="必填 · 选择本表单要写入的多维表格" />
          <div className="sec-body">
            <BasePicker
              value={baseToken}
              onChange={(token, name) => onBaseChange?.(token, name)}
            />
            {!baseToken && (
              <Typography.Text type="warning" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
                请先选择数据源多维表格，再配置主表/子表
              </Typography.Text>
            )}
          </div>
        </div>
      )}

      {/* 未选数据源时，后续配置区锁定（防止把默认 base 的表配进来）。
          fieldset disabled 只能禁原生控件，Semi 组件需配合 pointerEvents 拦截 */}
      <fieldset
        disabled={!baseReady}
        style={{
          border: 'none',
          padding: 0,
          margin: 0,
          minWidth: 0,
          opacity: baseReady ? 1 : 0.55,
          pointerEvents: baseReady ? 'auto' : 'none',
        }}
      >
      {/* 01 基本信息 */}
      <div className="section-card">
        <SectionHead num="01" title="基本信息" desc="表单标题与说明" />
        <div className="sec-body">
          <div className="field-row">
            <label className="field-label">
              <span className="required-star">*</span>表单标题
            </label>
            <Input
              value={draft.formTitle}
              placeholder="例如：项目立项申请"
              onChange={(v: string) => setDraft((d) => ({ ...d, formTitle: v }))}
            />
          </div>
          <div className="field-row" style={{ marginBottom: 0 }}>
            <label className="field-label">表单描述</label>
            <TextArea
              value={draft.formDescription}
              placeholder="填写说明、注意事项（可选）"
              autosize
              rows={2}
              onChange={(v: string) => setDraft((d) => ({ ...d, formDescription: v }))}
            />
          </div>
          <div className="field-row" style={{ marginBottom: 0, marginTop: 14 }}>
            <label className="field-label">
              主题颜色
              <span
                style={{
                  fontWeight: 400,
                  color: '#6b7280',
                  fontSize: 12,
                  marginLeft: 8,
                }}
              >
                顶栏、按钮、分区徽章等将随之联动
              </span>
            </label>
            <div className="theme-picker">
              {PRESET_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`theme-swatch ${draft.themeColor === c ? 'active' : ''}`}
                  style={{ background: c }}
                  title={c}
                  onClick={() => setDraft((d) => ({ ...d, themeColor: c }))}
                />
              ))}
              <label
                className={`theme-swatch custom ${
                  PRESET_COLORS.includes(draft.themeColor ?? '') ? '' : 'active'
                }`}
                style={{ background: draft.themeColor || DEFAULT_THEME }}
                title="自定义颜色"
              >
                <input
                  type="color"
                  value={draft.themeColor || DEFAULT_THEME}
                  onChange={(e) => setDraft((d) => ({ ...d, themeColor: e.target.value }))}
                />
              </label>
            </div>
            <div className="theme-current">
              当前：<b>{draft.themeColor || DEFAULT_THEME}</b>
              {PRESET_COLORS.includes(draft.themeColor ?? '') ? '（预设）' : '（自定义）'}
            </div>
          </div>
        </div>
      </div>

      {/* 02 主表 */}
      <div className="section-card">
        <SectionHead num="02" title="主表" desc="必填 · 表单的主记录" />
        <div className="sec-body">
          <div className="field-row">
            <label className="field-label">区块名称</label>
            <Input
              value={draft.mainTable.sectionName ?? ''}
              placeholder="默认与表格名称一致，可手动修改"
              onChange={(v: string) => setDraft((d) => ({ ...d, mainTable: { ...d.mainTable, sectionName: v } }))}
            />
          </div>
          <Select
            style={{ width: '100%' }}
            placeholder="选择主表"
            value={draft.mainTable.tableId || undefined}
            onChange={updateMainTable}
            optionList={tables.map((t) => ({ value: t.id, label: t.name }))}
            filter
            searchPlaceholder="搜索数据表"
          />

          {/* 排布列数：默认单列（纵向），可选双列 / 三列让短控件并排 */}
          <div className="subcfg-row" style={{ marginTop: 12 }}>
            <Typography.Text type="tertiary" style={{ fontSize: 12, minWidth: 64 }}>
              排布列数
            </Typography.Text>
            <div className="layout-choice">
              {MAIN_COLUMNS_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`layout-choice-btn ${
                    resolveMainColumns(draft.mainTable.columns) === n ? 'active' : ''
                  }`}
                  onClick={() =>
                    setDraft((d) => ({ ...d, mainTable: { ...d.mainTable, columns: n } }))
                  }
                >
                  <span className={`lcb-icon lcb-icon--cols lcb-icon--cols${n}`} />
                  <span className="lcb-text">
                    <b>{n === 1 ? '单列' : n === 2 ? '双列' : '三列'}</b>
                    <i>
                      {n === 1 ? '每行一个字段（默认）' : '短控件并排，减少滚动'}
                    </i>
                  </span>
                </button>
              ))}
            </div>
          </div>
          <Typography.Text
            type="tertiary"
            style={{ display: 'block', marginTop: 6, fontSize: 12, lineHeight: 1.7 }}
          >
            多列时，多行文本、附件、关联记录会自动跨满整行（这些控件压在半栏里会难以使用）；
            窄屏会自动降回单列。
          </Typography.Text>

          <div style={{ marginTop: 12 }}>
            <FieldConfigList
              fields={draft.mainTable.fields}
              onChange={(f) => setDraft((d) => ({ ...d, mainTable: { ...d.mainTable, fields: f } }))}
              currentTableId={draft.mainTable.tableId}
              otherBlocks={refBlocks}
              customerApis={draft.customerApis ?? []}
            />
          </div>
        </div>
      </div>

      {/* 03 子表 */}
      <div className="section-card">
        <SectionHead num="03" title="子表" desc="可选 · 关联主表的明细" />
        <div className="sec-body">
          {draft.subTables.map((sub, i) => (
          <SubTableConfig
            key={i}
            index={i}
            sub={sub}
            tables={tables}
            mainTableId={draft.mainTable.tableId}
            otherBlocks={refBlocks}
            customerApis={draft.customerApis ?? []}
            onChange={(s) =>
                setDraft((d) => ({
                  ...d,
                  subTables: d.subTables.map((x, idx) => (idx === i ? s : x)),
                }))
              }
              onRemove={() =>
                setDraft((d) => ({ ...d, subTables: d.subTables.filter((_, idx) => idx !== i) }))
              }
            />
          ))}
          {draft.subTables.length === 0 && (
            <div className="empty-tip" style={{ marginBottom: 10 }}>
              无需子表可跳过。需要主子表联动录入时，点击下方「添加子表」（子表内需先建好指向主表的关联字段）。
            </div>
          )}
          <Button
            theme="borderless"
            icon={<IconPlus />}
            onClick={() =>
              setDraft((d) => ({
                ...d,
                subTables: [
                  ...d.subTables,
                  { tableId: '', tableName: '', sectionName: '', linkFieldId: '', fields: [], allowMultiple: true },
                ],
              }))
            }
          >
            添加子表
          </Button>
        </div>
      </div>

      {/* 04 条件显示规则 */}
      <div className="section-card">
        <SectionHead num="04" title="条件显示规则" desc="字段值联动显隐 / 必填" />
        <div className="sec-body">
          <RuleEditor
            config={draft}
            rules={draft.conditionalRules}
            onChange={(r) => setDraft((d) => ({ ...d, conditionalRules: r }))}
          />
        </div>
      </div>

      {/* 05 客户档案录入接口（表单级注册表） */}
      <div className="section-card">
        <SectionHead
          num="05"
          title="客户档案录入接口"
          desc="可选 · 企业库查询接口（自建代理），供文本字段防脏数据录入"
        />
        <div className="sec-body">
          <CustomerApiEditor
            value={draft.customerApis ?? []}
            onChange={(next) => setDraft((d) => ({ ...d, customerApis: next }))}
          />
        </div>
      </div>

      {/* 06 记录查看与修改（提交后可编辑） */}
      <div className="section-card">
        <SectionHead
          num="06"
          title="记录查看与修改"
          desc="可选 · 提交后在插件里查看 / 修改自己的记录"
        />
        <div className="sec-body">
          <RecordEditConfigPanel
            config={draft}
            onChange={(next) => setDraft((d) => ({ ...d, recordEdit: next }))}
          />
        </div>
      </div>

      {/* 底部操作 */}
      <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
        <Button theme="solid" type="primary" className="save-config-btn" onClick={save} block>
          保存配置
        </Button>
        <Button className="save-config-btn" onClick={onCancel}>
          取消
        </Button>
      </div>
      <Typography.Text type="tertiary" style={{ display: 'block', textAlign: 'center', marginTop: 10, fontSize: 12 }}>
        保存后进入填写模式；可随时回到配置模式调整
      </Typography.Text>
      </fieldset>
    </div>
  );
}
