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
import { FieldConfig, FormPluginConfig, PluginData, RecordEditConfig, SubTableConfig, CustomerApiConfig } from '../types';
import {
  FieldMetaLite,
  getFieldMetaList,
  getTableMetaList,
} from './baseService';
/**
 * `getTableStrict` 用于「表名映射缺失时按 tableId 兜底取表名」。
 * 与 baseService 内部用的是同一个严格绑定入口，不会退化成宿主默认 base，
 * 因此不会把别的多维表格的同名表混进来。
 */
import { getTableStrict } from './appContext';
/**
 * 🔴 列表显示字段的上限**只有这一份定义源**在 recordListDisplay.ts，
 *    这里 import 而不是写 3 —— 反序列化截断值若与渲染/配置端不一致，
 *    就会出现「配置端能选 3 个、刷新后只剩 2 个」的静默丢失。
 *    configSize.ts 本来就被回归测试直接 import，不引入额外依赖。
 */
import { MAX_LIST_DETAIL_FIELDS } from '../utils/recordListDisplay';
/**
 * 🔴 接口「用途」的判定**只有这一份定义源**在 `utils/customerLookup.apiPurposeOf()`。
 *   这里 import 而不是在 `hydrateCustomerApis` 里再写一份 `dupCheck?.enabled` 判断 ——
 *   两处各判一套 ⇒ 迟早出现「序列化按新口径、读回按旧口径，面板与运行时错配」。
 *   ⚠️ `customerLookup.ts` 零 import（刻意的），故不会形成循环依赖。
 */
import { apiPurposeOf } from '../utils/customerLookup';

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
  'personRef',     // ★ 用户决策（人员名册引用：源表 + 人员字段，体积很小）2026-11-14
  'customerLookup', // ★ 用户决策（客户档案录入：开关 + 接口 id + 阈值，体积很小）2026-12-03
  // ⚠️ 新增任何字段级配置都必须登记到这里，否则保存时被剥离 → 发布后该配置静默丢失
  // 注：未来若加 order/width 等用户决策字段，记得也加进来
] as const;

/**
 * 「缺省即真 / 缺省即假」的布尔字段：只在**偏离缺省**时才落盘（三态瘦身，2026-11-09 新增）。
 *
 * 🔴 为什么能省、为什么安全：
 *   这三个键每字段约占 44 B（`"visible":true,` + `"required":false,` + `"readonly":false,`），
 *   一个 30 字段的表单白占 ~1.3 KB，而它们写下的全是**代码自己的缺省值**。
 *   还原侧 `untrimField` 早已写成「缺省即还原」：
 *     · `visible: stub.visible !== false`  → 无键 ⇒ true
 *     · `required: !!stub.required`        → 无键 ⇒ false
 *     · `readonly: !!stub.readonly`        → 无键 ⇒ false
 *   因此剥离后读回的取值与剥离前**完全一致**，是零功能损失的无损瘦身。
 *
 * ⚠️ 往这两个名单里加字段前，必须确认还原侧的缺省方向与之匹配
 *    （写成 `!== 缺省值` 或 `!!`）。否则会出现「关掉开关 → 保存成功 → 刷新又打开」，
 *    本项目在 `allowAddRows` 上正是踩过「false 存不进也读不回」的坑。
 */
const DEFAULT_TRUE_FIELDS: ReadonlyArray<keyof FieldConfig> = ['visible'] as const;
const DEFAULT_FALSE_FIELDS: ReadonlyArray<keyof FieldConfig> = ['required', 'readonly'] as const;

/**
 * 把单个 FieldConfig 瘦身为「瘦字段」（只保留用户决策 + fieldId）。
 * 这是真正的字节数大头：一个 select 字段的 options 数组（30 项 × {id,name,color}）≈ 1.5KB。
 */
function trimField(f: FieldConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { fieldId: f.fieldId };
  for (const k of KEEP_FIELDS) {
    if (k === 'fieldId') continue;
    const v = (f as any)[k];
    if (v === undefined) continue; // 跳过 undefined，序列化更短
    /**
     * ★ label 与字段名重复时不落盘（约省 22 B/字段）。
     *   配置端 `metaToFieldConfig` 默认 `label: meta.name`，即**用户没改过显示名**时
     *   两者恒等 —— 存下来纯属冗余。还原侧 `hydrateField` 已有
     *   `if (!base.label) base.label = m.name`，会用手填/字段名补回。
     *   🔴 只有「用户**改过**显示名」时 label ≠ fieldName，那时必须原样保留，
     *      否则配置者自定义的标签会静默丢失（本项目反复踩过同类坑）。
     */
    if (k === 'label' && v === f.fieldName) continue;
    // ★ 三态瘦身：等于缺省值就不落盘（还原侧补回，见 DEFAULT_*_FIELDS 注释）
    if (DEFAULT_TRUE_FIELDS.includes(k) && v === true) continue;
    if (DEFAULT_FALSE_FIELDS.includes(k) && v === false) continue;
    out[k] = v;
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
    personRef: stub.personRef,
    customerLookup: stub.customerLookup,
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
        /**
         * 🔴🔴 区块名称：**有值就一律落盘，不再做「等于表名就省掉」的剥离**（2026-11-10 修正）。
         *
         * 上一版为省约 25 B/区块写成了「≠ tableName 才存」，理由是
         * 「hydrate 拿不到时会回退到 base 里读到的表名 —— 显示结果一致」。
         * **这个理由是错的**，实测证据（复现脚本，`.tmp_probe_section2.mjs`）：
         *
         *   配置面板选择表后会自动把 sectionName 填成表名（`SubTableConfig` 的 onChange
         *   `newSection = !sub.sectionName || sub.sectionName === sub.tableName ? newName : ...`）。
         *   于是「用户没改区块名」这种最常见形态恰好是 sectionName === tableName
         *   → 被剥离 → 落盘 `undefined` → 读回只能靠 `tableNames.get(tableId)` 补。
         *   而 `safeGetTableNameMap()` 的 catch 分支返回 **空 Map**，一旦
         *   `base.getTableMetaList()` 抛错（RPC 不支持 / 未授权 / 沙箱不可用），
         *   表名全成 `''` → 渲染式 `sectionName || tableName || '子表N'`
         *   一路落到兜底 → 界面显示「子表1」「子表2」，用户自定义的区块名看起来"丢了"。
         *   实测输出：`B. getTableMetaList 抛错 → 界面显示：主表="主表信息" 子表="子表1"`。
         *
         * 🔴 判定原则：**只有「去掉之后一定能按同一语义补回」的内容才允许剥离**。
         *   `tableName` 能从 base 重取（所以它被剥离是安全的）；
         *   但 `sectionName` 是**用户决策**，它的"补回"依赖一次可能失败的网络调用 ——
         *   这不是等价变换，是拿可靠性换 25 字节。10240 的预算不该省在这里。
         *
         * 顺带修掉一个更隐蔽的问题：表被改名后，旧的「sectionName === 旧表名」记录
         * 仍会被判为"没改过"而被剥离，加载时补成**新表名** → 用户保存的区块名被静默换成别的文字。
         */
        ...(form.mainTable?.sectionName ? { sectionName: form.mainTable.sectionName } : {}),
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
        // 🔴 子表区块名同理：有值就存（理由见主表 sectionName 处的长注释，2026-11-10 修正）。
        //   省这 25 B 会让「未自定义区块名」的最常见形态在读回时退化成「子表N」。
        ...(s.sectionName ? { sectionName: s.sectionName } : {}),
        allowMultiple: s.allowMultiple,
        maxRows: s.maxRows,
        // ★ 展现形式（vertical / table）：纯用户决策，无法从 base 重取，必须保留。
        //   漏登记 → 配置者保存成功、别人打开时静默退回纵向卡片（本项目踩过同类坑）。
        layout: s.layout,
        fields: (s.fields ?? []).map(trimField),
      })),
      /**
       * 条件规则：剥离可推导的 `tableId`（约省 40 B/条，2026-11-09）。
       *
       * 🔴 为什么可剥：`hydrateForm` 会按 `trigger.fieldId` / `actions[].fieldIds[0]`
       *   用「字段 → 所属表」映射（base 内 fieldId 全局唯一）反推回真实 tableId：
       *     `tableId: r.trigger?.tableId || fieldTableMap.get(fieldId) || ''`
       *   这正是 `baseService.buildFieldTableMap` 注释里写明的「持久化层剥离了
       *   子表/条件规则的 tableId，加载时通过字段 ID 反查」——本次是恢复既定设计。
       *   ⚠️ 若 base 元信息读不到，该映射为空 → 规则 tableId 退化为 ''，
       *      但此时整份配置本就会判为 `__dataIssue='stale'` 并拒绝渲染，属同一降级路径。
       */
      conditionalRules: (form.conditionalRules ?? []).map((r) => ({
        ruleId: r.ruleId,
        trigger: {
          fieldId: r.trigger?.fieldId,
          operator: r.trigger?.operator,
          value: r.trigger?.value,
        },
        actions: (r.actions ?? []).map((a) => ({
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
    /**
     * ★ 客户档案录入接口注册表（2026-12-03）：表单级、**全部是用户决策**
     *   （接口地址 / 请求头 / 结果路径…全无法从 base 重取），必须整体保留。
     *   漏登记 → 配置者保存成功、发布后所有「客户档案录入」字段都报「接口不可用」。
     *
     * ⚠️ 但要做**空值瘦身**：字段全空的接口（刚点「添加接口」还没填）不落盘，
     *   否则一次误点就在 10240 预算里白占几十字节。
     *   注意：**不能**把「只填了 name 没填 endpoint」的条目丢掉 ——
     *   配置者正在编辑中，丢了会让他以为输入被吞（本项目反复踩过同类坑）。
     */
    ...(serializeCustomerApis(data.customerApis) ?? {}),
    // ★ 应用模式数据源标记：baseToken 必须随配置持久化（View 态据此用
    //   Workspace.getBitable 重新绑定到同一个多维表格）
    ...(data.baseToken ? { baseToken: data.baseToken } : {}),
    ...(data.baseId ? { baseId: data.baseId } : {}),
  };
}

/**
 * 序列化表单级接口注册表。
 *
 * 保留策略：**有一条可用（有 endpoint 或有 name）就整体保留该条**，
 * 只剔除"完全空白"的占位条目（三项都为空）。
 * 空数组 / 全空 → 返回 undefined（不写键，省字节，且读回侧缺省即空表）。
 */
function serializeCustomerApis(
  apis?: CustomerApiConfig[] | null
): { customerApis: unknown[] } | undefined {
  const list = (apis ?? []).filter(
    (a) =>
      !!a &&
      (String(a.endpoint ?? '').trim() !== '' ||
        String(a.name ?? '').trim() !== '' ||
        (a.headers ?? []).length > 0 ||
        (a.extraParams ?? []).length > 0)
  );
  if (list.length === 0) return undefined;
  return {
    customerApis: list.map((a) => {
      const out: Record<string, unknown> = { id: a.id };
      // 逐项只在有值时写（地址/名称是"用户决策"，空值不落盘）
      if (String(a.name ?? '').trim()) out.name = a.name;
      if (String(a.endpoint ?? '').trim()) out.endpoint = a.endpoint;
      // method 缺省 GET：不写省 12 B/条（读回侧 `=== 'POST' ? 'POST' : 'GET'`）
      if (a.method === 'POST') out.method = 'POST';
      // keywordParam 缺省 'keyword'：只在非缺省时写
      const kp = String(a.keywordParam ?? '').trim();
      if (kp && kp !== 'keyword') out.keywordParam = kp;
      const extras = (a.extraParams ?? []).filter((p) => String(p?.key ?? '').trim());
      if (extras.length) out.extraParams = extras.map((p) => ({ key: p.key, value: p.value }));
      const heads = (a.headers ?? []).filter((h) => String(h?.key ?? '').trim());
      if (heads.length) out.headers = heads.map((h) => ({ key: h.key, value: h.value }));
      if (String(a.resultPath ?? '').trim()) out.resultPath = a.resultPath;
      if (String(a.nameField ?? '').trim()) out.nameField = a.nameField;
      if (String(a.codeField ?? '').trim()) out.codeField = a.codeField;
      /**
       * ★ 接口用途（2026-12-08）。
       * 🔴 只在 `'dup'` 时落盘：`'search'` 是缺省，不写省字节（读回侧缺省即 `'search'`）。
       *   ⚠️ 这是「用户决策类字段」——它决定这张卡片出现在 05 区块的哪一块、
       *   以及运行时按搜索还是判重去解读响应。丢了会让判重接口被当成搜索接口，
       *   **结论静默全错**（不是报错），因此必须落盘。
       */
      if (a.purpose === 'dup') out.purpose = 'dup';
      /**
       * ⚠️ timeoutMs 是**数字**且缺省 8000：只在偏离缺省时写。
       *   与 DEFAULT_FALSE_FIELDS 的三态铁律同理 —— 读回侧必须能区分
       *   「用户显式设了 8000」与「没设」（当前消费侧两者等价，故可剥）。
       */
      if (Number.isFinite(Number(a.timeoutMs)) && Number(a.timeoutMs) !== 8000 && Number(a.timeoutMs)! > 0) {
        out.timeoutMs = Number(a.timeoutMs);
      }
      /**
       * ★ 判重契约（用户决策类配置，**必须落盘**）。
       * 只在 `enabled` 为真时写 —— 未启用时整个键不写，省字节（读回侧缺省即「未启用」）。
       * 🔴 `duplicateWhen` 是判重方向的**唯一依据**，一旦丢失会让判重结论反向，
       *   因此它属于「用户决策类字段补回依赖可能失败的推导 → 不得剥离」那一类。
       */
      const dc = a.dupCheck;
      if (dc?.enabled === true) {
        const d: Record<string, unknown> = { enabled: true };
        if (String(dc.resultPath ?? '').trim()) d.resultPath = dc.resultPath;
        // 未选（undefined）时不写，读回仍是未选 —— 绝不补一个方向
        if (dc.duplicateWhen === 'truthy' || dc.duplicateWhen === 'falsy') {
          d.duplicateWhen = dc.duplicateWhen;
        }
        if (String(dc.message ?? '').trim()) d.message = dc.message;
        out.dupCheck = d;
      }
      return out;
    }),
  };
}

/**
 * 反序列化接口注册表：补齐缺省、剔除无 id 的坏数据、**不猜任何值**。
 *
 * 🔴 无 id 的条目必须丢弃或补 id：字段侧靠 `apiId` 引用接口，
 *   没有 id 的接口无法被任何字段引用，留着只会让配置面板显示一张"点不中"的卡片。
 *   策略：**补一个确定性 id**（`__legacy_api_<index>`）而不是丢弃 ——
 *   用户辛苦填的地址不该因为早期版本没写 id 就消失。
 */
function hydrateCustomerApis(raw: any): CustomerApiConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CustomerApiConfig[] = [];
  const seen = new Set<string>();
  raw.forEach((a: any, i: number) => {
    if (!a || typeof a !== 'object') return;
    let id = typeof a.id === 'string' && a.id.trim() ? a.id.trim() : `__legacy_api_${i}`;
    while (seen.has(id)) id = `${id}_dup`;
    seen.add(id);
    const asPairs = (v: any): { key: string; value: string }[] =>
      Array.isArray(v)
        ? v
            .filter((p: any) => p && String(p.key ?? '').trim())
            .map((p: any) => ({ key: String(p.key), value: String(p.value ?? '') }))
        : [];
    out.push({
      id,
      name: typeof a.name === 'string' ? a.name : '',
      endpoint: typeof a.endpoint === 'string' ? a.endpoint : '',
      method: a.method === 'POST' ? 'POST' : 'GET',
      keywordParam: typeof a.keywordParam === 'string' && a.keywordParam.trim() ? a.keywordParam : 'keyword',
      extraParams: asPairs(a.extraParams),
      headers: asPairs(a.headers),
      resultPath: typeof a.resultPath === 'string' ? a.resultPath : '',
      nameField: typeof a.nameField === 'string' ? a.nameField : '',
      codeField: typeof a.codeField === 'string' ? a.codeField : '',
      timeoutMs: Number.isFinite(Number(a.timeoutMs)) && Number(a.timeoutMs) > 0 ? Number(a.timeoutMs) : 8000,
      /**
       * ★ 判重契约（2026-12-04）。
       * 🔴 `duplicateWhen` **不补缺省**：读回时若用户当初没选，就必须仍是「未选」，
       *   否则会被补成某个方向 → 判重结论整个反转（放行重复 / 拦住新客户），
       *   而界面上看起来「配置是好的」。这是本项目最不能容忍的一类静默错误。
       */
      dupCheck: (() => {
        const d = (a as any).dupCheck;
        if (!d || typeof d !== 'object') return undefined;
        const when = d.duplicateWhen === 'truthy' || d.duplicateWhen === 'falsy' ? d.duplicateWhen : undefined;
        return {
          enabled: d.enabled === true,
          resultPath: typeof d.resultPath === 'string' ? d.resultPath : '',
          duplicateWhen: when,
          message: typeof d.message === 'string' ? d.message : '',
        };
      })(),
      /**
       * ★ 用途（2026-12-08）。缺省 `'search'`（不落盘的键读回即搜索接口）。
       *
       * 🔴🔴 老配置兼容：2026-12-04~12-08 期间只有**判重接口**会带启用中的 `dupCheck`，
       *   那个时段还没有 `purpose` 键。这类接口读回时必须还原成 `'dup'`，
       *   否则会被当成搜索接口塞进「搜索接口」块，配置者看到一堆莫名其妙的卡片，
       *   且判重那块显示「无接口可用」→ 功能静默失效。
       *   用 `apiPurposeOf` 统一推断（唯一定义源），避免这里再写一份判断。
       */
      purpose: apiPurposeOf({
        purpose: (a as any).purpose,
        dupCheck: (a as any).dupCheck as { enabled?: boolean } | undefined,
      }),
    });
  });
  return out.length ? out : undefined;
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

/** 构成分析中的一类开销 */
export interface SizeBreakdownItem {
  /**
   * 稳定标识（供回归断言与 UI key 使用）。
   * `apiRegistry` = 表单级「客户档案录入接口」注册表（地址 + 请求头，2026-12-03 新增）。
   */
  key: 'forms' | 'fields' | 'subTables' | 'rules' | 'recordEdit' | 'texts' | 'optionRefs' | 'apiRegistry';
  label: string;
  /** 该类内容的字节开销（用「配了 vs 没配」的差值实测，不是按字符数猜的） */
  bytes: number;
  /** 计数（如「旋转字段 80 个」） */
  count: number;
  /** 计数单位（个 / 份 / 条 / 处） */
  unit: string;
  /** 是否属于「手填文案」类（可直接精简，无需改结构） */
  textLike?: boolean;
}

/** 构成分析结果 */
export interface SizeBreakdown {
  total: number;
  limit: number;
  percent: number;
  items: SizeBreakdownItem[];
}

/**
 * 分析「整份配置」的体积构成 —— 让用户在超限时知道**该动哪一处**。
 *
 * 🔴 为什么用**差值实测**而不是按字符数估算：
 *   体积是 JSON 序列化后的字节，同一段文字在不同位置（键名、值、数组项）的
 *   边际开销不同，按「字数 × 2 字节」猜会系统性低估。
 *   这里对每一类内容做「带上它 vs 去掉它」的两次序列化，用差的绝对值作为该类开销，
 *   与 `measureConfigSize` 走同一条 serializeConfig → estimateConfigBytes 链路。
 *
 * 说明：各类别之和不必等于 total —— 同一段字节可能被两类归因（例如字段的 label
 *   既属于「字段」也属于「文案」）。因此这里给的是**归因参考**，用于横向比较
 *   「哪一类最值得动」，而不是一份精确的字节账本。UI 文案需如实说明这一点。
 *
 * @param data 整份 PluginData（保存是全量覆盖，故必须按整份算）
 * @param opts.baseToken 与保存写入的标记对齐（无则不影响分析相对值）
 */
export function analyzeConfigSize(
  data: PluginData | null | undefined,
  opts?: { baseToken?: string }
): SizeBreakdown {
  const verdict = measureConfigSize(data, opts);
  const empty: SizeBreakdown = {
    total: verdict.bytes,
    limit: verdict.limit,
    percent: verdict.percent,
    items: [],
  };
  if (!data || !Array.isArray(data.forms) || data.forms.length === 0) return empty;

  /** 序列化并计字节（可选剔除某类内容），统一走生产链路 */
  const bytesOf = (mutator?: (d: PluginData) => PluginData): number => {
    let target = data;
    if (mutator) {
      try {
        target = mutator(JSON.parse(JSON.stringify(data)));
      } catch {
        return 0;
      }
    }
    try {
      const thin: any = serializeConfig(target);
      if (opts?.baseToken && thin && typeof thin === 'object') {
        thin.baseToken = opts.baseToken;
        thin.baseId = opts.baseToken;
      }
      return estimateConfigBytes(thin);
    } catch {
      return 0;
    }
  };

  const clone = (d: PluginData): PluginData => JSON.parse(JSON.stringify(d));
  const countFields = data.forms.reduce(
    (a, f) =>
      a +
      (f.mainTable?.fields?.length ?? 0) +
      (f.subTables ?? []).reduce((b, s) => b + (s.fields?.length ?? 0), 0),
    0
  );
  const countSubs = data.forms.reduce((a, f) => a + (f.subTables?.length ?? 0), 0);
  const countRules = data.forms.reduce((a, f) => a + (f.conditionalRules?.length ?? 0), 0);
  const countRecordEdit = data.forms.filter((f) => f.recordEdit?.enabled).length;
  /** 表单级接口注册表条数（多表单共用一份，按去重后的 id 计数） */
  const countApis = new Set(
    (data.customerApis ?? []).map((a) => String(a?.id ?? '')).filter(Boolean)
  ).size;

  /** 手填文案：字段 label/placeholder + 区块名称 + 表单说明 + 表单标题 */
  const stripTexts = (d: PluginData): PluginData => {
    for (const f of d.forms) {
      f.formDescription = undefined;
      if (f.mainTable) f.mainTable.sectionName = undefined;
      for (const fd of f.mainTable?.fields ?? []) {
        fd.label = undefined;
        fd.placeholder = undefined;
      }
      for (const s of f.subTables ?? []) {
        s.sectionName = undefined;
        for (const fd of s.fields ?? []) {
          fd.label = undefined;
          fd.placeholder = undefined;
        }
      }
      if (f.recordEdit) f.recordEdit.readonlyHint = undefined;
    }
    return d;
  };

  /**
   * 只读引用类配置（optionRef / formRef / personRef / customerLookup）：从别处动态取值的配置。
   * 🔴 新增此类配置时必须一并纳入，否则「构成分析」会低估这类开销，
   *   与 `measureConfigSize` 的结论产生偏差（本项目铁律：展示口径必须与判定链路同源）。
   *
   * ⚠️ `customerApis`（表单级接口注册表）**不在这里剥离** —— 它不是字段级配置，
   *   且体积可能较大（地址 + 请求头）。它的归因单列在下面 `apiRegistry` 一项，
   *   否则「引用类配置」的数字会莫名其妙地跳一大截，让用户无法判断该动哪一处。
   */
  const stripOptionRefs = (d: PluginData): PluginData => {
    for (const f of d.forms) {
      for (const fd of f.mainTable?.fields ?? []) {
        fd.optionRef = undefined;
        fd.formRef = undefined;
        fd.personRef = undefined;
        fd.customerLookup = undefined;
      }
      for (const s of f.subTables ?? []) {
        for (const fd of s.fields ?? []) {
          fd.optionRef = undefined;
          fd.formRef = undefined;
          fd.personRef = undefined;
          fd.customerLookup = undefined;
        }
      }
    }
    return d;
  };

  const total = verdict.bytes;

  /** 用「去掉该类 → 差值」算归因（去掉后变小多少） */
  const costOf = (mutator: (d: PluginData) => PluginData): number => {
    const without = bytesOf(mutator);
    if (!without) return 0;
    return Math.max(0, total - without);
  };

  /**
   * ⚠️ 注解必须落在**数组字面量本身**上。若写成
   *   `const items: T[] = [ {...} ].filter(...)`
   * 注解作用的是 filter 的结果，字面量先被推断成 `key: string`（联合后不兼容 T）。
   */
  const allItems: SizeBreakdownItem[] = [
    {
      key: 'fields',
      label: '字段配置',
      bytes: costOf((d) => {
        for (const f of d.forms) {
          if (f.mainTable) f.mainTable.fields = [];
          f.subTables = (f.subTables ?? []).map((s) => ({ ...s, fields: [] }));
        }
        return d;
      }),
      count: countFields,
      unit: '个',
    },
    {
      key: 'rules',
      label: '条件规则',
      bytes: costOf((d) => {
        for (const f of d.forms) f.conditionalRules = [];
        return d;
      }),
      count: countRules,
      unit: '条',
    },
    {
      key: 'texts',
      label: '手填文案',
      bytes: costOf(stripTexts),
      count: countFields,
      unit: '处',
      textLike: true,
    },
    {
      key: 'subTables',
      label: '子表',
      bytes: costOf(
        (d) => {
          for (const f of d.forms) f.subTables = [];
          return d;
        }
      ),
      count: countSubs,
      unit: '个',
    },
    {
      key: 'recordEdit',
      label: '「我的记录」配置',
      bytes: costOf(
        (d) => {
          for (const f of d.forms) f.recordEdit = undefined;
          return d;
        }
      ),
      count: countRecordEdit,
      unit: '份',
    },
    {
      key: 'optionRefs',
      label: '引用类配置',
      bytes: costOf(stripOptionRefs),
      count: 0,
      unit: '处',
    },
    {
      /**
       * ★ 表单级「客户档案录入接口」注册表（2026-12-03）。
       * 🔴 必须单列：接口地址 / 请求头是**长文本**，一份 3 接口的注册表可能上千字节，
       *   若不单列，用户看到「字段配置」占了大头却找不到真正的元凶。
       *   这里用「清空注册表」的差值实测，与 measureConfigSize 同源。
       */
      key: 'apiRegistry',
      label: '客户档案录入接口',
      bytes: costOf((d) => {
        d.customerApis = [];
        return d;
      }),
      count: countApis,
      unit: '个',
    },
  ];

  const rawItems = allItems.filter((it) => it.bytes > 0 || it.count > 0);

  // 按开销降序：让「最值得动的一类」排最前
  rawItems.sort((a, b) => b.bytes - a.bytes);

  return { total, limit: verdict.limit, percent: verdict.percent, items: rawItems };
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
    /**
     * 🔴 表名映射的**兜底补齐**（2026-11-10）。
     *
     * `safeGetTableNameMap()` 在 `getTableMetaList()` 抛错时返回空 Map（静默容错）。
     * 空映射会让所有 `tableName` 变成 `''`，而渲染式是
     * `sectionName || tableName || '子表N'` —— 只要 sectionName 也缺失，
     * 界面就退化成「子表1」「子表2」（用户实测就是这个现象）。
     *
     * 两道防线：
     *   ① 序列化侧已改为「区块名有值就一律落盘」，正常情况下 sectionName 不会缺；
     *   ② 这里再兜一层 —— 映射里查不到的表，用 `table.getName()` 逐个补。
     *      两条通道都不通时 `tableName` 才会是空串，此时宁可显示空也不编造表名。
     *
     * 只对**配置里实际引用到的表**发起请求（主表 + 各子表），不遍历整个 base，
     * 避免为了几个名字多打一轮全量请求。
     */
    const missingIds = new Set<string>();
    for (const f of thin.forms) {
      const ids = [f.mainTable?.tableId, ...(f.subTables ?? []).map((s) => s.tableId)];
      for (const id of ids) {
        if (id && !tableNames.get(id)) missingIds.add(id);
      }
    }
    if (missingIds.size > 0) {
      const resolved = await Promise.all(
        [...missingIds].map(async (id) => {
          try {
            const table = await getTableStrict(id);
            const name = await (table as any)?.getName?.();
            return typeof name === 'string' && name ? ([id, name] as const) : null;
          } catch {
            return null;
          }
        })
      );
      let filled = 0;
      for (const pair of resolved) {
        if (!pair) continue;
        tableNames.set(pair[0], pair[1]);
        filled += 1;
      }
      console.log(
        `[configSize] 表名映射缺失 ${missingIds.size} 张，getName 兜底补回 ${filled} 张`
      );
    }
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
    const hydratedApis = hydrateCustomerApis((thin as any).customerApis);
    const out: any = {
      forms: hydrated,
      defaultFormId: thin.defaultFormId,
      /**
       * ★ 客户档案录入接口注册表：原样带回（全部是用户决策，无需从 base 补全）。
       *   显式赋值而非依赖 `...thin` —— 保证「读回来的形态」与「写进去的形态」一致，
       *   避免将来有人在序列化里改字段名后两边悄悄不一致（同 recordEdit 的处置）。
       */
      ...(hydratedApis ? { customerApis: hydratedApis } : {}),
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
