import { FieldType } from '@lark-base-open/js-sdk';

/** 系统自动生成、不可由用户录入的字段类型 */
export const READONLY_FIELD_TYPES: FieldType[] = [
  FieldType.Formula,
  FieldType.Lookup,
  FieldType.CreatedTime,
  FieldType.ModifiedTime,
  FieldType.CreatedUser,
  FieldType.ModifiedUser,
  FieldType.AutoNumber,
  FieldType.Barcode,
];

/**
 * 暂不支持录入的字段类型（飞书官方诊断 P2-12 的群聊/地理位置部分）。
 * - 人员字段（User）已支持：以人员选择器录入，写入结构为 IOpenUser[]（open_id）。
 * - 群聊/地理位置的写入结构非简单文本（chat_id / 经纬度结构），按文本录入会写脏数据，
 *   配置阶段直接从可录入列表排除。
 */
export const UNSUPPORTED_FIELD_TYPES: FieldType[] = [
  FieldType.GroupChat,
  FieldType.Location,
];

/** 选项引用条件：源表字段 等于 固定值 / 当前记录内某字段值（联动） */
export interface OptionRefCondition {
  /** 源表过滤字段 ID */
  sourceFieldId: string;
  /**
   * ★ 源表该条件字段的字段类型（配置时由元信息记录）。
   * 服务端 filter 对「单选」的等于条件要求同时给出 fieldType 才能正确解析，
   * 多选则要用 contains 语义；缺失该类型时只能退化为纯文本等于条件。
   * 旧配置无此字段 → 兼容为「按文本处理」。
   */
  sourceFieldType?: FieldType;
  /** 值来源：static=固定值；field=当前记录（主表字段/子表同行字段）的值 */
  valueSource: 'static' | 'field';
  /** valueSource=static 时的固定值（按单元格文本比较） */
  staticValue?: string;
  /** valueSource=field 时引用的当前表单字段 ID（同区块：主表→主表字段，子表→同行字段） */
  formFieldId?: string;
}

/**
 * 选项引用配置（单选/多选字段）：从本 base 内其他数据表的字段内容动态生成选项。
 * 参考多维表格原生「引用选项」：选项 = 源表取值字段的记录值（去重），
 * conditions 全部满足的记录才纳入；条件引用表单字段时即实现「省-市」级联。
 */
export interface OptionReference {
  /** 源表 ID（可与当前表相同） */
  tableId: string;
  /** 源表取值字段 ID（其记录值去重后作为选项文本） */
  fieldId: string;
  /**
   * ★ 源表「取值字段」的字段类型（配置时由元信息记录）。
   * 用途：取值字段是**多选**时，单元格形如 `[{text:'A'},{text:'B'}]` 代表**两个独立选项**，
   * 需拆成两条选项（可被引用到单选控件）；缺失类型则只能当作整串一个选项。
   * 旧配置无此字段 → 兼容为「按单值处理」。
   */
  fieldType?: FieldType;
  /** 过滤条件（全部满足才纳入；空数组 = 不过滤，引用全部记录） */
  conditions: OptionRefCondition[];
}

/**
 * 唯一性校验配置（提交时与数据表内已有数据比对）。
 * 仅对「可转为文本比较的单值录入字段」开放（见 UNIQUE_CHECKABLE_TYPES）。
 */
export interface UniqueConfig {
  /** 是否开启查重 */
  enabled: boolean;
  /** 重复时的提示文案（可选，缺省用默认文案） */
  message?: string;
}

/**
 * 日期联动预填配置：挂在「目标日期字段」上。
 * 例：合同到期日配置 { sourceFieldId: 合同起始日, direction: plus, amount: 1, unit: year }
 *     → 选了起始日后自动预填 +1 年，用户仍可手动改（改后不再被覆盖）。
 */
export interface DateAutoFillConfig {
  /** 来源日期字段 ID（同一区块内的日期字段：主表→主表字段，子表→同行字段） */
  sourceFieldId: string;
  /** 方向：plus=之后，minus=之前 */
  direction: 'plus' | 'minus';
  /** 偏移量（非负整数） */
  amount: number;
  /** 偏移单位 */
  unit: 'day' | 'month' | 'year';
}

/**
 * ★ 外部接口配置（CustomerApiConfig）—— 2026-12-03 新增的**可选**能力。
 *
 * 需求背景：文本字段用于「客户档案录入」时，用户手打公司名会写进各种简写、
 * 错字、别名（「阿里」「阿里巴巴集团」「阿里巴巴（中国）」）→ 同一客户在表里
 * 散成多条，后续按客户聚合、对账、查重全部失真。
 *
 * 解法：录入时先按关键字**模糊查询权威企业库**（如天眼查），把**规范全称**作为
 * 候选让用户选定，从源头上把「客户名称」收敛到唯一口径。
 *
 * 🔴 为什么接口定义放在**表单级**而不是字段级：
 *   一个表单里往往有多个客户名称字段（主表「客户名称」、子表「最终用户」…），
 *   若每个字段各存一份 endpoint + headers，光地址就吃掉几百字节，
 *   而 customConfig 只有 10240 B。故做成「一张接口注册表 + 字段按 id 引用」。
 *
 * 🔴 为什么 endpoint 必须是**自建代理**而不是天眼查官方地址：
 *   ① 天眼查接口需密钥鉴权，密钥写进前端代码 = 公开泄露（F12 即可取走刷爆配额）；
 *   ② 天眼查未开放 CORS，浏览器直接拦截响应（机制层面，改不了）；
 *   ③ 飞书插件是纯前端 iframe，无任何后端。
 *   因此正确链路是：插件 → 自建代理（配好 CORS、持密钥）→ 天眼查。
 *   代理地址由配置者在管理后台填写，插件只负责调用与如实降级。
 */
export interface CustomerApiConfig {
  /** 稳定标识（字段通过它引用本接口） */
  id: string;
  /** 展示名（如「天眼查 · 企业搜索」，配置面板与错误提示都用它） */
  name: string;
  /**
   * ★ 代理地址（完整 URL）。
   * 🔴 必须是**自建代理**，不是天眼查官方域名 —— 理由见上方长注释。
   * 代理需返回 CORS 头（`Access-Control-Allow-Origin` 按请求 Origin 精确回填，
   * 不能用 `*`），否则浏览器读不到响应。
   */
  endpoint: string;
  /** HTTP 方法（缺省 GET） */
  method?: 'GET' | 'POST';
  /** 关键字参数名（GET 拼 query / POST 放 body，缺省 `keyword`） */
  keywordParam?: string;
  /** 附带的固定查询参数（如 `pageSize=10`、`scope=1`） */
  extraParams?: { key: string; value: string }[];
  /**
   * ★ 附带请求头（如 `Authorization: Bearer xxx`）。
   * ⚠️ 这里**不应放天眼查密钥** —— 密钥应留在代理侧。此字段用于代理自身的鉴权
   *   （例如给代理签发的一个受限 token），避免代理被任意人滥用。
   */
  headers?: { key: string; value: string }[];
  /**
   * ★ 结果数组在响应 JSON 里的路径（缺省空 = 响应根即数组）。
   * 例：天眼查常见形态是 `{ error_code: 0, result: { items: [...] } }` → 填 `result.items`。
   * 支持点号分隔与数组下标（`data.0.items`）。
   */
  resultPath?: string;
  /** 结果项中「企业名称」的字段名（缺省 `name`） */
  nameField?: string;
  /** 结果项中「统一社会信用代码」的字段名（可选，仅用于候选项副标题展示） */
  codeField?: string;
  /** 单次请求超时（毫秒，缺省 8000） */
  timeoutMs?: number;
  /**
   * ★ 接口**用途**（2026-12-08 新增）：这张卡片是「搜索候选」还是「档案库判重」。
   *
   * 需求背景（用户原话）：
   *   「开启『客户档案录入』功能后，首先配置天眼查检索，其次可以选择配置是否开启
   *     唯一性校验，还是客户档案库查重功能。」
   *   「天眼查搜索接口的配置中 无法『兼做客户是否已存在判重』，把该显示去除。」
   *
   * 🔴🔴 为什么必须把「用途」显式建模、而不是靠 `dupCheck?.enabled` 推断：
   *   搜索接口与判重接口回答的是**两个不同的问题**（见下方 `dupCheck` 注释）。
   *   此前的做法是「同一张卡片既当搜索又当判重」——于是每张卡片上都挂着
   *   「用作判重器」开关，包括天眼查搜索那条，用户根本分不清该配哪张。
   *   把它变成一等字段后，配置面板才能按用途**拆成两块**、各配各的（`05` 区块）。
   *
   * 取值：
   *   - `'search'`（缺省，**不落盘**）= 只出候选公司名（天眼查 / 自建代理）；
   *   - `'dup'`（落盘）= 只返回「重复 / 不重复」的结论（客户档案库判重工作流）。
   *
   * ⚠️ 缺省 `'search'` 是**为了零破坏**：存量配置里绝大多数接口本就是搜索接口；
   *   老配置中 `dupCheck.enabled === true` 的那条，读回时会据实推断成 `'dup'`
   *   （见 `configSize.hydrateCustomerApis` 与 `customerLookup.apiPurposeOf`）。
   */
  purpose?: 'search' | 'dup';
  /**
   * ★ 判重契约（2026-12-04 新增，可选）：**本接口作为「档案库判重接口」时**如何解读响应。
   *
   * 需求背景（用户原话）：
   *   「判断客户重复的接口会返回 IsNULL 这个字段，如果返回重复请弹出提示框『此客户已存在』，
   *     如果返回不重复则校验通过、可以写入。」
   *
   * 🔴🔴 前提：本字段**只在 `purpose === 'dup'` 的接口上才有意义**（2026-12-08 收紧）。
   *   天眼查「企业搜索」接口**不再**预置、也**不再**显示判重契约 ——
   *   它回答的是「国家企业库里有没有这家公司」，而我们判重要问的是
   *   「我们**自己档案库**里有没有这个客户」。拿前者当后者 ⇒ 每个真实存在的公司
   *   都会被判成「已存在」⇒ **拦住全部新客户**。两者必须分开配置。
   *
   * 🔴 为什么要做成**可配置**而不是写死 `IsNULL === false`：
   *   该字段的取值方向无法从文档推断（是「IsNULL=否 → 库里已有」还是「IsNULL=是 → 已存在」）。
   *   这两个方向的代价完全不对称 —— 判反了要么**放行全部重复**（脏数据静默入库），
   *   要么**拦住全部新客户**（业务当天停摆）。既然方向不确定，就绝不能替用户猜：
   *   给一个显式选项 + 一个「测试判重」按钮，让真实响应把方向钉死。
   *
   * 🔴 契约不完整（缺 resultPath 或 duplicateWhen）时，判重**一律判为「无法校验」并阻止提交**，
   *   绝不静默放行 —— 那等于用户以为开了校验、其实什么都没查。
   */
  dupCheck?: CustomerDupContract;
}

/**
 * ★ 「客户是否已存在」的判重契约（挂在**接口**上，因为判重与查询共用同一个地址与凭证）。
 *
 * 判定链路：请求（关键字 = 待写入的客户名）→ 按 `resultPath` 取出结论值 →
 *           用 `duplicateWhen` 解释成「重复 / 不重复」→ 重复则阻止提交并弹提示框。
 */
export interface CustomerDupContract {
  /**
   * 是否启用判重能力。
   * 🔴 缺省视为**关闭**：字段级开关即便打开，接口没开判重也不会去查（避免无意义请求）。
   */
  enabled?: boolean;
  /**
   * 结论值在响应 JSON 里的路径，如 `IsNULL` / `result.IsNULL` / `data.isExist`。
   * 支持点号分隔与数组下标（与「结果数据路径」同一套解析，见 `utils/customerLookup.pickByPath`）。
   */
  resultPath?: string;
  /**
   * ★ 哪种取值代表「该客户已存在」。
   * - `'truthy'`：结论字段为真（`true` / `1` / `'是'` / `'Y'` …）→ 重复；
   * - `'falsy'`：结论字段为假（`false` / `0` / `'否'` / `'N'` …）→ 重复。
   *
   * 🔴 刻意**不设缺省值**：这一项必须由配置者明确选定（并可点「测试判重」用真实响应验证）。
   */
  duplicateWhen?: 'truthy' | 'falsy';
  /** 重复时的提示框正文（缺省「此客户已存在」） */
  message?: string;
}

/**
 * ★ 字段级「客户档案录入」配置（仅文本字段可用）。
 *
 * 开启后，该字段的录入控件由「纯文本框」换成「带候选的公司名输入器」：
 * 输入关键字 → 防抖查询接口 → 下拉列出规范公司名 → 用户选定后回填。
 */
export interface CustomerLookupConfig {
  /** 是否开启客户档案录入 */
  enabled: boolean;
  /**
   * ★ 引用哪个接口（`CustomerApiConfig.id`）—— **搜索接口**（查候选公司名用）。
   * 留空时回落到**表单里第一个接口**（只有一个接口时无需显式选择）。
   * 旧配置无此字段 → 视为回落，行为不变。
   */
  apiId?: string;
  /**
   * ★ **判重接口**（`CustomerApiConfig.id`）—— 查「该客户是否已存在」用（2026-12-07 新增）。
   *
   * 🔴 为什么需要与 `apiId` 分开：
   *   两条工作流做的是**两件不同的事**，且回答的**不是同一个问题**——
   *     · 搜索接口（如天眼查 816 企业搜索）：输入关键字 → 返回**候选公司名列表**，
   *       回答的是「**国家企业库里**有没有这家公司」；
   *     · 判重接口（自建客户档案库）：输入公司名 → 返回**「重复/不重复」结论**，
   *       回答的是「**我们自己档案库里**有没有这个客户」。
   *   🔴 「公司存在于企业库」≠「我们已给它建过档」。拿搜索接口兼做判重，
   *   会把**每个真实存在的公司**都判成「已存在」→ 拦住全部新客户。
   *   用户原话：「天眼查搜索无法『兼做客户是否已存在判重』。」
   *
   * 🔴 缺省（含旧配置无此键）→ **回落 `apiId`**（= 升级前行为，零破坏）。
   *   只有当配置者显式选了另一个接口，判重才走另一条地址。
   *
   * 🔴 与 `apiId` 一样：有值就**精确匹配**，匹配不到**绝不回落到第一个**——
   *   宁可拦下并报错，也不能拿 A 库的结论去判 B 库的重复（那会静默拦住/放行，用户看不出）。
   */
  dupApiId?: string;
  /** 至少输入几个字符才发起查询（缺省 2，避免每个字都打接口） */
  minChars?: number;
  /**
   * ★ 是否允许自由录入（缺省 **false**）。
   * - false（推荐，防脏数据的核心）：值只能来自候选选定；
   *   用户输入后未选就离开 → **清空并提示**「请从候选列表中选择」，绝不落库脏名字。
   * - true：允许用户绕过候选手打（适合接口查不到的小微客户），此时仅做提示不拦截。
   */
  allowFreeText?: boolean;
  /** 查不到候选时的提示文案（缺省内置文案） */
  noMatchHint?: string;
  /**
   * ★ 关键字公式模板（2026-12-04 新增，可选）。
   *
   * 对齐飞书多维表格**原生「发送 HTTP 请求」工作流**的配置形态：请求参数的值可以引用
   * 当前表单已录入的字段，而不是写死常量。语法极简（见 `utils/keywordFormula.ts`）：
   *   · `{{字段ID}}` / `{{字段名}}` → 取该字段在当前表单里的值；
   *   · 其余部分为字面文本，可拼接：`前缀{{字段ID}}后缀`。
   *
   * 典型用法：「简称搜索、全称写入」—— 用「客户简称」字段做关键字，
   * 把接口返回的规范全称写进本字段。
   *
   * 🔴 留空（含旧配置无此键）→ **回落到本字段自身的输入值**（= 升级前行为，零破坏）。
   *   这点至关重要：若强制要求必须填公式，所有存量字段会在升级后集体失效。
   */
  keywordFormula?: string;
  /**
   * ★ 是否向客户档案库做「该客户是否已存在」判重（外部查重，2026-12-04 新增）。
   *
   * 缺省 **false**（零破坏：存量配置行为完全不变，不会突然开始发外部请求）。
   *
   * 🔴 **一个开关，两处生效**（2026-12-07 调整）：
   *   · **选中时**：用户从候选选定客户名后**立刻查询**档案库（走本接口的 `dupCheck` 契约）；
   *     命中「已存在」→ 输入框**标红**并提示「建议直接查看或补充该客户资料」，
   *     **保留值、不阻断录入**（业务上可能正是要给已有客户补一条本表记录）。
   *   · **提交时**：再兜一次（`checkLibraryDuplicates`），防住「不经过选中」的路径
   *     （手打自由录入 / 公式自动取值 / 外部回填 / 子表整行粘贴）。
   *
   * 🔴 为什么**不为「选中即查」另设一个开关**（用户要求「可独立开启或关闭」）：
   *   用户此前刚因为「两个入口产生歧义」要求合并接口配置入口（D17）。
   *   若同时存在「提交时校验档案库」与「选中时校验档案库」两个语义重叠的键，
   *   等于把刚合掉的歧义又造回来。一个开关统管两处，语义唯一、无可歧义。
   *   「关闭」= 两处都不做，与「关闭时则不保留」的字面要求一致。
   *
   * 🔴 为什么提交时那道**必须保留**（而不是只留选中时）：
   *   选中只能覆盖「从候选中点选」这一条路径。自由录入、公式取值、外部回填、
   *   子表粘贴进来的值**都不经过选中** → 只做选中时判重，这些路径完全不被检查。
   *
   * 🔴 外部接口挂掉时**提交必须阻止**并说明原因，不能退化成「只查表内」——
   *   那会让用户以为查过了，实际外部没核对上。
   *   （选中时则相反：只警告不阻断 —— 否则接口一挂，当天没人能录入客户。）
   */
  checkDupInLibrary?: boolean;
}

/**
 * ★ 人员名册引用（PersonReference）—— 2026-11-14 新增的**可选**能力（方案 B）。
 *
 * 需求背景（用户实测）：可编辑的人员字段，部分权限的用户点开下拉**只能选到自己**。
 * 根因有两层，都是平台限制、不是插件缺陷：
 *   ① SDK 无通讯录接口（4214 行 d.ts 全检索只有 `getUserId()`/`getBaseUserId()`），
 *      原生人员字段靠**宿主通讯录组件**渲染，插件 iframe 拿不到；
 *   ② 现有候选来自 `field.getFieldValueListByPage()`（读本字段历史人员），
 *      一律以**当前打开者身份**读，服务端只返回其有权限的记录
 *      → 部分权限用户看到的历史人员 ≈ 只剩自己。
 *
 * 方案 B：建一张**受控的员工名册表**（由管理员维护、全员可读），
 * 人员字段的候选改为「读该名册表的人员列」，从而不再受「本表记录可见范围」限制。
 *
 * 🔴 为什么必须新增平行的「人员引用」类型，而不能复用 `optionRef`：
 *   `optionRef` 是**纯文本**模型（值域 = 字符串选项名）。人员字段的值域是
 *   `{ id, name }` 对象（写入契约 `IOpenUser[]`，只需 `id`）。
 *   若套用 optionRef，会把人员单元格转成文本串当选项 —— 得到
 *   「显示正常、写入失败」的假象（写入时缺 `id`）。
 *
 * ⚠️ 与 `optionRef` 的关系：两者**互不相干、可并存**，但人员字段只认 `personRef`
 *   （`optionRef` 仅对单选/多选开放）。未配置 `personRef` 时，人员字段行为
 *   **与今日完全一致**（历史候选 + 当前用户），零回归。
 */
export interface PersonReference {
  /** 名册源表 ID（受控员工数据表） */
  tableId: string;
  /**
   * ★ 名册表中作为候选来源的**人员字段 ID**（一张表一个人员字段）。
   * 该列每个单元格形如 `IOpenUser[]`（`[{id, name?, enName?}]`），
   * 逐条展开、按 `id` 去重后即为候选池。
   */
  fieldId: string;
  /**
   * ★ 是否把「当前用户」恒定并入候选（缺省 true）。
   * 保留该开关是为了兼容「名册表尚未收录本人」的过渡期：
   * 名册可控时建议保持开启，避免填写者连自己都选不到。
   */
  includeSelf?: boolean;
}

/**
 * ★ 表单内跨区块取值（FormFieldRef）—— 2026-10-21 新增的**可选**能力。
 *
 * 需求：某子表字段的选项，来自**同一张表单中另一个区块**（主表或另一张子表）
 * 用户**已录入**的字段值。例：合同主表下建了 3 条「产品明细」子表记录，
 * 另一张「收款计划」子表的「产品」字段，其选项只应是这 3 条明细里填过的产品。
 *
 * 与 `optionRef`（服务端引用选项）的区别：
 * - `optionRef`：选项来自**源数据表的已有记录**，需读服务端（受权限约束）；
 * - `formFieldRef`：选项来自**本表单当前正在填写的值**（内存中），
 *   **零网络请求**、实时联动、不要求填写者有源表读权限。
 *
 * 两者的关系：**互不相干、可并存**。取值时 `formFieldRef` 优先（更即时、更贴合
 * 「本次录入」语义）；未配置 `formFieldRef` 时行为与今日**完全一致**。
 */
export interface FormFieldRef {
  /** 来源区块的 tableId（主表 或 另一张子表 的表 ID） */
  sourceTableId: string;
  /** 来源区块中作为选项来源的字段 ID（通常是单选/多选/文本） */
  sourceFieldId: string;
  /**
   * 来源字段类型（配置时由元信息记录）。
   * 用途：来源是多选时一个单元格含多个选项 → 需拆成多条独立选项；
   * 缺失时按单值处理（与 `extractOptionTexts` 的约定一致）。
   */
  sourceFieldType?: FieldType;
  /**
   * 取值聚合方式：
   * - `distinctSet`（默认）＝把来源区块**所有行**的该字段值去重后作为选项集合。
   *   子表来源即「已录入的 N 条明细里出现过的所有值」，符合「一条一个/可改选」预期。
   * - `single`＝只取来源区块的单个值（主表来源时天然如此，可显式指定）。
   */
  aggregate?: 'distinctSet' | 'single';
}

/** 选项来源模式（供渲染层分流；formRef 优先于 optionRef） */
export type OptionSourceMode = 'formRef' | 'optionRef' | 'static';

/** 单个字段在表单中的配置 */
export interface FieldConfig {
  fieldId: string;
  fieldName: string;
  fieldType: FieldType;
  /** 是否在表单中显示 */
  visible: boolean;
  /** 是否必填 */
  required: boolean;
  /** 显示标签（可自定义，默认用字段名） */
  label?: string;
  /** 占位提示文字 */
  placeholder?: string;
  /**
   * 默认值。
   *
   * ★ **单选字段把它当「默认选项」用**（2026-12-08）：值必须是**选项名**（与 C1 同域，
   *   不是选项 id），打开新表单时预先选中；用户可改选。
   *   若该选项后来失效（被改名/删除、源表不再含该值），**不预填**（用户选定「忽略」）。
   *   取值口径单点在 `utils/defaultOption.resolveDefaultValue` —— 主表与子表共用，
   *   **禁止**任何注入点直接裸读本字段（否则主表拦住失效值、子表照样填）。
   *
   * ⚠️ 本字段是**通用**的：文本 / 数字 / 多选也在用它（数组形态），
   *   那些类型的语义与校验规则完全不同，不得套用单选那套「必须在选项域内」的判定。
   */
  defaultValue?: unknown;
  /** 是否只读 */
  readonly?: boolean;
  /** 单选/多选的可选项（从字段元信息提取：{id,name,color}） */
  options?: { id: string; name: string; color?: string }[];
  /** 关联字段指向的表 ID（仅关联类型） */
  linkTableId?: string;
  /**
   * ★ 是否为主字段（索引列）。
   *
   * 🔴 这是**运行时元信息**（来自 base 元信息），不是用户决策，
   *   因此登记在 `configSize.ts` 的 `STRIP_FIELDS` 里，保存时被剥离、
   *   加载时由 base 元信息补回。两个消费点都靠它去重：
   *     · 配置端：列表显示字段 / 状态字段的候选项排除主字段（它恒为卡片标题）；
   *     · 渲染端：卡片明细行排除主字段（否则老配置里选过主字段就会显示重复）。
   */
  isPrimary?: boolean;
  /** 选项引用（仅单选/多选）：配置后忽略固定 options，改为从源表动态取选项 */
  optionRef?: OptionReference;
  /**
   * ★ 表单内跨区块取值（仅单选/多选）：选项来自同一张表单里另一区块**已填写**的值。
   * 纯本地计算、零请求；配置后优先于 optionRef 与固定 options。
   * 旧配置无此字段 → 行为完全不变。
   */
  formRef?: FormFieldRef;
  /** 唯一性校验（提交时查重；仅 UNIQUE_CHECKABLE_TYPES 开放的字段类型生效） */
  unique?: UniqueConfig;
  /** 日期联动预填（仅日期字段，挂在被预填的目标字段上） */
  dateAutoFill?: DateAutoFillConfig;
  /**
   * ★ 人员字段「默认值＝当前用户」（仅 FieldType.User 生效）。
   *
   * 开启后，打开表单时该字段自动填入**当前填写者**，填写人可自行改选或删除；
   * 一旦用户改过 / 主动清空，**不再回填**（默认值只在初始化阶段生效一次）。
   *
   * ⚠️ 不能复用 `defaultValue`：`initialValues` 是**同步**求值，而当前用户 ID 只能由
   * `getBridge().getUserId()` **异步**取得。若把 userId 存进 defaultValue，存下的会是
   * **配置者**的 open_id（配置发生在配置者会话中）→ 所有填写者都被默认成同一个人。
   * 因此必须运行时动态取「打开者」身份。
   *
   * 查找引用 / 公式等只读字段的 fieldType 分别是 Lookup / Formula（≠ User），天然不生效。
   * 旧配置无此字段 → 行为完全不变。
   */
  defaultToCurrentUser?: boolean;
  /**
   * ★ 人员名册引用（仅 FieldType.User 生效，2026-11-14 新增）。
   *
   * 配置后，该人员字段的下拉候选不再是「本字段历史人员」，而是
   * **读受控名册表的人员列**（由管理员维护、全员可读）→ 部分权限用户也能搜到指定人员。
   *
   * 🔴 值域仍是 `{ id, name }` 对象（写入契约 `IOpenUser[]`），
   *   与 `optionRef`（纯文本选项名）**不是同一模型**，故单列一个字段。
   * ⚠️ 新增此项必须同步 configSize.ts 的 KEEP_FIELDS + untrimField，
   *   以及 dataConditions 的表收集，否则「保存成功、刷新后候选退回只剩自己」。
   * 旧配置无此字段 → 人员字段行为与今日完全一致。
   */
  personRef?: PersonReference;
  /**
   * ★ 客户档案录入（仅 Text 字段生效，2026-12-03 新增）。
   * 开启后录入时模糊查询权威企业库，用户从**规范公司名候选中选定**，
   * 防止「同一客户多种写法」的脏数据入库。唯一性校验不受影响（两者可并存）。
   * ⚠️ 新增此项必须同步 configSize.ts 的 KEEP_FIELDS + untrimField + stripOptionRefs，
   *   否则「保存成功、刷新后功能静默消失」。
   */
  customerLookup?: CustomerLookupConfig;
}

/**
 * 支持「唯一性校验」的字段类型：可转为文本做相等比较的单值录入字段。
 * 不含多选/附件/人员等结构复杂或多值字段（其单元格不是单一文本，比较语义不明确）。
 */
export const UNIQUE_CHECKABLE_TYPES: FieldType[] = [
  FieldType.Text,
  FieldType.Phone,
  FieldType.Email,
  FieldType.Url,
  FieldType.Number,
  FieldType.Currency,
];

/**
 * 子表展现形式：
 * - vertical：纵向卡片式（默认）。每条记录一张卡片，字段竖排 —— 字段少时清晰。
 * - table：横向表格式。每条记录一行、字段作列头；总宽超出容器时可左右滑动。
 */
export type SubTableLayout = 'vertical' | 'table';

/** 子表配置 */
export interface SubTableConfig {
  tableId: string;
  tableName: string;
  /** 子表区块在表单中的展示名称（默认取子表名或「子表 N」） */
  sectionName?: string;
  /** 子表中指向主表的关联字段 ID（SingleLink / DuplexLink） */
  linkFieldId: string;
  linkFieldName?: string;
  /** 子表表单字段 */
  fields: FieldConfig[];
  /** 是否允许添加多条子表记录 */
  allowMultiple: boolean;
  /** 最多允许添加多少条（allowMultiple 时生效） */
  maxRows?: number;
  /**
   * 展现形式（缺省 = 'vertical'，旧配置无需迁移）。
   * ⚠️ 新增/修改此项必须同步 configSize.ts 的序列化白名单，否则保存时被瘦身剥离。
   */
  layout?: SubTableLayout;
}

/** 条件显示规则 */
export interface ConditionalRule {
  ruleId: string;
  /** 触发条件 */
  trigger: {
    tableId: string;
    fieldId: string;
    operator: 'equals' | 'notEquals' | 'contains' | 'isEmpty' | 'isNotEmpty';
    value: unknown;
  };
  /** 满足条件时的动作 */
  actions: {
    type: 'show' | 'hide' | 'require' | 'unrequire';
    tableId: string;
    fieldIds: string[];
  }[];
}

/**
 * 主表排布列数：
 * - 1（默认）：纵向单列，每个字段占一整行。
 * - 2 / 3：双列 / 三列。短控件并排，减少纵向滚动；
 *   多行文本 / 附件 / 关联记录等「天然需要整行」的字段仍跨满整行（见 utils/mainLayout.ts）。
 *
 * 缺省（含旧配置）＝ 1 列 → 渲染路径与既有单列实现完全一致（零破坏）。
 */
export type MainColumns = 1 | 2 | 3;

/**
 * ★ 提交之后可编辑（2026-11-04 新增）。
 *
 * 需求：用户提交后，在**状态变更前**还能回来修改自己那条记录（跨主子表）；
 * 状态一变、多维表格原生权限收回写权限后，该记录变为「可查不可改」。
 *
 * 🔴 设计铁律 —— 权限一律由多维表格原生控制，插件**不做任何权限判断**：
 *   - 「能不能看见」由原生「可阅读的记录范围」决定（SDK 一律以当前打开者身份读，
 *     服务端只返回他有权限的记录，插件既无法也不应该提权）；
 *   - 「能不能改」由原生「可编辑的记录范围」决定，插件只在**真正写入的那一刻**
 *     接受宿主裁决（RecordsPermissionDenied / CellPermissionDenied），
 *     被拒即降级为只读并记住结论。
 *
 * 为什么插件不能自己按状态字段判断：那就是第二套权限模型。
 * 用户在多维表格里改了权限规则，插件里的判断就会与真实权限不一致。
 */
export interface RecordEditConfig {
  /** 是否启用「我的记录」入口（关闭时插件行为与旧版完全一致） */
  enabled: boolean;
  /**
   * 列表范围条件（**可选**，留空 = 不额外过滤，完全交给原生「可阅读范围」）。
   *
   * ⚠️ 不要在这里填「状态 = 进行中」这类会随流程变化的字段：
   * 记录一旦不满足条件就会从列表里**消失**，用户连查都查不到，
   * 与「可查询、只读」的需求直接冲突。状态只应作为列表徽标与快速筛选。
   */
  filter?: RecordFilter;
  /**
   * 「列表显示字段」（列表第二行显示的字段 ID，最多 3 个，见 MAX_LIST_DETAIL_FIELDS）：
   * 如「合同号」「客户名称」，让用户在列表里就认出是哪条记录。
   *
   * 🔴 主字段与状态字段**不必也不应**配在这里 —— 它们各自在卡片标题位与状态标签位
   *   展示。配置端候选已排除主字段；即便老配置里配了，渲染层也会强制去重
   *   （见 `utils/recordListDisplay.ts::pickListDetailFields`）。
   * 留空时自动取表格里主字段之后的 3 个有值字段。
   */
  summaryFieldIds?: string[];
  /**
   * 列表按哪个字段降序排序。
   * 缺省顺序：CreatedTime（创建时间）倒序 → ModifiedTime → 不排。
   * 之所以默认创建时间而非修改时间：用户要的是「我刚提交的那条排最上面」，
   * 按修改时间会让「早录入、刚被改过」的记录插到最前。
   */
  sortFieldId?: string;
  /**
   * 状态徽标字段（如「合同状态」）。仅用于列表展示与「只看可编辑」筛选，
   * **不参与任何权限判断**。
   */
  statusFieldId?: string;
  /**
   * 「只看可编辑」筛选时，视为可编辑的状态值。
   * ⚠️ 这只是**列表筛选**的便利开关，不是权限来源；
   * 真正的可编辑性仍由原生权限在保存时裁决。
   */
  editableStatusValues?: string[];
  /** 子表是否允许新增行（不允许删行 —— 删除是不可逆操作，一律禁止） */
  allowAddRows?: boolean;
  /** 只读时的提示文案（缺省用内置文案） */
  readonlyHint?: string;
}

/**
 * 记录列表的过滤条件（供「我的记录」列表使用）。
 * 语义：全部条件同时满足（AND）。
 */
export interface RecordFilter {
  /**
   * 限定为「当前用户提交的记录」。
   * 判定依据：记录创建人 = 当前用户（插件写入用的是当前用户身份，
   * 故创建人天然就是提交人，无需额外配置人员字段）。
   * 缺省 true。
   */
  mineOnly?: boolean;
  /** 附加的字段条件（如「客户名称 包含 xx」），可选 */
  conditions?: RecordFilterCondition[];
}

/** 单条列表过滤条件 */
export interface RecordFilterCondition {
  fieldId: string;
  /** 仅支持服务端可用的比较方式，避免本地全量扫描 */
  operator: 'is' | 'isNot' | 'contains' | 'doesNotContain' | 'isEmpty' | 'isNotEmpty';
  value?: string;
}

/** 插件完整配置（持久化到 bridge / dashboard） */
export interface FormPluginConfig {
  /** 表单唯一 ID（多表单场景下用于区分与关联） */
  id: string;
  version: string;
  formTitle: string;
  formDescription?: string;
  /** 主题色（hex，如 #1d4ed8）；缺省用默认品牌蓝 */
  themeColor?: string;
  mainTable: {
    tableId: string;
    tableName: string;
    /** 主表区块在表单中的展示名称（默认「主表信息」） */
    sectionName?: string;
    /**
     * ★ 主表字段排布列数（1/2/3，缺省 1）。
     * ⚠️ 新增/修改此项必须同步 configSize.ts 的 serializeConfig 白名单，
     *    否则保存时被瘦身剥离 → 配置者保存成功、别人打开时退回单列。
     */
    columns?: MainColumns;
    fields: FieldConfig[];
  };
  subTables: SubTableConfig[];
  conditionalRules: ConditionalRule[];
  /**
   * ★ 提交后可编辑（2026-11-04）。
   * 缺省（含旧配置）＝ 不启用 → 插件仍是纯「只写表单」，渲染路径零变化。
   * ⚠️ 新增/修改此项必须同步 configSize.ts 的 serializeConfig 白名单，
   *    否则保存时被瘦身剥离 → 管理员保存成功、发布后功能静默消失。
   */
  recordEdit?: RecordEditConfig;
  /**
   * ★ 外部接口注册表（2026-12-03，客户档案录入用）。
   *
   * 🔴 与字段级配置分离的原因：多个字段共用同一个接口时，把 endpoint/headers
   *   在每个字段里各存一份会白白吃掉几百字节（预算仅 10240 B）。
   *   这里集中存一次，字段侧只留 `customerLookup.apiId` 引用。
   *
   * 未配置（或空数组）→ 所有字段的 customerLookup 都不可用，行为与今日完全一致。
   */
  customerApis?: CustomerApiConfig[];
}

/** 表单填写态：值映射，key 为 fieldId */
export type FormValues = Record<string, unknown>;

/** 条件引擎计算结果 */
export interface ConditionalState {
  /** tableId -> 需要隐藏的 fieldId 集合（全表级：主表字段，或主表触发规则作用到子表全部行） */
  hiddenFields: Record<string, Set<string>>;
  /** tableId -> 需要强制必填的 fieldId 集合（全表级） */
  forcedRequired: Record<string, Set<string>>;
  /** tableId -> 需要取消必填的 fieldId 集合（全表级） */
  forcedUnrequired: Record<string, Set<string>>;
  /** 子表行级隐藏：subTableId -> 每行的 fieldId 集合（子表字段触发、作用于同一张子表） */
  rowHiddenFields: Record<string, Array<Set<string>>>;
  /** 子表行级强制必填 */
  rowForcedRequired: Record<string, Array<Set<string>>>;
  /** 子表行级取消必填 */
  rowForcedUnrequired: Record<string, Array<Set<string>>>;
}

/** 校验结果 */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  /** 字段级错误（用于在对应字段下方红字提示 + 高亮待填写字段） */
  fieldErrors: FieldError[];
}

/** 字段级校验错误：rowIndex 仅子表行存在 */
export interface FieldError {
  tableId: string;
  fieldId: string;
  rowIndex?: number;
  message: string;
}

/**
 * 插件数据（页面资产模型）：承载多个相互独立的表单。
 * - dashboard 宿主：整个对象存进 dashboard.saveConfig({ dataConditions, customConfig })，
 *   其中 dataConditions 由配置引用的主表/子表真实 ID 自动构造（见 configService）。
 * - bridge 宿主：整个对象存进 bitable.bridge.setData
 * 因此「多表单相互独立、互不干扰」，且配置按页面/实例持久化，多人共享同一批表单。
 */
export interface PluginData {
  forms: FormPluginConfig[];
  /** 使用态默认展示的表单 ID */
  defaultFormId?: string;
  /**
   * ★ 应用模式：配置所属多维表格的 baseToken（保存时写入）。
   * 应用插件与多维表格是一对多关系，必须通过 Workspace.getBitable(baseToken)
   * 拿到该 base 的 base/dashboard/ui/bridge 实例后再做数据读写；
   * dataConditions 里也必须带同一个 baseToken（非空时必填，官方契约）。
   */
  baseToken?: string;
  /**
   * ★ 配置所属多维表格的 baseId（保存时写入）。
   * 读取时校验：与当前 base 不一致的配置一律丢弃 —— 防止同一插件部署在多个
   * 多维表格时互相串配置（跨 base 污染 / 新 widget 预填旧表单的根源）。
   * 旧版配置无此字段视为本 base 配置，放行兼容。
   */
  baseId?: string;
  /**
   * ★ 客户档案录入的**表单级接口注册表**（2026-12-03 新增）。
   *
   * 🔴 为什么放在整份配置的顶层、而不是每份表单里：
   *   接口地址是「这套部署要连哪个企业库」的**环境信息**，与"第几份表单"无关；
   *   而 `saveConfig` 是**整份覆盖**（一次把 forms + customerApis 一起写回），
   *   放在顶层正好对应「一次保存一个环境」。同时也天然避免了多份表单各存一份
   *   地址造成的字节浪费（customConfig 只有 10240 B）。
   *
   * ⚠️ 新增此项必须同步三处，否则「保存成功、刷新后接口全丢」：
   *   ① `configSize.serializeConfig` 的写入白名单（`serializeCustomerApis`）；
   *   ② `configSize.hydrateConfig` 的读回（`hydrateCustomerApis`）；
   *   ③ `configSize.analyzeConfigSize` 的体积归因（否则展示口径与判定链路不一致）。
   */
  customerApis?: CustomerApiConfig[];
}

/** 字段级唯一性校验的实时状态（失焦校验的结果，供输入框右侧展示） */
export interface UniqueFieldState {
  /** checking=校验中；ok=无重复；dup=已存在；error=无法校验（多为权限不足） */
  status: 'checking' | 'ok' | 'dup' | 'error';
  /** 展示文案（如「已存在，请更换」） */
  message?: string;
  /** error 状态下的详细原因 */
  detail?: string;
}

/** 生成唯一 ID（优先 crypto.randomUUID，回退时间戳+随机） */
export function genId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof (crypto as any).randomUUID === 'function') {
      return (crypto as any).randomUUID();
    }
  } catch {
    /* ignore */
  }
  return 'f_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export const CONFIG_STORAGE_KEY = 'formDesignPluginConfig';
export const CONFIG_VERSION = '1.0.0';
