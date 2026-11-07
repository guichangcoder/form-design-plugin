/**
 * 仪表盘 widget 的 addonConfig 字段总字节上限 = 10240（10KB）。
 * 我们的 fields 里塞了 fieldName / fieldType / options / linkTableId 等元数据，
 * 而这些全部可以从 base 重取，没必要持久化。
 *
 * 本文件提供两个函数：
 *   serializeConfig(data)    保存前剥离运行时可重取的元数据
 *   hydrateConfig(thin)      加载后用 base 元数据把字段还原成 FieldConfig 完整形态
 *
 * 设计原则：内存中的 PluginData 始终是 FormPluginConfig 完整形态（组件代码 0 改动）；
 * 只有写盘/读盘穿越持久化层时才做瘦身/补全。
 *
 * 体积估算：30 字段单选列全配置 × 30 个 options → 单表约 10-15KB
 *          瘦身后单表约 2-3KB（每个字段只留几个用户决策字段：visible/required/label/placeholder/defaultValue/readonly/order）
 */
import { FieldConfig, FormPluginConfig, PluginData, RecordEditConfig, SubTableConfig } from '../types';
import {
  FieldMetaLite,
  getFieldMetaList,
  getTableMetaList,
} from './baseService';
/**
 * 🔴 列表显示字段的上限**只有这一份定义源**在 recordListDisplay.ts，
 *    这里 import 而不是写 3 —— 反序列化截断值若与渲染/配置端不一致，
 *    就会出现「配置端能选 3 个、刷新后只剩 2 个」的静默丢失。
 *    configSize.ts 本来就被回归测试直接 import，不引入额外依赖。
 */
import { MAX_LIST_DETAIL_FIELDS } from '../utils/recordListDisplay';

/** 需要被剥离的运行时可重取字段（瘦身：保存前从 FieldConfig 上删掉） */
const STRIP_FIELDS: ReadonlyArray<keyof FieldConfig> = [
  'fieldName',     // 来自 base field.getName()
  'fieldType',     // 来自 base field.getType()
  'options',       // 来自 base field.getProperty(Select).options
  'linkTableId',   // 来自 base field.getProperty(Link).tableId
  'isPrimary',     // ★ 来自 base fieldMeta.isPrimary（主字段标记，保存时剥离、读回时补全）
] as const;

/** 单个字段的"用户决策"字段（保留） */
const KEEP_FIELDS: ReadonlyArray<keyof FieldConfig> = [
  'fieldId',       // 定位
  'visible',       // 用户决策
  'required',      // 用户决策
  'label',         // 用户决策
  'placeholder',   // 用户决策
  'defaultValue',  // 用户决策
  'readonly',      // 用户决策
  'optionRef',     // 用户决策（选项引用：源表/源字段/条件，体积很小）
  'formRef',       // ★ 用户决策（表单内跨区块取值：来源区块/字段，体积很小）
  'unique',        // 用户决策（唯一性校验开关与提示文案）
  'dateAutoFill',  // 用户决策（日期联动预填：来源字段/偏移，体积很小）
  'defaultToCurrentUser', // ★ 用户决策（人员字段默认值＝当前用户，布尔值）
  // ⚠️ 新增任何字段级配置都必须登记到这里，否则保存时被剥离 → 发布后该配置静默丢失
  // 注：未来若加 order/width 等用户决策字段，记得也加进来
] as const;

/**
 * 把单个 FieldConfig 瘦身为「瘦字段」（只保留用户决策 + fieldId）。
 * 这是真正的字节数大头：一个 select 字段的 options 数组（30 项 × {id,name,color}）≈ 1.5KB。
 */
function trimField(f: FieldConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { fieldId: f.fieldId };
  for (const k of KEEP_FIELDS) {
    if (k === 'fieldId') continue;
    const v = (f as any)[k];
    if (v !== undefined) out[k] = v; // 跳过 undefined，序列化更短
  }
  return out;
}

/** 还原单个瘦字段为 FieldConfig，缺少的运行时字段留为 undefined，由 base 补齐 */
function untrimField(stub: any): FieldConfig {
  return {
    fieldId: String(stub.fieldId ?? ''),
    fieldName: stub.fieldName,
    fieldType: stub.fieldType,
    visible: stub.visible !== false, // 缺省视为可见
    required: !!stub.required,
    label: stub.label,
    placeholder: stub.placeholder,
    defaultValue: stub.defaultValue,
    readonly: !!stub.readonly,
    options: stub.options,
    linkTableId: stub.linkTableId,
    optionRef: stub.optionRef,
    formRef: stub.formRef,
    unique: stub.unique,
    dateAutoFill: stub.dateAutoFill,
    defaultToCurrentUser: stub.defaultToCurrentUser,
  };
}

/**
 * 序列化「提交后可编辑」配置。
 *
 * 全部字段都是用户决策（没有可重取的元数据），因此整体保留；
 * 这里只做「剔除 undefined / 空数组」的瘦身，避免把空壳写进 10240 字节预算。
 *
 * 注意：**不要**在这里剥离字段 ID（summaryFieldIds / statusFieldId 等）——
 * 它们是多维表格里的稳定 ID，无法从别处反推出来。
 */
function serializeRecordEdit(cfg: RecordEditConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { enabled: !!cfg.enabled };
  const filter = cfg.filter;
  if (filter) {
    const f: Record<string, unknown> = {};
    if (filter.mineOnly === false) f.mineOnly = false; // 缺省 true，只在显式关闭时存
    const conds = (filter.conditions ?? []).filter((c) => c && c.fieldId);
    if (conds.length > 0) {
      f.conditions = conds.map((c) => ({
        fieldId: c.fieldId,
        operator: c.operator,
        ...(c.value !== undefined ? { value: c.value } : {}),
      }));
    }
    if (Object.keys(f).length > 0) out.filter = f;
  }
  if (cfg.summaryFieldIds?.length) out.summaryFieldIds = [...cfg.summaryFieldIds];
  if (cfg.sortFieldId) out.sortFieldId = cfg.sortFieldId;
  if (cfg.statusFieldId) out.statusFieldId = cfg.statusFieldId;
  if (cfg.editableStatusValues?.length) out.editableStatusValues = [...cfg.editableStatusValues];
  /**
   * 🔴🔴 `allowAddRows` 是**三态**语义，必须能存 false（2026-11-06 整改）。
   *
   * 原实现 `if (cfg.allowAddRows) out.allowAddRows = true;` 只能存 true：
   * 用户关掉「允许新增行」→ false 被序列化丢弃 → 宿主里压根没有这个键 →
   * 读取侧 `if (raw?.allowAddRows)` 同样只能读到 true →
   * 界面上 `checked={cfg.allowAddRows !== false}`（缺省＝开）于是**刷新即恢复开启**。
   * 实测证据：往返探测输出 `LOST ✗ recordEdit.allowAddRows=false`。
   *
   * 正确做法与同函数里的 `mineOnly` 保持一致：**只在用户显式选了 false 时才存 false**，
   * true / undefined 都不落盘（缺省即 true），既省字节又保证语义可区分。
   */
  if (cfg.allowAddRows === false) out.allowAddRows = false;
  if (cfg.readonlyHint) out.readonlyHint = cfg.readonlyHint;
  return out;
}

/**
 * 把整个表单配置瘦身后序列化（保存前调用）。
 * 输出结构：
 *   {
 *     forms: [{
 *       id, version, formTitle, formDescription, themeColor,
 *       mainTable: { tableId, fields: [{fieldId, visible, required, ...}] },  // 字段全瘦
 *       subTables: [{ tableId, linkFieldId, allowMultiple, maxRows, fields: [...] }], // 字段瘦，去掉 tableName/linkFieldName
 *       conditionalRules: [...]  // 全部保留
 *     }],
 *     defaultFormId
 *   }
 */
export function serializeConfig(data: PluginData): any {
  if (!data || !Array.isArray(data.forms)) return data;
  return {
    forms: data.forms.map((form) => ({
      id: form.id,
      version: form.version,
      formTitle: form.formTitle,
      formDescription: form.formDescription,
      themeColor: form.themeColor,
      mainTable: {
        tableId: form.mainTable?.tableId,
        // 区块名称是用户手填的展示文案，无法从 base 重取，必须保留。
        sectionName: form.mainTable?.sectionName,
        // ★ 主表排布列数（1/2/3）：纯用户决策，无法从 base 重取，必须保留。
        //   漏登记 → 配置者保存成功、别人打开时静默退回单列（本项目踩过同类坑）。
        columns: form.mainTable?.columns,
        // 把 tableName 去掉（从 base 拿）
        fields: (form.mainTable?.fields ?? []).map(trimField),
      },
      subTables: (form.subTables ?? []).map((s) => ({
        // ★ 子表 tableId 必须保留：插件运行时靠它定位子表（读/写子表记录）。
        //   注意：应用插件 dataConditions 只授权「主表一条 + baseToken」（官方「仅支持一组条件」），
        //   子表不进 dataConditions，而是靠主表的关联字段（linkFieldId）连带授权。
        tableId: s.tableId,
        linkFieldId: s.linkFieldId,
        // 区块名称同样保留（用户手填，无法重取）
        sectionName: s.sectionName,
        allowMultiple: s.allowMultiple,
        maxRows: s.maxRows,
        // ★ 展现形式（vertical / table）：纯用户决策，无法从 base 重取，必须保留。
        //   漏登记 → 配置者保存成功、别人打开时静默退回纵向卡片（本项目踩过同类坑）。
        layout: s.layout,
        fields: (s.fields ?? []).map(trimField),
      })),
      // 条件规则同样保留真实 tableId，与 dataConditions 声明集对齐。
      conditionalRules: (form.conditionalRules ?? []).map((r) => ({
        ruleId: r.ruleId,
        trigger: {
          tableId: r.trigger?.tableId,
          fieldId: r.trigger?.fieldId,
          operator: r.trigger?.operator,
          value: r.trigger?.value,
        },
        actions: (r.actions ?? []).map((a) => ({
          tableId: a.tableId,
          type: a.type,
          fieldIds: a.fieldIds,
        })),
      })),
      /**
       * ★ 提交后可编辑（2026-11-04）：全部是用户决策，无法从 base 重取，必须整体保留。
       *   漏登记 → 管理员保存成功、发布后「我的记录」入口静默消失（本项目已踩过同类坑两次）。
       *   体积很小（字段 ID 数组 + 布尔 + 可选条件），对 10240 字节上限无压力。
       */
      ...(form.recordEdit ? { recordEdit: serializeRecordEdit(form.recordEdit) } : {}),
    })),
    defaultFormId: data.defaultFormId,
    // ★ 应用模式数据源标记：baseToken 必须随配置持久化（View 态据此用
    //   Workspace.getBitable 重新绑定到同一个多维表格）
    ...(data.baseToken ? { baseToken: data.baseToken } : {}),
    ...(data.baseId ? { baseId: data.baseId } : {}),
  };
}

/**
 * 估算 PluginData 序列化为 JSON 后的字节数（仅用于诊断条显示）。
 * 使用 JSON.stringify，未压缩；飞书后端通常也会再压一次，但 10240 是压缩前/后的明文大小上限。
 */
export function estimateConfigBytes(data: PluginData): number {
  try {
    const json = JSON.stringify(data);
    return typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(json).byteLength
      : new Blob([json]).size;
  } catch {
    return -1;
  }
}

/**
 * 飞书仪表盘 widget 的 `addonConfig` **硬上限**（字节）。
 * 超限时宿主直接拒绝创建/更新：`[page-service] create widget failed:
 * addonConfig exceeded maximum length limit [10240]`，且**没有友好的用户提示**。
 */
export const ADDON_CONFIG_LIMIT = 10240;

/** 字节预算判定结果（供诊断与 UI 提示使用） */
export interface ConfigSizeVerdict {
  /** 是否超限（超限必须拒绝保存，而不是交给宿主静默丢弃） */
  over: boolean;
  /** 是否逼近上限（≥80%，值得在诊断条上提醒） */
  near: boolean;
  bytes: number;
  limit: number;
  /** 占上限的百分比（0~100+，便于直接展示） */
  percent: number;
}

/**
 * 判定瘦身后的配置是否还在 10240 字节预算内 —— 纯函数，供回归测试真实调用。
 *
 * 🔴 为什么必须显式拦（2026-11-06 整改）：
 * 原实现只把字节数打进了诊断条，从不参与成败判断。宿主持不下这份 payload 时
 * 直接丢弃，而插件侧因为 `saveConfig` 没有抛错，依然弹出「✅ 保存成功」——
 * 用户看到的就是「保存了、也提示成功了，可刷新回去还是旧配置」。
 * 实测梯度：20 字段+1 子表 = 5386 B（53%）；30 字段+2 子表 = 8859 B（86%）；
 * 40 字段+3 子表+8 规则 = 12577 B（123%，已超）；3 份表单 = 13228 B（超）。
 *
 * @param bytes estimateConfigBytes 的结果；负数（估算失败）视为不超限，不阻断保存。
 */
export function judgeConfigSize(
  bytes: number,
  limit: number = ADDON_CONFIG_LIMIT
): ConfigSizeVerdict {
  const safeBytes = typeof bytes === 'number' && bytes >= 0 ? bytes : 0;
  const safeLimit = limit > 0 ? limit : ADDON_CONFIG_LIMIT;
  return {
    over: safeBytes > safeLimit,
    near: safeBytes <= safeLimit && safeBytes >= safeLimit * 0.8,
    bytes: safeBytes,
    limit: safeLimit,
    percent: safeLimit > 0 ? Math.round((safeBytes / safeLimit) * 100) : 0,
  };
}

/**
 * 测量**整份配置**的体积 —— 专供配置 UI 实时展示，与 `saveConfig` 的判定**同源**。
 *
 * 🔴 为什么必须与保存同源（而不是 UI 自己 `JSON.stringify(data)` 估一个）：
 *   保存走的是「**瘦身形态**」——`serializeConfig` 会把 fieldName / fieldType /
 *   options / linkTableId / isPrimary 这些运行时可重取的元数据全部剥离。
 *   一个 30 字段的选择型表单，「完整形态」可能 20KB+ 而「瘦身形态」只有 2-3KB
 *   （options 数组是大头，30 项 × N 字段）。
 *   若 UI 用完整形态估算，就会显示「已到 200%、马上超限」，而实际保存轻松通过 ——
 *   用户会立刻不再相信这个数字，比不显示更糟。
 *   反过来若估算过小，又会出现「界面显示 8KB、点保存却报超限」。
 *   所以两边**必须**严格复用 serializeConfig → estimateConfigBytes → judgeConfigSize。
 *
 * 与 `saveConfig` 的差异仅为 `baseId` 标记（保存时异步取，量级几十字节）：
 *   `getBaseId()` 在应用模式下优先返回 baseToken，因此这里用 baseToken 一并补上
 *   `baseId`，使字节数与保存时几乎完全一致。
 *
 * @param data      当前**整份** PluginData（不是单份表单 —— 保存是全量覆盖）
 * @param opts.baseToken  应用模式数据源标记（有则补入，与保存时写入的保持一致）
 */
export function measureConfigSize(
  data: PluginData | null | undefined,
  opts?: { baseToken?: string }
): ConfigSizeVerdict {
  if (!data) return judgeConfigSize(0);
  let thin: any;
  try {
    thin = serializeConfig(data);
  } catch {
    // 估算失败（循环引用等）：按「未超限」处理，不阻断 —— 与 judgeConfigSize 对负数的语义一致
    return judgeConfigSize(-1);
  }
  if (opts?.baseToken && thin && typeof thin === 'object') {
    // 与 saveConfig 写入的标记对齐：baseToken 是权威标识，baseId 取其同值
    thin.baseToken = opts.baseToken;
    thin.baseId = opts.baseToken;
  }
  const bytes = estimateConfigBytes(thin);
  return judgeConfigSize(bytes);
}

/**
 * 超限时给用户的可操作提示：说清「超了多少 / 谁在占体积 / 该怎么减」。
 * 不返回 undefined，调用方可以直接 toast。
 */
export function describeSizeOverflow(v: ConfigSizeVerdict, formCount: number): string {
  const overBy = Math.max(0, v.bytes - v.limit);
  return (
    `配置体积 ${v.bytes} B 超过飞书上限 ${v.limit} B（超 ${overBy} B，占 ${v.percent}%），宿主会直接丢弃这份配置。` +
    `当前共 ${formCount} 份表单。` +
    `请减少：① 表单份数（每份都全量进同一个 10240 预算）；` +
    `② 子表数量与子表字段数；③ 条件规则数量；④ 过长的手填文案（区块名称 / 占位提示 / 只读提示）。`
  );
}

/**
 * 加载后的 PluginData 增加 `__dataIssue` 标记位：
 *   - `__dataIssue: 'empty'` —— 加载的 customConfig 是空的 / 不含任何 forms
 *   - `__dataIssue: 'stale'`  —— 加载的表单在 base 里字段全部对不上号（base 字段被删/改名）
 *   - undefined              —— 一切正常
 *
 * App.tsx 据此判定要不要在 View 态下显示「配置数据发生变更，请重新走配置流程」的清晰提示，
 * 不要让宿主兜底（小提示+大问号占位图）。
 */
export async function hydrateConfig(thin: PluginData): Promise<PluginData & { __dataIssue?: string }> {
  if (!thin || !Array.isArray(thin.forms) || thin.forms.length === 0) {
    return { ...(thin ?? { forms: [] }), forms: thin?.forms ?? [], __dataIssue: 'empty' };
  }
  const startedAt = performance.now();
  try {
    // 表名映射只读一次表列表；字段元信息按 tableId 缓存，避免多份表单重复拉取。
    const tableNames = await safeGetTableNameMap();
    const fieldMetaCache = new Map<string, Promise<FieldMetaLite[]>>();
    const loadFieldMeta = (tableId: string): Promise<FieldMetaLite[]> => {
      let promise = fieldMetaCache.get(tableId);
      if (!promise) {
        promise = safeGetFieldMetaList(tableId);
        fieldMetaCache.set(tableId, promise);
      }
      return promise;
    };
    const hydrated = await Promise.all(
      thin.forms.map((f) => hydrateForm(f, tableNames, loadFieldMeta))
    );
    const out: any = {
      forms: hydrated,
      defaultFormId: thin.defaultFormId,
      // ★ 保留 base 归属标记（loadConfig 的跨 base 校验依赖它；组件侧无感知）
      ...(thin.baseId ? { baseId: thin.baseId } : {}),
      // ★ 保留应用模式数据源标记（保存/重放依赖）
      ...(thin.baseToken ? { baseToken: thin.baseToken } : {}),
    };
    // 健康度检查：所有表单的主表字段是否能从 base 拿到任何字段（type/name）
    const anyMatched = hydrated.some(
      (f: any) =>
        (f.mainTable?.fields ?? []).some((fd: any) => fd.fieldType !== undefined) ||
        (f.subTables ?? []).some((s: any) => (s.fields ?? []).some((fd: any) => fd.fieldType !== undefined))
    );
    if (!anyMatched) out.__dataIssue = 'stale';
    if (hydrated.some((f: any) => (f.subTables ?? []).some((s: any) => !s.tableId))) {
      out.__dataIssue = 'missing-sub-table';
    }
    console.log(
      `[configSize] hydrateConfig 完成：${thin.forms.length} 份表单，耗时 ${Math.round(performance.now() - startedAt)}ms`
    );
    return out;
  } catch (e) {
    console.warn('[configSize] hydrateConfig 失败，原样返回:', e);
    return thin;
  }
}

async function hydrateForm(
  form: FormPluginConfig,
  tableNames: Map<string, string>,
  loadFieldMeta: (tableId: string) => Promise<FieldMetaLite[]>
): Promise<FormPluginConfig> {
  // 主表字段元信息里已经带有关联字段指向的表 ID，旧配置可以直接从这里恢复子表 ID，
  // 不再遍历整个 base 做字段反查。
  const mainMeta = form.mainTable?.tableId
    ? await loadFieldMeta(form.mainTable.tableId)
    : [];
  const subs: SubTableConfig[] = (form.subTables ?? []).map((s) => ({
    ...s,
    tableId:
      s.tableId ||
      mainMeta.find((m) => m.id === s.linkFieldId)?.linkTableId ||
      '',
  }));
  const subMetas: FieldMetaLite[][] = await Promise.all(
    subs.map((s) =>
      s.tableId ? loadFieldMeta(s.tableId) : Promise.resolve([] as FieldMetaLite[])
    )
  );

  // 只用主表/子表已加载的字段构建局部映射，足够恢复同一次联填内的条件规则。
  const fieldTableMap = new Map<string, string>();
  mainMeta.forEach((m) => fieldTableMap.set(m.id, form.mainTable.tableId));
  subs.forEach((s, i) => {
    if (!s.tableId) return;
    (subMetas[i] ?? []).forEach((m) => fieldTableMap.set(m.id, s.tableId!));
  });
  const rules = (form.conditionalRules ?? []).map((r) => ({
    ...r,
    trigger: {
      ...r.trigger,
      tableId: r.trigger?.tableId || fieldTableMap.get(r.trigger?.fieldId ?? '') || '',
    },
    actions: (r.actions ?? []).map((a) => ({
      ...a,
      tableId: a.tableId || fieldTableMap.get(a.fieldIds?.[0] ?? '') || '',
    })),
  }));

  const metaIdxOf = (arr: FieldMetaLite[]) => {
    const m = new Map<string, FieldMetaLite>();
    arr.forEach((x) => m.set(x.id, x));
    return m;
  };
  const mainIdx = metaIdxOf(mainMeta);
  const subIdxs = subs.map((_, i) => metaIdxOf(subMetas[i] ?? []));

  const hydrateField = (stub: any, idx: Map<string, FieldMetaLite>): FieldConfig => {
    const base = untrimField(stub);
    const m = idx.get(base.fieldId);
    if (m) {
      base.fieldName = m.name;
      base.fieldType = m.type;
      base.options = m.options;
      base.linkTableId = (m as any).linkTableId;
      // ★ 主字段标记是运行时元信息（序列化时被剥离），必须在这里补回 ——
      //   配置端要靠它把主字段从「列表显示字段 / 状态字段」候选里排除。
      if ((m as any).isPrimary) base.isPrimary = true;
      // 用户若没改 label，默认用字段名
      if (!base.label) base.label = m.name;
    }
    return base;
  };

  return {
    ...form,
    mainTable: {
      tableId: form.mainTable?.tableId ?? '',
      tableName: tableNames.get(form.mainTable?.tableId ?? '') ?? '',
      sectionName: form.mainTable?.sectionName,
      // ★ 主表排布列数：从瘦身配置原样带回（组件侧据此渲染 1/2/3 列）
      columns: (form.mainTable as any)?.columns,
      fields: (form.mainTable?.fields ?? []).map((s: any) => hydrateField(s, mainIdx)),
    },
    subTables: subs.map((s: SubTableConfig, i: number) => ({
      ...s,
      tableName: tableNames.get(s.tableId) ?? '',
      linkFieldName: mainIdx.get(s.linkFieldId)?.name ?? subIdxs[i].get(s.linkFieldId)?.name,
      // 旧配置可能把 link 字段当成普通子表字段；它由提交逻辑自动维护，读取时直接剔除。
      fields: (s.fields ?? [])
        .filter((sf: any) => sf?.fieldId !== s.linkFieldId)
        .map((sf: any) => hydrateField(sf, subIdxs[i])),
    })),
    conditionalRules: rules,
    /**
     * ★ 提交后可编辑：原样带回（全部是用户决策，无需从 base 补全）。
     *   这里**必须显式赋值**：`...form` 虽然也会带过来，但 hydrate 的入参类型是
     *   瘦身结构，显式赋值能保证「读回来的形态」与「写进去的形态」一致，
     *   避免将来有人在序列化里改字段名后两边悄悄不一致。
     */
    ...(form.recordEdit ? { recordEdit: hydrateRecordEdit(form.recordEdit as any) } : {}),
  };
}

/**
 * 反序列化「提交后可编辑」配置：
 * 只做字段兜底与类型收敛，不猜任何值（例如 mineOnly 缺省为 true 是**语义默认**，
 * 与「用户显式选了 false」必须能区分 —— 序列化时只在 false 时存，正是为此）。
 */
function hydrateRecordEdit(raw: any): RecordEditConfig {
  const out: RecordEditConfig = { enabled: !!raw?.enabled };
  if (raw?.filter) {
    out.filter = {
      mineOnly: raw.filter.mineOnly !== false,
      conditions: Array.isArray(raw.filter.conditions)
        ? raw.filter.conditions
            .filter((c: any) => c && typeof c.fieldId === 'string' && c.fieldId)
            .map((c: any) => ({
              fieldId: c.fieldId,
              operator: c.operator ?? 'is',
              ...(c.value !== undefined ? { value: c.value } : {}),
            }))
        : [],
    };
  }
  if (Array.isArray(raw?.summaryFieldIds)) {
    /**
     * 🔴 上限必须与「渲染端」和「配置端」三处一致（当前 = 3）：
     *   · 渲染端 `MAX_LIST_DETAIL_FIELDS`（recordListDisplay.ts）
     *   · 配置端 `MAX_LIST_DISPLAY_FIELDS`（RecordEditConfigPanel.tsx）
     *   · 反序列化这里 `.slice(0, 3)`
     * 任何一处落后，都会造成「用户选了第 3 个字段 → 保存成功 → 刷新后消失」。
     */
    out.summaryFieldIds = raw.summaryFieldIds
      .filter((x: any) => typeof x === 'string' && x)
      .slice(0, MAX_LIST_DETAIL_FIELDS);
  }
  if (typeof raw?.sortFieldId === 'string' && raw.sortFieldId) out.sortFieldId = raw.sortFieldId;
  if (typeof raw?.statusFieldId === 'string' && raw.statusFieldId) out.statusFieldId = raw.statusFieldId;
  if (Array.isArray(raw?.editableStatusValues)) {
    out.editableStatusValues = raw.editableStatusValues.filter((x: any) => typeof x === 'string');
  }
  /**
   * 🔴 与 serializeRecordEdit 严格配对：只有「显式存了 false」才还原成 false。
   * 缺省（undefined）保持 undefined，让消费端 `!== false` 的语义回落到「开启」。
   * 绝不能写成 `if (raw?.allowAddRows) out.allowAddRows = true` —— 那样 false 永远读不回来。
   */
  if (raw?.allowAddRows === false) out.allowAddRows = false;
  if (typeof raw?.readonlyHint === 'string' && raw.readonlyHint) out.readonlyHint = raw.readonlyHint;
  return out;
}

async function safeGetFieldMetaList(tableId: string): Promise<FieldMetaLite[]> {
  try {
    return await getFieldMetaList(tableId);
  } catch {
    return [];
  }
}

async function safeGetTableNameMap(): Promise<Map<string, string>> {
  try {
    const tables = await getTableMetaList();
    return new Map(tables.map((table) => [table.id, table.name]));
  } catch {
    return new Map();
  }
}
