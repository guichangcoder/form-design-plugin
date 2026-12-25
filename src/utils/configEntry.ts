/**
 * 配置面板「高级配置入口是否出现」的纯函数判定。
 *
 * 为什么单独成模块（而不是写在组件里）：这是**一个 UI 类判定**，其正确性只能用
 * 「真实调用」来证明（源码正则断言证明不了运行时产出）。抽成纯函数后回归测试可直接
 * 喂 FieldConfig 验证，无需渲染整棵树。
 *
 * ★ 本项目真实缺陷（2026-10-27 修复）：
 *   `fieldType` 是运行时可重取的元数据，持久化层会剥离它（configSize.STRIP_FIELDS），
 *   刷新后依赖 `hydrateConfig` 从 base 元信息补回。一旦补不回来（base 未绑定 /
 *   字段读不到 / 接口异常），`fieldType` 即为 undefined。
 *
 *   旧行为：入口守门写成 `isSelectField(f.fieldType)` → false → 「引用选项」按钮乃至
 *   整个高级配置区**整块消失** → 用户以为自己配过的条件丢了（与渲染侧静默降级
 *   共同构成「保存后生效、刷新后失效」）。
 *
 *   正确行为：**只要对应配置仍在（optionRef / formRef 完整），入口就必须保留** ——
 *   因为配置端只允许选择类字段启用它们，「配置仍在」本身即足以断定它是选择类字段，
 *   不必依赖可能缺失的类型元信息。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { FieldConfig, UNIQUE_CHECKABLE_TYPES, type CustomerLookupConfig } from '../types';
import { hasOptionRef } from './optionRef';
import { hasFormRef } from './formFieldRef';
import { hasCustomerLookup } from './customerLookup';
import { canConfigDefaultOption } from './defaultOption';

/** 字段类型是否为选择类（单选 / 多选） */
export function isSelectFieldType(t: FieldType | undefined): boolean {
  return t === FieldType.SingleSelect || t === FieldType.MultiSelect;
}

/**
 * 字段类型是否为文本类 —— 「客户档案录入」只对文本字段开放。
 *
 * ⚠️ 与 `isSelectFieldType` 一样，这里必须**同时**接受 undefined 的兜底路径：
 *   见 `canConfigCustomerLookup`。
 */
export function isTextFieldType(t: FieldType | undefined): boolean {
  return t === FieldType.Text;
}

/**
 * 可配置「唯一性校验」的字段类型（可转文本比较的单值字段）。
 *
 * ⚠️ 注意 `UNIQUE_CHECKABLE_TYPES` **包含 Text** —— 因此「普通文本字段」
 *   在线上**必然**渲染高级配置区（唯一性校验开关就在里面）。
 *   回归测试若手写 `uniqueCheckable: false` 配 `fieldType: Text`，
 *   构造的是**线上不可达状态** → 断言再对也没有意义。
 *   正解是统一走 `advancedEntryOptionsFor(f.fieldType)` 推导。
 */
export function canUniqueCheckType(t: FieldType | undefined): boolean {
  return UNIQUE_CHECKABLE_TYPES.includes(t as FieldType);
}

/** 可配置「日期联动预填」的字段类型（仅日期字段） */
export function isDateFieldType(t: FieldType | undefined): boolean {
  return t === FieldType.DateTime;
}

/** 可配置「默认值＝当前用户」/「人员名册引用」的字段类型（仅人员字段） */
export function isUserFieldType(t: FieldType | undefined): boolean {
  return t === FieldType.User;
}

/** `hasAnyAdvancedEntry` 的三个「按类型推导」子判据 */
export interface AdvancedEntryOptions {
  uniqueCheckable: boolean;
  dateField: boolean;
  userField: boolean;
}

/**
 * ★ 从字段类型**真实推导**高级配置区的三个子判据。
 *
 * 🔴 存在的唯一理由：**同源**。渲染侧（FieldConfigList）与回归测试
 *   若各自手写 `{ uniqueCheckable: canUniqueCheck(t), ... }`，就会漂移 ——
 *   测试可能构造出线上不可达的组合（如 Text + uniqueCheckable:false），
 *   于是出现「测试全绿但线上仍有缺陷」或「线上正确但测试报红」两头不讨好。
 *   抽成纯函数后，测试只需 `hasAnyAdvancedEntry(f, advancedEntryOptionsFor(f.fieldType))`
 *   即与线上渲染条件**逐字同源**。
 */
export function advancedEntryOptionsFor(t: FieldType | undefined): AdvancedEntryOptions {
  return {
    uniqueCheckable: canUniqueCheckType(t),
    dateField: isDateFieldType(t),
    userField: isUserFieldType(t),
  };
}

/**
 * 该字段是否应出现「客户档案录入」配置入口。
 *
 * 🔴 与 `canConfigOptionRef` 完全同构的兜底哲学：
 *   `fieldType` 是运行时可重取的元数据，持久化层会剥离它、hydrate 补不回时即为 undefined。
 *   若入口守门只看 `fieldType === Text`，那么「已配过 customerLookup 的字段」
 *   在元信息缺失时入口会整块消失 → 用户以为自己配过的功能丢了
 *   （与「保存后生效、刷新后失效」是同一类体验灾难）。
 *   因此判据是「类型是文本 **或** 已配过开启的 customerLookup」。
 *
 * ⚠️ 注意这里的 `hasCustomerLookup` 与 `hasOptionRef` 的取值口径不同：
 *   `hasOptionRef` 要求 tableId + fieldId 都齐（配置完整才算数）；
 *   而 customerLookup 只需 `enabled === true`（apiId 可留空、回落第一个接口），
 *   所以「开启」即等价于「配过」，不存在"配了一半"的中间态。
 */
export function canConfigCustomerLookup(f: FieldConfig): boolean {
  return isTextFieldType(f?.fieldType) || hasCustomerLookup(f);
}

/**
 * 该字段是否应出现「引用选项」配置入口。
 * 类型是选择类，**或**已配过完整的 optionRef（类型元信息缺失时的兜底）。
 */
export function canConfigOptionRef(f: FieldConfig): boolean {
  return isSelectFieldType(f?.fieldType) || hasOptionRef(f);
}

/**
 * 该字段是否应出现「表单取值」配置入口。
 * 类型是选择类，**或**已配过完整的 formRef（类型元信息缺失时的兜底）。
 */
export function canConfigFormRef(f: FieldConfig): boolean {
  return isSelectFieldType(f?.fieldType) || hasFormRef(f);
}

/**
 * 该字段是否应出现「默认选项」配置入口（仅单选）。
 *
 * ★ 判定**单点**在 `utils/defaultOption.canConfigDefaultOption`，此处只做转发 ——
 *   为什么转发而不在此重写一遍：`hasAnyAdvancedEntry`（整块守门）与
 *   `FieldConfigList`（按钮）必须与运行时（初始化预填）用**同一条**判定，
 *   任何一处各写一套都会出现「按钮看得见、运行时却不当它是单选」的错配。
 */
export function canConfigDefaultOptionEntry(f: FieldConfig): boolean {
  return canConfigDefaultOption(f);
}

/**
 * 高级配置区（整块）是否应渲染。任一子项可用就渲染 ——
 * 漏掉这里的判断会让「已配过配置的字段」整块消失。
 *
 * 🔴 新增任何高级入口（如 customerLookup）都必须加进这里，
 *   否则即使 `canConfigXxx` 为真，整块父容器仍不渲染 → 入口照样看不见。
 */
export function hasAnyAdvancedEntry(
  f: FieldConfig,
  opts: { uniqueCheckable: boolean; dateField: boolean; userField: boolean }
): boolean {
  return (
    opts.uniqueCheckable ||
    opts.dateField ||
    canConfigOptionRef(f) ||
    canConfigFormRef(f) ||
    canConfigCustomerLookup(f) ||
    canConfigDefaultOptionEntry(f) ||
    opts.userField
  );
}

/**
 * ★★ 字段级「查重口径」三态 —— **唯一定义源**（2026-12-08 新增）。
 *
 * 用户原话（明确要求二选一）：
 *   「开启『客户档案录入』功能后，……其次可以选择配置是否开启唯一性校验，
 *     还是客户档案库查重功能。」
 *   ⇒ 「唯一性校验」（查本表，小数据量）与「客户档案库判重」（查外部库，大数据量）
 *     是**二选一**，不是叠加。
 *
 * 🔴 为什么必须抽成一处纯函数（不写在各组件里）：
 *   本判定被 **4 处**用到，且它们的分工是一个「读 / 写 / 跑」闭环：
 *     ① 字段弹窗 ③ 区块的单选（读取现状）；
 *     ② 字段弹窗选中某一档时**回写时**要把另一档清掉（互斥的写入侧）；
 *     ③ 字段列表里那个「唯一性校验」开关的勾选态与禁用态（读取现状）；
 *     ④ 运行时判定「这个字段到底走不走表内查重」（`uniqueCheck.isUniqueChecked`）。
 *   四处各写一套 ⇒ 最恶劣的后果是「界面显示唯一性校验，运行时却在查档案库」
 *   （或反之）—— 用户完全看不出来，只会觉得「查重时灵时不灵」。
 *
 * 取值：
 *   - `'library'`：开启了「客户档案库判重」→ 走外部库；
 *   - `'table'`  ：开启了「唯一性校验」→ 走本表；
 *   - `'none'`   ：两者都没开。
 *
 * ⚠️ 两者**同时为真**时判为 `'library'`（外部判重更权威、更贴合「大数据量」诉求）：
 *   这是**存量配置的兼容路径** —— 2026-12-07~12-08 期间两者被设计成「可叠加」，
 *   老配置里可能两个键都是 `true`。升级后界面只允许二选一，但读回的老数据不能
 *   两个都不认（那会让用户的查重**静默消失**）。取 `'library'` 是因为它「查的人更多」
 *   （外部档案库 ⊇ 本表），不会漏掉本表内的重复（本表通常也在档案库的收录范围内）。
 */
export type DupMode = 'table' | 'library' | 'none';

export function dupModeOf(
  field:
    | { unique?: { enabled?: boolean } | null; customerLookup?: CustomerLookupConfig | null }
    | null
    | undefined
): DupMode {
  if (field?.customerLookup?.checkDupInLibrary === true) return 'library';
  if (field?.unique?.enabled === true) return 'table';
  return 'none';
}

/**
 * 把一个「查重口径选择」**互斥地**应用到字段配置补丁上（写入侧唯一定义源）。
 *
 * 🔴 为什么互斥必须落在**同一个函数**里、而不是让两处 UI 各删各的：
 *   字段弹窗（选 `library`）与字段列表（选 `table`）是两个界面。
 *   若各自只写自己要的那一档、不清另一档，就会出现「档案库判重开着的同时
 *   唯一性校验也开着」—— 而 `dupModeOf` 只会认一个，另一个变成**幽灵配置**：
 *   界面勾着、实际不生效，用户怎么查都查不出为什么。
 *
 * 返回可直接 `{ ...f, ...patch }` 合并的补丁对象：
 *   - 选 `'table'`  → `{ unique: { ...(f.unique ?? { enabled:false }), enabled:true },
 *                       customerLookup: { ...(f.customerLookup ?? {enabled:false}), checkDupInLibrary:false } }`
 *   - 选 `'library'`→ 反向；
 *   - 选 `'none'`   → 两者都关。
 *
 * ⚠️ 我们把**关闭**写成显式 `enabled:false` / `checkDupInLibrary:false`（而不是删键），
 *   与「缺省值偏离才落盘」的持久化口径一致：`false` 是缺省，序列化时会被剥离、不占字节；
 *   但**界面态**需要它存在才能正确显示「另一档已关」。
 */
export function applyDupMode(
  field: FieldConfig,
  mode: DupMode
): Partial<FieldConfig> {
  const uniqueOn = mode === 'table';
  const libOn = mode === 'library';
  const patch: Partial<FieldConfig> = {
    unique: { ...(field.unique ?? { enabled: false }), enabled: uniqueOn },
  };
  /**
   * ⚠️ `customerLookup` 只在「本来就有」或「要设成 library」时才写回：
   *   若用户只是打开了「唯一性校验」，不该凭空给字段塞一个空的 customerLookup
   *   （无谓占用体积，且会让「客户档案录入」入口的兜底判定 `hasCustomerLookup` 多一个对象）。
   */
  if (field.customerLookup || libOn) {
    patch.customerLookup = {
      ...(field.customerLookup ?? { enabled: false }),
      checkDupInLibrary: libOn,
    };
  }
  return patch;
}