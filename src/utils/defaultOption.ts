/**
 * 单选字段「默认选项」的纯逻辑（不依赖 React / SDK，回归测试可在 Node 中直接跑）。
 *
 * ★ 需求（用户原话）：
 *   「插件表单中增加新功能：单选字段录入时，后台可选择配置 默认选项」
 *   —— 配置端（后台）为单选字段挑一个默认选项；打开表单时该字段预先带上它。
 *
 * ★★ 为什么不新增配置键，而是复用既有的 `FieldConfig.defaultValue`：
 *   `defaultValue` 的**整条管道早就通了**：
 *     类型（types/index.ts）→ 持久化白名单（configSize.KEEP_FIELDS）
 *     → 瘦身还原（configSize.untrimField）→ 初始化注入
 *       （FormRenderer.initialValues / subTableLayout.defaultRowValues）
 *   唯独**没有任何界面能写它**（「预留了管道、没接水龙头」）。
 *   再开一个 `defaultOption` 键的代价：
 *     ① 多占配置字节（customConfig ≤ 10240 B，见 A7）；
 *     ② 同一个语义出现两个键 → 用户改了其中一个、另一个变幽灵配置；
 *     ③ 初始化注入要写两遍 → 必然只改一处。
 *   因此本模块的职责不是「新建存储」，而是给既有 `defaultValue` 补上三件事：
 *   配置端能写、写入前能校验、运行前按选项来源校验。
 *
 * 🔴 值域铁律（C1）：选项字段的表单态值**一律是「选项名」，不是选项 id**。
 *   本模块对单选字段读写的 `defaultValue` 只认字符串形态的选项名；
 *   非字符串（历史遗留的数组 / 对象）一律当作「没配」，
 *   绝不做类型强转 —— 否则会把 `[{id:'optXXX'}]` 当成选项名填进单选框。
 *
 * 🔴🔴 作用范围必须收窄到「单选」：`defaultValue` 是个**通用**字段，
 *   文本 / 数字 / 多选字段也在用它（回归 F25 已锁定「appendRow 用默认值填新行」）。
 *   若把「默认值必须在选项域内」的校验无差别套上去，
 *   文本字段的 `defaultValue='v1'` 会因为 `field.options` 为空而被判失效 →
 *   **存量功能当场全灭**。所以校验只对「确属单选」的字段生效，
 *   其余类型一律原样返回（`resolveDefaultValue` 里那条 early return 就是为此）。
 *
 * ★★ 失效处理（用户选定「忽略、不预填」）：
 *   配置的默认选项后来失效（表里选项被改名/删除，或源表已不再含该值）时，
 *   打开表单**不预填**，绝不填一个不在当前选项域里的值。
 *   为什么必须这样：填进去的值既选不中也存不下（写回时 `toSelectCellValue`
 *   在选项域里找不到 → 把选项名当 id 提交 → 服务端要么新建同名选项、
 *   要么直接拒绝整条记录），用户看到的却是「明明填好了却提交失败」。
 *
 *   而「能不能现在就判定失效」**取决于选项来源**（三种来源的时机完全不同）：
 *     · `static`（表里手工建的固定选项）→ `field.options` 就在手上 → **同步可判**；
 *     · `formRef`（本表单其它区块已填的值）→ 值在内存里 → **同步可判**；
 *     · `optionRef`（从其它数据表动态引用）→ 选项要读服务端、而且是**展开下拉才读**
 *       （RefOptionSelect 的 `opened` 门控），**同步判不了**。
 *
 *   🔴 对 optionRef 绝不为「校验默认值」而提前发请求：
 *      ① 打开表单就为每个 optionRef 字段拉一次枚举 → 首屏变慢、请求翻倍；
 *      ② 预览模式铁律是**零请求**（D2），一预加载就直接违约；
 *      ③ 枚举本身可能失败/不完整，把「读不到」当成「失效」会误删合法默认值。
 *      所以 optionRef 的默认值**先乐观预填**，等该字段真正枚举完成后
 *      再用 `shouldRetractDefault` 复核、不在域内则撤回（见 FormRenderer 的 effect）。
 *      这既满足「忽略失效值」，又不额外发一次请求。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { FieldConfig } from '../types';
import { resolveOptionMode, hasFormRef, collectFormRefOptions } from './formFieldRef';
import type { FormScope } from './formFieldRef';

/**
 * 读取字段配置的「默认选项」（选项名）。
 *
 * @returns 有候选时返回选项名；未配置 / 非字符串 / 空串 → undefined
 */
export function defaultOptionOf(field: FieldConfig | null | undefined): string | undefined {
  const v = field?.defaultValue;
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t : undefined;
}

/**
 * 该字段**在语义上**是否属于「单选」——含 `fieldType` 缺失时的兜底推断。
 *
 * ★ 兜底哲学与 `canConfigOptionRef` / `canConfigFormRef` 完全同构（见 configEntry.ts）：
 *   `fieldType` 是运行时可重取的元数据，持久化层会剥离它、hydrate 补不回时即为 undefined。
 *   此时靠「**选择类专属**配置是否仍在」反推 —— 配置端只允许选择类字段启用它们，
 *   「配置仍在」本身即足以断定它是选择类字段。
 *
 * 🔴🔴 **绝对不能拿 `defaultValue` 当兜底依据**（2026-12-25 审计真实缺陷）：
 *   `defaultValue` 是**所有类型共用**的字段 —— 文本、数字、日期都能有。
 *   拿它反推「这是单选」会让**类型被剥离的文本字段**冒出「默认选项」按钮
 *   （实测：`{fieldId:'t', defaultValue:'张三'}` 在 `fieldType` 缺失时被误判为单选）。
 *   能反推字段类型的只有**选择类专属**的信号：`options` / `optionRef` / `formRef`。
 *
 * ⚠️ 明确是多选时返回 false：多选的默认值是数组，语义完全不同（见 `resolveDefaultValue`）。
 */
function isSingleSelectLike(field: FieldConfig | null | undefined): boolean {
  if (!field) return false;
  if (field.fieldType === FieldType.SingleSelect) return true;
  if (field.fieldType !== undefined) return false; // 明确是别的类型（含多选）
  /**
   * 类型未知：只在「有选择类专属信号」时反推为单选。
   * 注意 `options.length > 0` 对**多选**同样成立（多选也有 options），
   * 故再补一道值形态排除：数组形态的 defaultValue 是**多选**特征，不能当单选。
   */
  const hasSelectSignal =
    !!field.optionRef?.tableId || !!field.formRef?.sourceTableId || (field.options?.length ?? 0) > 0;
  if (!hasSelectSignal) return false;
  if (Array.isArray(field.defaultValue)) return false; // 数组默认值 ⇒ 多选
  return true;
}

/**
 * 该字段是否应出现「默认选项」配置入口。
 *
 * ★ 为什么**只单选**、不放开多选（用户明确选定「仅单选字段」）：
 *   多选的默认值是数组，而本模块只认单个选项名（C1 单值形态）。
 *   若放开多选，`defaultOptionOf` 会把数组判成「没配」→ 入口显示「未设置」
 *   而 `initialValues` 却照样注入数组 → 界面与实际不一致。
 *   要做多选默认值，必须先定义「多个默认选项」的值形态与去重规则，属另一个需求。
 */
export function canConfigDefaultOption(f: FieldConfig | null | undefined): boolean {
  return isSingleSelectLike(f);
}

/**
 * 默认选项是否**必然**落在当前选项域内（只能判同步可知的两种来源）。
 *
 * ★ 三种来源逐个处理：
 *   - `static`  → 必须命中 `field.options` 里的某个 name；
 *   - `formRef` → 必须命中 `collectFormRefOptions(ref, scope)`（内存里的已填值）；
 *   - `optionRef`（同步判不了的来源）→ 返回 `true`（**放行**，交由运行时候复核）。
 *
 * 🔴 为什么 optionRef 返回 true 而不是 false：
 *   返回 false 等于「一律不预填」——把用户配好的默认值静默废掉，
 *   且他永远看不到原因（配置面板里明明写着「默认 XX」）。
 *   返回 true 则是**乐观放行 + 事后撤回**：真正失效的值会在枚举完成后被撤掉，
 *   而这中间用户看到的最坏情况是「默认值闪了一下」，远好于「配置了却从不生效」。
 *
 * 🔴 为什么 formRef 在 `scope` 缺失时返回 **false**（与 optionRef 相反）：
 *   两者「未知」的成因不同。
 *   · optionRef 的域是**服务端权威数据**，此刻只是还没读 → 之后一定能读到 → 可乐观；
 *   · formRef 的域**就是本表单里已有的值**，`scope` 缺失说明主表值还在初始化、
 *     或该表单根本没构建作用域 → 此刻域**真的为空**（不是「还没加载」）。
 *     往一个空域里预填值，用户看到的是「一个不在候选里、也交不上去的值」，
 *     与用户选定的「忽略、不预填」直接冲突。
 *   ⇒ 所以 formRef 的默认值只在「作用域已就绪且值确实在域内」时才预填
 *     （典型可用的场景：子表新增一行时，主表来源字段已填好）。
 *
 * ⚠️ `static` 且 `field.options` 为空数组时返回 false：
 *   选项域为空 ⇒ 任何值都不在域内。这种情况线上确实会出现
 *   （hydrate 补不回 options / 表里选项被全部删光），此时预填值一定存不下。
 *   —— 注意与「options 因瘦身被剥离」区分：后者由 hydrate 负责补回，
 *   走到这里时已是补回后的形态。
 *
 * @param field 字段配置
 * @param scope 表单值作用域（仅 formRef 来源需要；其它来源可传 null）
 */
export function isDefaultOptionInDomain(
  field: FieldConfig | null | undefined,
  scope?: FormScope | null
): boolean {
  if (!field) return false;
  const def = defaultOptionOf(field);
  if (def === undefined) return true; // 没配默认值 → 不存在「失效」问题

  const mode = resolveOptionMode(field);
  if (mode === 'formRef') {
    if (!scope) return false; // 作用域未就绪 ⇒ 域为空，见上方说明
    const values = collectFormRefOptions(field.formRef!, scope);
    return values.includes(def);
  }
  if (mode === 'optionRef') return true; // 同步判不了 → 乐观放行，运行时候复核

  // static：必须命中字段自身的选项名
  const names = (field.options ?? []).map((o) => o.name);
  return names.includes(def);
}

/**
 * 计算「打开表单 / 新增子表行时该字段应当注入的默认值」——
 * **主表与子表共用的唯一定义源**。
 *
 * 🔴 为什么必须单点：`FormRenderer.initialValues` 与 `subTableLayout.defaultRowValues`
 *   原本各自直接读 `field.defaultValue`。若只在其中一处加校验，
 *   就会出现「主表拦住失效值、子表照样填」的不一致 —— 而子表恰恰是最容易
 *   出问题的地方（一次追加 N 行，每行都带一个存不下的值）。
 *
 * @returns 应注入的值；`undefined` = 不注入（未配置 / 已失效 / 单选但默认值非字符串）
 */
export function resolveDefaultValue(
  field: FieldConfig | null | undefined,
  scope?: FormScope | null
): unknown {
  const raw = field?.defaultValue;
  if (raw === undefined) return undefined;

  /**
   * ★★ 非单选字段：**原样返回**（不做任何选项域校验）。
   *   文本 / 数字 / 日期 / 多选的 defaultValue 是既有功能（F25 / F31 已锁定），
   *   它们没有「选项域」这个概念，套用本模块的校验只会把它们全部判失效。
   */
  if (!isSingleSelectLike(field)) return raw;

  const def = defaultOptionOf(field);
  if (def === undefined) return undefined; // 单选但默认值不是合法选项名 → 不预填
  return isDefaultOptionInDomain(field, scope) ? def : undefined;
}

/**
 * 一张表单里是否有任何（单选）字段配置了可用默认值。
 *
 * ★ 零破坏守门：与 `formHasAnyUserDefault` 同一用途 —— 为 false 时渲染侧
 *   **完全不跑**「optionRef 默认值复核」effect、不建任何定时器/请求。
 */
export function formHasAnyDefaultOption(
  mainFields: FieldConfig[],
  subTables: Array<{ fields: FieldConfig[] }>
): boolean {
  const any = (fields: FieldConfig[]) => (fields ?? []).some((f) => defaultOptionOf(f) !== undefined);
  if (any(mainFields)) return true;
  return (subTables ?? []).some((s) => any(s?.fields ?? []));
}

/**
 * 该字段的默认值是否属于「需要运行时复核」的来源（即 optionRef）。
 *
 * ★ 单独暴露，供渲染侧决定「要不要把这个字段挂进待复核清单」。
 *   同步可判的来源在 `resolveDefaultValue` 阶段已经处理完，不必再挂。
 */
export function needsRuntimeDefaultCheck(field: FieldConfig | null | undefined): boolean {
  if (!field) return false;
  if (defaultOptionOf(field) === undefined) return false;
  return resolveOptionMode(field) === 'optionRef';
}

/**
 * optionRef 枚举完成后复核默认值：返回 `true` = **应当撤回**这个预填值。
 *
 * 撤回条件（缺一不可，宁可不撤也别误撤）：
 *   ① 字段确实配了默认值；
 *   ② 它确实走 optionRef 来源（同步可判的来源由 `resolveDefaultValue` 负责）；
 *   ③ 枚举**成功且完整** —— `complete === true` 且无 error；
 *      枚举不全时值可能就在没扫到的那部分里，撤回等于误删合法默认值；
 *   ④ 该值不在枚举结果 `values` 里。
 *
 * ⚠️ `complete && values.length === 0` 表示「源表确实一个值都没有」，
 *   此时默认值必然不在域内 → 应当撤回。
 *   而「不完整 + 空集」已被条件 ③ 挡掉，不会走到这里。
 *
 * @param values   枚举出的选项文本
 * @param complete 枚举是否完整穷举
 * @param hasError 枚举是否报错
 */
export function shouldRetractDefault(
  field: FieldConfig | null | undefined,
  values: string[] | null | undefined,
  complete: boolean,
  hasError: boolean
): boolean {
  if (!field) return false;
  const def = defaultOptionOf(field);
  if (def === undefined) return false;
  if (resolveOptionMode(field) !== 'optionRef') return false;
  /**
   * 🔴 条件 ③：只认「完整且无错」的枚举。
   *   不完整 / 报错时保守放行 —— 把「没读到」当「不存在」是这类功能最典型的误伤。
   */
  if (hasError || !complete) return false;
  return !(values ?? []).includes(def);
}

/** 配置面板按钮上显示的当前默认选项文案 */
export function describeDefaultOption(field: FieldConfig | null | undefined): string {
  const def = defaultOptionOf(field);
  return def === undefined ? '未设置' : def;
}

/**
 * 配置面板里「该来源的默认值会怎么被校验」的说明文案（纯文案，无逻辑）。
 *
 * ★ 为什么要按来源分开说：三种来源的失效判定时机完全不同，
 *   用一句通用文案必然有一半是错的（对 optionRef 说「打开时若已被删除则不预填」
 *   是假话 —— 那时还没读到源表）。
 */
export function defaultOptionSourceHint(field: FieldConfig | null | undefined): string {
  if (!field) return '';
  const mode = resolveOptionMode(field);
  if (mode === 'formRef') {
    return hasFormRef(field)
      ? '选项来自本表单其它区块已填的值：打开表单时该值通常尚未产生，因此本次不预填；等来源字段填好后需手动选一次'
      : '';
  }
  if (mode === 'optionRef') {
    return '选项来自源数据表：默认选项先按配置预填，待该字段的选项加载完成后再核对一次；若源表已不再含该值，会自动撤回（不会为此额外发请求）';
  }
  return '选项为表内固定选项：打开表单时若该选项已被改名或删除，本次不预填';
}
