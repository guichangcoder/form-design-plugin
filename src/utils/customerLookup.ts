/**
 * 「客户档案录入」（customerLookup）的**纯逻辑**：外部企业库查询的请求构造、
 * 响应路径解析、候选抽取、防脏数据判定、错误分类与文案生成。
 *
 * 🔴 为什么必须抽成不依赖 React / 网络 / SDK 的纯函数（本项目铁律）：
 *   「URL 拼错了」「结果数组取不到」「候选里混进空名字」「用户手打的值被放进库」
 *   这类缺陷全是**运行时产出**问题，源码正则断言只能证明某段代码存在，
 *   证明不了它跑出来的 URL / 数组是对的。抽成纯函数后，回归测试可直接喂
 *   真实响应结构、断言真实返回值；反向注入（删掉去重、删掉拦截）必然被抓到。
 *
 * 🔴 为什么本文件**零 import**（连 types 也不引）：
 *   `types/index.ts` 顶部 import 了 `@lark-base-open/js-sdk`（为了 `FieldType` 枚举），
 *   而 SDK 是浏览器包。纯逻辑模块若间接依赖它，Node 侧回归测试就会引入
 *   「SDK 顶层代码是否需要 window」的不确定性，还可能把 SDK 打进测试 bundle。
 *   本项目 personRef.ts 已确立范式：就地声明**结构化最小集**（`XxxLike`），
 *   靠 TypeScript 结构类型自动与 types 里的正式接口兼容。
 *   验证方式：编译产物 grep "lark-base-open" 计数应为 0。
 *
 * 🔴 架构前提（不可绕过）：
 *   飞书插件跑在 iframe 沙箱里，是**纯前端**（全仓 src 零 fetch/零 XHR/零 axios）。
 *   天眼查这类企业库：① 需密钥鉴权 → 写进前端即泄露；② 未开放 CORS → 浏览器拦截；
 *   ③ 插件无后端。因此唯一正确链路是：
 *       插件 → **配置者自建代理**（持密钥、配好 CORS）→ 企业库
 *   本模块只负责「把请求发对、把响应读懂、把脏数据挡住」，代理地址由配置者填。
 */

// ============================================================================
// 一、结构化最小集（与 types/index.ts 的同名接口结构兼容，此处不 import）
// ============================================================================

/** 一条「外部接口定义」（表单级注册表的一项） */
export interface CustomerApiLike {
  id?: string;
  name?: string;
  endpoint?: string;
  method?: 'GET' | 'POST';
  keywordParam?: string;
  extraParams?: { key?: string; value?: string }[];
  headers?: { key?: string; value?: string }[];
  resultPath?: string;
  nameField?: string;
  codeField?: string;
  timeoutMs?: number;
  /**
   * ★ 接口用途（'search' = 出候选；'dup' = 判重）。见 `types/index.ts` 同名注释。
   * 缺省按 `'search'` 处理；老配置若 `dupCheck.enabled === true`，由 `apiPurposeOf` 据实推断为 `'dup'`。
   */
  purpose?: 'search' | 'dup';
  /** ★ 判重契约（**仅 `purpose === 'dup'` 时有意义**；见 `CustomerDupContract`） */
  dupCheck?: CustomerDupContractLike;
}

/**
 * ★ 接口用途的**唯一定义源**（纯函数，UI 与运行时共用）。
 *
 * 🔴🔴 为什么必须抽成一处、而不是各处写 `api.purpose === 'dup'`：
 *   本项目的核心教训是「同一口径有多个调用点时，改一处漏一处 ⇒ 静默失效」。
 *   判断「这条接口算不算判重接口」会被 **4 处**用到：
 *     ① 配置面板按用途拆块（渲染哪一块）；
 *     ② `ApiCard` 决定渲染搜索字段还是判重契约；
 *     ③ `listApiOptions(.., only)` 按用途过滤下拉候选（判重一栏不列搜索接口）；
 *     ④ 读回与草稿的缺省推断（老配置没 `purpose` 键）。
 *   四处各写一套 ⇒ 迟早出现「面板把它当判重、运行时把它当搜索」这种无声错配。
 *
 * 推断顺序：
 *   1. 显式 `purpose`（非空且合法）→ 直接用；
 *   2. 否则看 `dupCheck.enabled === true` → `'dup'`（**老配置兼容**：2026-12-04~12-08 期间
 *      判断契约只可能挂在判重接口上，故「有启用中的判重契约」等价于「它当年是判重接口」）；
 *   3. 其余 → `'search'`（缺省，不落盘）。
 */
export function apiPurposeOf(
  api: { purpose?: unknown; dupCheck?: CustomerDupContractLike | null } | null | undefined
): 'search' | 'dup' {
  const p = api?.purpose;
  if (p === 'dup' || p === 'search') return p;
  if (api?.dupCheck?.enabled === true) return 'dup';
  return 'search';
}

/**
 * 判重契约的最小形态（**不 import types**，保持本文件零 import）。
 * 字段含义见 `types/index.ts` 的 `CustomerDupContract`（同一份语义，两处形态对齐）。
 */
export interface CustomerDupContractLike {
  enabled?: boolean;
  resultPath?: string;
  duplicateWhen?: 'truthy' | 'falsy';
  message?: string;
}

/** 字段级「客户档案录入」配置 */
export interface CustomerLookupLike {
  enabled?: boolean;
  apiId?: string;
  minChars?: number;
  allowFreeText?: boolean;
  noMatchHint?: string;
  /** ★ 关键字公式模板（见 `utils/keywordFormula.ts`；留空 = 用本字段输入值） */
  keywordFormula?: string;
  /** ★ 是否同时校验客户档案库（外部判重，缺省 false = 零破坏） */
  checkDupInLibrary?: boolean;
}

/** 带 customerLookup 的字段最小形态 */
export interface FieldWithLookupLike {
  customerLookup?: CustomerLookupLike | null;
}

/** 抽取出的公司候选 */
export interface CompanyCandidate {
  /** 规范公司全称（写入字段的值） */
  name: string;
  /** 统一社会信用代码（可选，仅用于副标题展示，帮助用户区分同名/近似名） */
  code?: string;
}

/** 一次查询请求的完整描述（纯数据，交给请求层执行） */
export interface LookupRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  /** POST 时的 JSON 请求体（GET 时为 undefined） */
  body?: string;
  timeoutMs: number;
}

// ============================================================================
// 二、常量（唯一定义源，别处一律引用这里，避免「配置端允许 50、渲染端只留 20」）
// ============================================================================

/** 缺省的关键字参数名 */
export const DEFAULT_KEYWORD_PARAM = 'keyword';
/** 缺省单次请求超时（毫秒） */
export const DEFAULT_TIMEOUT_MS = 8000;
/** 缺省最少触发字符数 */
export const DEFAULT_MIN_CHARS = 2;
/**
 * 候选数量上限（唯一定义源）。
 * 对外接口负责分页，但代理/服务端可能忽略分页参数一次返回几百条 ——
 * 一次性渲染进下拉会卡，也可能让用户挑花眼。超出部分不展示，但**如实提示被截断**。
 */
export const MAX_CANDIDATES = 50;

/**
 * 未配置 `nameField` 时依次尝试的「企业名称」键。
 * 天眼查官方字段名是 `name`，但自建代理常做字段裁剪/改名，
 * 因此缺省时按常见命名兜底；一旦配置者**显式填了** nameField，就严格只用它（不兜底），
 * 避免「我明明指定了字段，却取到了别的键」这种不可预期的行为。
 */
export const DEFAULT_NAME_FIELDS: readonly string[] = [
  'name',
  'companyName',
  'entName',
  'companyFullName',
  'title',
  'company',
];

/**
 * 未配置 `codeField` 时的信用代码兜底键。
 * ⚠️ 刻意**不含 `id`** —— 企业 id 是内部编号，展示成「统一社会信用代码」是错的。
 */
export const DEFAULT_CODE_FIELDS: readonly string[] = ['creditCode', 'companyCode', 'code'];

/** 响应里表示「业务错误码」的常见键（天眼查是 `error_code`） */
export const ERROR_CODE_KEYS: readonly string[] = ['error_code', 'errorCode', 'errcode', 'errCode'];

/** 响应里表示「错误原因」的常见键 */
export const ERROR_REASON_KEYS: readonly string[] = ['reason', 'message', 'msg', 'error_description'];

// ---------------------------------------------------------------------------
// ★ 天眼查 816（企业搜索）**官方契约常量** —— 唯一权威来源。
//
// 🔴 为什么把它做成常量而不是散落在 UI 里硬编码：
//   ① 「一键填入天眼查配置」的行为要用回归测试锁死（这三项抄错任何一个，
//      表现都是「接口连得上但一个候选都解析不出来」，排查成本极高）；
//   ② 816 的 2.0 与 2.1 版本路径不同，集中一处才好核对；
//   ③ 配置面板的提示文案也要引用同一个地址，避免「提示里写 2.0、按钮填的是 2.1」。
//
// 📌 官方文档（2026-12-03 核对）：
//   接口地址 http://open.api.tianyancha.com/services/open/search/2.0
//   请求方式 GET，关键字参数 word，鉴权 Authorization: <token>
//   响应 { error_code, reason, result: { total, items: [...] } } → 结果路径 result.items
//   结果项：name（公司名）、creditCode（统一社会信用代码）、regStatus、regCapital…
// ---------------------------------------------------------------------------

/** 天眼查 816 官方接口地址（注意结尾是 /2.0，2.1 是另一版本、路径不同） */
export const TIANYANCHA_ENDPOINT = 'http://open.api.tianyancha.com/services/open/search/2.0';
/** 天眼查 816 的关键字参数名（官方为 word —— 不是 keyword） */
export const TIANYANCHA_KEYWORD_PARAM = 'word';
/** 天眼查的结果数组路径 */
export const TIANYANCHA_RESULT_PATH = 'result.items';
/** 天眼查结果项里公司名的键 */
export const TIANYANCHA_NAME_FIELD = 'name';
/** 天眼查结果项里统一社会信用代码的键 */
export const TIANYANCHA_CODE_FIELD = 'creditCode';
/** 天眼查的鉴权请求头名称（值为 token 本身，官方示例：get.setHeader("Authorization", token)） */
export const TIANYANCHA_AUTH_HEADER = 'Authorization';

/**
 * ★ 天眼查 816 的**上游**（企业库侧）契约快照。
 *
 * 🔴 关键认知：插件**不能**直连这个地址（无密钥必被拒、且天眼查未开 CORS），
 *   它必须由**自建代理**转发。所以字段配置里的「接口地址」填的是**代理地址**；
 *   而这里的 `endpoint` 是给配置者**参照**的（代理侧 upstream 要填它），
 *   以及用于「一键填入」时给用户看清楚「你要代理到哪儿」。
 *
 * 返回的是新对象，调用方可安全展开覆盖，互不影响。
 */
export function tianyanchaPreset(): {
  endpoint: string;
  upstreamEndpoint: string;
  method: 'GET';
  keywordParam: string;
  upstreamKeywordParam: string;
  resultPath: string;
  nameField: string;
  codeField: string;
  authHeader: string;
  /** ★ 用途 = 搜索（2026-12-08，与本预设的语义一致） */
  purpose: 'search';
  name: string;
} {
  return {
    // ★ 这里给「代理地址」留空：它随部署环境而变，预置一个假地址只会让人误点保存
    endpoint: '',
    // 代理侧要转发到的真实上游地址（供配置者复制到代理配置里）
    upstreamEndpoint: TIANYANCHA_ENDPOINT,
    method: 'GET',
    // 插件 → 代理 的约定参数名（与本仓 proxy.mjs 的 keywordParam 一致）
    keywordParam: DEFAULT_KEYWORD_PARAM,
    // 代理 → 天眼查 的参数名（官方为 word）
    upstreamKeywordParam: TIANYANCHA_KEYWORD_PARAM,
    resultPath: TIANYANCHA_RESULT_PATH,
    nameField: TIANYANCHA_NAME_FIELD,
    codeField: TIANYANCHA_CODE_FIELD,
    authHeader: TIANYANCHA_AUTH_HEADER,
    purpose: 'search',
    name: '天眼查 · 企业搜索（816）',
  };
}

// ---------------------------------------------------------------------------
// ★ 天眼查 816（企业搜索）**Anycross 代理**契约常量 —— 2026-12-07 新增。
//
// 🔴 与上面「自建代理」预设的区别（务必分清，两者的配置方式完全不同）：
//
//   ┌─ 自建代理 ────────────────────────────────────────────────────┐
//   │ 接口地址 = 你自己的域名（endpoint 留空，用户自己填）            │
//   │ 鉴权     = 必须填 Authorization（代理怎么鉴权由你定）           │
//   │ 关键字   = keyword（本仓 proxy.mjs 的约定）                     │
//   │ 谁维护   = 你自己部署、自己持有企业库密钥                       │
//   └───────────────────────────────────────────────────────────────┘
//
//   ┌─ Anycross 代理（飞书集成平台工作流）─────────────────────────┐
//   │ 接口地址 = 工作流的「网址触发器」回调地址（**固定**，见下）      │
//   │ 鉴权     = **不需要**（密钥存在飞书集成平台的连接器里）         │
//   │ 关键字   = CustomerName（该工作流的入参名）                     │
//   │ 谁维护   = 飞书集成平台托管，你只需维护工作流与连接器           │
//   └───────────────────────────────────────────────────────────────┘
//
// 📌 实测契约（2026-12-07，对真实回调地址逐项核过）：
//   请求  GET <回调地址>?CustomerName=<公司名>
//   命中  { error_code: 0,      reason: 'ok',         result: { total, items: [...] } }
//   未命中{ error_code: 300000, reason: '经查无结果',  result: null }
//   ⇒ 因此「关键字参数名」必须是 `CustomerName`；填 `keyword`/`word` 都会静默变成
//     「经查无结果」（接口返回 200，看起来像「这家公司不存在」，实际是参数没送到）。
//
//   🔴 判重用 `error_code`（不是 `result.items`）：
//     查到 → error_code=0；查不到 → error_code=300000。
//     配 `resultPath='error_code'` + 「非 0 值代表重复」，实测「查到=重复 / 查不到=放行」成立。
//     若直觉地填成 `result.items`，两种情形都会得到 `unknown`（一个是数组、一个是 undefined），
//     即「永远无法判定」→ 全员提交被拦。这个坑已在回归里锁死。
// ---------------------------------------------------------------------------

/**
 * 「客户名称判重」专用工作流的 Anycross 回调地址（**与上面的企业搜索是两条不同工作流**）。
 *
 * 🔴🔴 为什么必须与 `ANYCROSS_TIANYANCHA_ENDPOINT` **分开存两个常量**：
 *   二者虽同为 Anycross 回调，但**语义、路径、方向全不同**，合并会直接判反：
 *
 *   | 项 | 企业搜索（天眼查 816） | 客户名称判重（客户档案库） |
 *   |---|---|---|
 *   | 响应体 | `{error_code, result:{total,items[]}}` | `{"IsNull":"不重复"}` |
 *   | 结论路径 | `error_code`（**搜索接口不再兼做判重**） | **`IsNull`** |
 *   | 取值方向 | —（搜索预设已撤销判重契约） | **`truthy`**（"重复"→**重复**） |
 *
 * 🔴 特别注意**两条工作流回答的不是同一个问题**：
 *   企业搜索说「国家企业库里有没有这家公司」（存在 ≠ 我们已建档）；
 *   判重工作流说「我们自己的客户档案库里有没有这个客户」。拿前者当后者，
 *   会让每个真实存在的公司都被判成「重复」→ 拦住全部新客户。
 *   ⇒ 判重只走本地址（`anycrossDupLibraryPreset()`），绝不复用企业搜索接口。
 *
 * ⚠️ 该地址由飞书集成平台生成、与具体工作流一一对应。换/重建工作流后地址会变，
 *   届时需在配置面板重新填入。
 */
export const ANYCROSS_DUP_ENDPOINT =
  'https://open.feishu.cn/anycross/trigger/callback/MDY5MmY5M2JjZmRmZmRhZjA0NGE3MjJhZTJkNGMwODhj';

/** 判重工作流的结论字段路径（实测响应体为 `{"IsNull":"不重复"}`，顶层键即 `IsNull`） */
export const ANYCROSS_DUP_LIB_RESULT_PATH = 'IsNull';

/**
 * 判重工作流的「哪种取值代表重复」= `truthy`（**与上面企业搜索的 `falsy` 相反**）。
 *
 * 🔴 实测（2026-12-07，curl 逐名核对）：`阿里巴巴 / 腾讯 / 华为 / 字节跳动 / 不存在测试公司zzz`
 *   **全部返回 `{"IsNull":"不重复"}`**。
 *   ⇒ 该字段是**中文结论文案**：`不重复` → 不重复；那么「重复」必然写作 `重复`。
 *   `toTriBool('不重复')` 命中 `FALSY_WORDS` → `false`（→ 配 truthy ⇒ **放行** ✅）；
 *   `toTriBool('重复')` 命中 `TRUTHY_WORDS` → `true`（→ 配 truthy ⇒ **拦下** ✅）。
 *
 * ⚠️ 「重复」分支**尚未拿到真实样本**（现有几个名字都没有命中档案库）。
 *   配置面板有「测试判重」按钮：请用一个**确知已在档案库里的客户名**当场复核。
 *   若返回 `{"IsNull":"重复"}` → 本方向正确；若返回别的形态（如英文 `true/false`），
 *   `toTriBool` 也能识别常见词；只有返回**词表外**的写法才需要改这里。
 */
export const ANYCROSS_DUP_LIB_WHEN: 'truthy' | 'falsy' = 'truthy';

/**
 * 判重工作流的参数名（与搜索工作流**相同**，都是 `CustomerName`）。
 * 明确写成常量而不是复用 `ANYCROSS_KEYWORD_PARAM`：两者语义无关，
 * 将来任一方改名不会互相牵连。
 */
export const ANYCROSS_DUP_KEYWORD_PARAM = 'CustomerName';

/**
 * 天眼查 816「企业搜索」的 Anycross 工作流回调地址。
 *
 * ⚠️ 该地址由飞书集成平台生成、**与具体工作流一一对应**。
 *   换工作流（或重建）后地址会变，届时需在配置面板重新填入或重新点预设按钮。
 */
export const ANYCROSS_TIANYANCHA_ENDPOINT =
  'https://open.feishu.cn/anycross/trigger/callback/MGE0NzIyNGZjYzk2NDI1YjhlMTk2NGI0MDY1OTI4ZTVh';

/** Anycross 工作流入参里的「公司名」参数名（实测必须是它，不是 word/keyword） */
export const ANYCROSS_KEYWORD_PARAM = 'CustomerName';
/** Anycross（天眼查 816）响应的结果数组路径 */
export const ANYCROSS_RESULT_PATH = 'result.items';

/**
 * 🔴🔴 企业搜索预设**不再自带判重契约**（2026-12-07 撤销）。
 *
 * 此前 `anycrossTianyanchaPreset()` 里预置过一份 `error_code` + `falsy` 的判重契约，
 * 语义是「天眼查企业库里搜不到这家公司 ⇒ 视为重复」。**这是一个语义错误**，
 * 用户原话点破了它：
 *   「天眼查搜索无法『兼做客户是否已存在判重』。」
 *
 * 两件事根本不是一回事：
 *   · 天眼查企业库回答「**这个公司名在国家企业库里存在吗**」——存在 ≠ 我们已建档；
 *   · 客户档案库回答「**这个客户在我们自己的档案库里建过档吗**」——这才是判重。
 *   拿企业库的结论判档案库的重复 ⇒ 但凡是个真实存在的公司都判「重复」⇒
 *   **拦住全部新客户**（业务当天停摆），而界面上还显示「判重契约已配全」。
 *
 * ⇒ 判重一律走独立的「客户档案库 · 判重（Anycross）」预设
 *   （`anycrossDupLibraryPreset()`：路径 `IsNull` + 方向 `truthy`）。
 *   两个预设职责彻底分开，杜绝「拿企业搜索的结论当档案库判重」。
 *
 * ⚠️ 若存量配置此前正靠搜索接口兼做判重，升级后那份契约**仍留在该接口上**
 *   （本次只改预设、不动存量数据），但配置面板会按新语义提示把它换掉。
 */

/**
 * 该接口地址是否指向**飞书集成平台（Anycross）**的回调地址。
 *
 * 🔴 为什么要单独识别出来：Anycross 的报错排查路径与「自建代理」**完全不同**。
 *   自建代理出 CORS 问题 → 改你自己的服务端；Anycross 出 CORS 问题 → 改**工作流节点的响应头**。
 *   若一律按「自建代理」提示，用户会跑去部署一个根本不需要的代理。
 */
export function isAnycrossEndpoint(endpoint: unknown): boolean {
  const ep = typeof endpoint === 'string' ? endpoint.trim() : '';
  if (!ep) return false;
  return /^https?:\/\/open\.feishu\.cn\/anycross\/trigger\//i.test(ep);
}

/**
 * ★ Anycross（天眼查 816）**一键预设** —— 与 `tianyanchaPreset()` 并列的第二形态。
 *
 * 🔴 为什么不直接改掉 `tianyanchaPreset()`：存量配置的语义是「自建代理 + 填自己的地址」，
 *   直接改会让已配好的表单在下次点预设时被**悄悄换成平台地址**（还可能带上不需要的鉴权头）。
 *   因此新增独立预设，两个按钮并存，由用户按自己的部署方式选。
 *
 * 返回新对象，调用方可安全展开覆盖。
 */
export function anycrossTianyanchaPreset(): {
  endpoint: string;
  method: 'GET';
  keywordParam: string;
  resultPath: string;
  nameField: string;
  codeField: string;
  /** ★ 用途 = 搜索（2026-12-08）；判重请用 `anycrossDupLibraryPreset()` */
  purpose: 'search';
  name: string;
  /** 该预设**不需要**鉴权（密钥在飞书集成平台的连接器里） */
  needsAuth: false;
} {
  return {
    endpoint: ANYCROSS_TIANYANCHA_ENDPOINT,
    method: 'GET',
    keywordParam: ANYCROSS_KEYWORD_PARAM,
    resultPath: ANYCROSS_RESULT_PATH,
    nameField: TIANYANCHA_NAME_FIELD,
    codeField: TIANYANCHA_CODE_FIELD,
    purpose: 'search',
    name: '天眼查 · 企业搜索（Anycross 代理）',
    needsAuth: false,
  };
}

/**
 * ★「客户档案库判重」**一键预设**（2026-12-07 新增，第三个并列预设）。
 *
 * 🔴 为什么必须是**独立预设**而不是改 `anycrossTianyanchaPreset()`：
 *   两者是**两条不同的工作流**，响应体/结论路径/取值方向**全不同**（见
 *   `ANYCROSS_DUP_ENDPOINT` 处的对照表）。合并 = 把「企业搜索」的
 *   `error_code` + `falsy` 套到判重工作流上 → **方向整体反向**，要么放行全部重复、
 *   要么拦住全部新客户，两种都是灾难。
 *
 * 适用场景（用户原话）：
 *   「客户名称判重是用上面这个地址和参数 CustomerName，查的是我用飞书集成平台
 *     搭建的可以查已有的客户档案库。」
 *   ⇒ 该工作流**只做判重**（返回 `{"IsNull":"不重复"}`），不返回企业候选列表。
 *     因此 `resultPath` 仍填字段路径（万一有人也拿它当搜索用，形态兼容），
 *     但真正的用途是 `dupCheck`。
 *
 * 🔴 用法：配好之后在字段弹窗里开启「客户档案库判重」即可；它不参与企业候选补全。
 */
export function anycrossDupLibraryPreset(): {
  endpoint: string;
  method: 'GET';
  keywordParam: string;
  resultPath: string;
  nameField: string;
  codeField: string;
  /** ★ 用途 = 判重（2026-12-08）；与搜索预设严格区分 */
  purpose: 'dup';
  dupCheck: {
    enabled: boolean;
    resultPath: string;
    duplicateWhen: 'truthy' | 'falsy' | undefined;
    message: string;
  };
  name: string;
  needsAuth: false;
} {
  return {
    endpoint: ANYCROSS_DUP_ENDPOINT,
    method: 'GET',
    keywordParam: ANYCROSS_DUP_KEYWORD_PARAM,
    /**
     * 该工作流响应体是 `{"IsNull":"不重复"}`（**不是** `{result:{items}}`）。
     * 这里填 `IsNull` 而非 `result.items`：它没有候选数组，写 `result.items` 会永远取到空。
     */
    resultPath: ANYCROSS_DUP_LIB_RESULT_PATH,
    nameField: TIANYANCHA_NAME_FIELD,
    codeField: TIANYANCHA_CODE_FIELD,
    purpose: 'dup',
    dupCheck: {
      enabled: true,
      resultPath: ANYCROSS_DUP_LIB_RESULT_PATH,
      /** 🔴 `truthy`（与搜索工作流的 `falsy` 相反）—— 实测依据见常量处注释 */
      duplicateWhen: ANYCROSS_DUP_LIB_WHEN,
      message: '',
    },
    name: '客户档案库 · 判重（Anycross）',
    needsAuth: false,
  };
}

/**
 * Anycross 端点的**CORS 风险提示**（配置端显示；不做拦截）。
 *
 * 🔴 这是本预设最容易被忽略的一环：
 *   飞书集成平台的「网址触发器」默认**不返回** `Access-Control-Allow-Origin`，
 *   而插件跑在浏览器里 —— 没有这个头，请求会被浏览器直接拦下（连 Network 面板都不出现），
 *   表现为「接口地址明明对、却永远连不上」。
 *   修法在**工作流侧**：给「同步回调」节点补一条响应头 `Access-Control-Allow-Origin`。
 *
 * 返回 null 表示端点不是 Anycross（无需此提示）。
 */
export function describeAnycrossCorsRisk(endpoint: unknown): string | null {
  if (!isAnycrossEndpoint(endpoint)) return null;
  return (
    '⚠️ Anycross 回调地址默认**不含跨域响应头**，浏览器会拦掉请求（报「无法连接外部接口」）。' +
    '请在工作流的「同步回调」节点里补一条响应头：Access-Control-Allow-Origin = *（或飞书域名），' +
    '并让工作流保持「已发布」状态。补好后回到这里点「测试连接」验证。'
  );
}

// ============================================================================
// 三、配置完整性与接口解析
// ============================================================================

/**
 * 该字段是否**开启了**客户档案录入。
 *
 * ⚠️ 与 `hasPersonRef` 的取值口径差异（务必理解）：
 *   `hasPersonRef` 判的是「tableId + fieldId 都在」= **配置是否完整**（用户选完表还没选字段时不能切通道）；
 *   而字段级的 customerLookup 只有 `enabled` 一个必填项（apiId 可留空 → 回落第一个接口），
 *   所以「开启」即等于「字段级配置完整」。
 *   至于「接口能否解析出来」是**另一层**判定，见 `resolveCustomerApi` ——
 *   两者必须分开，否则「接口被删」会被误判成「用户没配」，从而静默退回普通文本框。
 */
export function hasCustomerLookup(
  field: FieldWithLookupLike | null | undefined
): boolean {
  return field?.customerLookup?.enabled === true;
}

/** 接口解析结果：把「为什么用不了」说清楚，UI 才能给出可操作的提示 */
export interface ApiResolution {
  api: CustomerApiLike | null;
  reason: 'ok' | 'no-apis' | 'api-id-not-found' | 'empty-api-id-fallback';
  /** 面向用户的一句话说明（ok 时为空） */
  message: string;
  /** 是否属于「配置坏了」（true = 该报错提示，而不是静默退回文本框） */
  broken: boolean;
}

/**
 * 解析「这个字段该用哪个接口」。
 *
 * 规则：
 *   - 注册表为空 → 无接口可用（`no-apis`，属于**未配置完**，不是坏了）；
 *   - `apiId` 留空 → 回落**第一个**接口（只有一个接口时无需显式选择，这是最常见形态）；
 *   - `apiId` 有值 → **精确匹配**；匹配不到时**绝不回落**到第一个。
 *
 * 🔴 为什么「匹配不到不回落」：用户明确指定了 apiId 说明表单里有多个接口，
 *   接口被删/改 id 后若静默改用另一个接口，会**把 A 单位的名字查成 B 单位的库**，
 *   这种错比「用不了」危险得多（用户看不出来）。所以宁可报错。
 *   此时 `broken = true`，渲染层应显示错误态并提示联系配置者。
 */
export function resolveCustomerApi(
  apis: Array<CustomerApiLike | null | undefined> | null | undefined,
  apiId?: string | null
): ApiResolution {
  const list = (apis ?? []).filter((a): a is CustomerApiLike => !!a && typeof a === 'object');
  if (list.length === 0) {
    return {
      api: null,
      reason: 'no-apis',
      message: '尚未配置任何外部接口，请联系表单配置者先在配置面板「05 客户档案录入接口」中登记接口地址',
      broken: false,
    };
  }
  const want = typeof apiId === 'string' ? apiId.trim() : '';
  if (!want) {
    // 只有一个接口 → 静默回落；有多个 → 也是回落第一个，但这是**明确的缺省语义**
    return { api: list[0], reason: 'empty-api-id-fallback', message: '', broken: false };
  }
  const hit = list.find((a) => String(a.id ?? '').trim() === want);
  if (hit) return { api: hit, reason: 'ok', message: '', broken: false };
  return {
    api: null,
    reason: 'api-id-not-found',
    message:
      '该字段指定的外部接口已不存在（可能被配置者删除或重建）。' +
      '为避免查到错误的企业库，此处不会自动改用其它接口 —— 请联系配置者重新选择接口',
    broken: true,
  };
}

/** 接口校验问题（配置端「测试连接」前置检查 + 保存时提示） */
export interface ApiValidationIssue {
  level: 'error' | 'warning';
  message: string;
}

/**
 * 校验一条接口定义是否可用 —— 纯函数，配置端与测试共用。
 *
 * 红线（error）：
 *   - endpoint 为空；
 *   - endpoint 不是 http/https 绝对地址（相对地址在 iframe 里会拼到飞书域名下，必错）；
 *   - 走 https 页面调 http 接口会被浏览器按混合内容拦掉（warning 级：本地联调 http 是常见需求）。
 */
export function validateCustomerApi(api: CustomerApiLike | null | undefined): ApiValidationIssue[] {
  const out: ApiValidationIssue[] = [];
  if (!api || typeof api !== 'object') {
    out.push({ level: 'error', message: '接口定义缺失' });
    return out;
  }
  const ep = typeof api.endpoint === 'string' ? api.endpoint.trim() : '';
  if (!ep) {
    out.push({ level: 'error', message: '接口地址（endpoint）不能为空' });
  } else if (!/^https?:\/\//i.test(ep)) {
    out.push({
      level: 'error',
      message:
        '接口地址必须是完整的 http/https 绝对地址（如 https://your-proxy.example.com/api/company）。' +
        '相对地址会被拼接成飞书域名下的地址，一定调不通',
    });
  } else if (/^http:\/\//i.test(ep) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(ep)) {
    out.push({
      level: 'warning',
      message:
        '接口地址是 http（非 https）。飞书页面是 https，浏览器会以「混合内容」拦截这类请求；' +
        '本地联调可用 http://localhost，正式环境请使用 https',
    });
  }
  if (!String(api.name ?? '').trim()) {
    out.push({ level: 'warning', message: '建议填写接口名称，便于在字段配置里辨认' });
  }
  const method = api.method ?? 'GET';
  if (method !== 'GET' && method !== 'POST') {
    out.push({ level: 'error', message: `请求方法只支持 GET / POST，当前为「${String(api.method)}」` });
  }
  const t = api.timeoutMs;
  if (t !== undefined && (!Number.isFinite(Number(t)) || Number(t) < 1000 || Number(t) > 60000)) {
    out.push({ level: 'warning', message: '超时建议在 1000~60000 毫秒之间（缺省 8000）' });
  }
  for (const h of api.headers ?? []) {
    if (!String(h?.key ?? '').trim()) {
      out.push({ level: 'warning', message: '存在一行请求头没有填名称，该行会被忽略' });
      break;
    }
  }
  /**
   * ★ Anycross 端点的 CORS 风险（warning，不阻断保存）。
   * 🔴 必须提示的理由见 `describeAnycrossCorsRisk` 注释：这个错误的表现是
   *   「接口地址完全正确、却永远连不上」，且请求**不出现在 Network 面板**，
   *   不知道原因的人会把排查方向全部押在「地址写错/网络不通」上，白耗很久。
   */
  const corsRisk = describeAnycrossCorsRisk(ep);
  if (corsRisk) out.push({ level: 'warning', message: corsRisk });
  /**
   * ★ 判重契约的风险提示（warning，不阻断保存）。
   * 🔴 不阻断的理由：配置者可能先填地址、稍后再补判重；但**必须在保存时就看见**
   *   —— 只要字段开启了「客户档案库判重」，契约残缺会直接导致提交被拦，
   *   那时用户只会看到「无法校验」，很难想到是这里少了一项。
   *
   * ★ 2026-12-08 收紧口径：只在**判重接口**（`purpose === 'dup'`）上提示。
   *   搜索接口不会有判重契约（UI 已不渲染该区块），若仍对它提示「判重契约残缺」，
   *   会在搜索卡片上冒出一条用户根本无从下手、也看不懂的警告 —— 正是本次要消除的混乱。
   */
  if (apiPurposeOf(api) === 'dup') {
    const dupRisk = describeDupContractRisk(api.dupCheck);
    if (dupRisk) out.push({ level: 'warning', message: dupRisk });
  }
  return out;
}

/**
 * ★ 新建一条接口配置的**缺省值**（唯一来源）。
 *
 * 🔴 为什么要抽出来共用：字段配置弹窗与表单级「接口注册表」都要能新建接口，
 *   两处各写一份 `{ method:'GET', keywordParam:'keyword', timeoutMs:8000 … }`
 *   迟早漂移 —— 典型后果是「从字段弹窗新建的接口，在注册表里显示成另一副样子」，
 *   或改了一处缺省、另一处还是旧值，表现为「同样操作两种结果」。
 *
 * `id` 由调用方注入（本模块刻意零 import，不引 types 里的 genId）。
 */
export function createCustomerApiDraft(
  id: string,
  /**
   * ★ 用途（2026-12-08 新增）：由调用方决定新建的是「搜索接口」还是「判重接口」。
   * 缺省 `'search'` —— 保持既有调用点行为不变（`CustomerApiEditor.newApi()` 建的是搜索接口）。
   */
  purpose: 'search' | 'dup' = 'search'
): {
  id: string;
  name: string;
  endpoint: string;
  /** GET | POST（缺省 GET） */
  method: 'GET' | 'POST';
  keywordParam: string;
  extraParams: { key: string; value: string }[];
  headers: { key: string; value: string }[];
  resultPath: string;
  nameField: string;
  codeField: string;
  timeoutMs: number;
  /** ★ 用途（'search' 缺省不落盘；'dup' 落盘） */
  purpose: 'search' | 'dup';
  /** ★ 判重契约（缺省**关闭**；必须由配置者显式开启并选定取值方向） */
  dupCheck: {
    enabled: boolean;
    resultPath: string;
    /** 🔴 刻意留空（undefined）：不给缺省方向（判反的代价不对称，必须让用户明确选） */
    duplicateWhen: 'truthy' | 'falsy' | undefined;
    message: string;
  };
} {
  return {
    id,
    name: '',
    endpoint: '',
    method: 'GET',
    keywordParam: DEFAULT_KEYWORD_PARAM,
    extraParams: [],
    headers: [],
    resultPath: '',
    nameField: '',
    codeField: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    purpose,
    dupCheck: { enabled: false, resultPath: '', duplicateWhen: undefined, message: '' },
  };
}

/**
 * 把任意形态的接口配置**归一成可安全编辑的草稿**（补齐缺省、拷贝数组）。
 *
 * 🔴 必须**深拷贝** `extraParams` / `headers`：否则字段弹窗里的编辑会直接改到
 *   父级 draft 的数组对象上（同一个引用），表现为「还没点保存，注册表就已经变了」，
 *   一旦用户点「取消」，改动却已经落进草稿 —— 是典型的「取消没取消掉」。
 *
 * `api` 为空时回落为一份空白草稿（供「还没有任何接口」时直接开填）。
 */
export function normalizeApiDraft(
  api: CustomerApiLike | null | undefined,
  fallbackId: string
): ReturnType<typeof createCustomerApiDraft> {
  if (!api || typeof api !== 'object') return createCustomerApiDraft(fallbackId);
  const pairs = (v: Array<{ key?: string; value?: string }> | undefined) =>
    (v ?? []).map((p) => ({ key: String(p?.key ?? ''), value: String(p?.value ?? '') }));
  const dc = api.dupCheck;
  const when: 'truthy' | 'falsy' | undefined =
    dc?.duplicateWhen === 'truthy' || dc?.duplicateWhen === 'falsy' ? dc.duplicateWhen : undefined;
  return {
    id: String(api.id ?? '').trim() || fallbackId,
    name: String(api.name ?? ''),
    endpoint: String(api.endpoint ?? ''),
    method: api.method === 'POST' ? 'POST' : 'GET',
    keywordParam: String(api.keywordParam ?? '').trim() || DEFAULT_KEYWORD_PARAM,
    extraParams: pairs(api.extraParams),
    headers: pairs(api.headers),
    resultPath: String(api.resultPath ?? ''),
    nameField: String(api.nameField ?? ''),
    codeField: String(api.codeField ?? ''),
    timeoutMs:
      Number.isFinite(Number(api.timeoutMs)) && Number(api.timeoutMs) > 0
        ? Number(api.timeoutMs)
        : DEFAULT_TIMEOUT_MS,
    /**
     * ★ 判重契约必须**逐字段重建**（不是展开原对象）：
     *   与 extraParams / headers 同理 —— 字段弹窗里的编辑若直接改到父级 draft 的
     *   同一个 dupCheck 对象，会出现「还没点保存，注册表就变了」+「取消取消不掉」。
     */
    dupCheck: {
      enabled: dc?.enabled === true,
      resultPath: String(dc?.resultPath ?? ''),
      duplicateWhen: when,
      message: String(dc?.message ?? ''),
    },
    /**
     * ★ 用途同样走「唯一定义源」`apiPurposeOf`（2026-12-08）。
     * 🔴 不写 `api.purpose` 直取：老配置没有该键，靠 `dupCheck.enabled` 推断出的
     *   `'dup'` 必须也体现在**草稿**里，否则「面板显示判重接口、点心编辑却变回搜索」。
     */
    purpose: apiPurposeOf(api),
  };
}

/**
 * 读取 / 写入 `Authorization` 鉴权凭证（**凭证信息**的专属入口）。
 *
 * 🔴 为什么要给「凭证」单开一对读写函数，而不让 UI 直接翻 headers 数组：
 *   ① 凭证是用户本次需求里点名的配置项，必须**大小写不敏感**地认出来
 *      （用户可能手填 `authorization` / `AUTHORIZATION`）；
 *   ② 写回时若直接 push，会留下两条 Authorization（一条旧的一条新的），
 *      到底哪条生效取决于服务器——这种「配置里看着有、实际用不上」最难排查。
 *      故写入必须是**替换语义**：有则改，无则加。
 */
export function readAuthCredential(
  headers: Array<{ key?: string; value?: string }> | null | undefined
): string {
  const hit = (headers ?? []).find(
    (h) => String(h?.key ?? '').trim().toLowerCase() === TIANYANCHA_AUTH_HEADER.toLowerCase()
  );
  return hit ? String(hit.value ?? '') : '';
}

/** 写入/替换 Authorization 凭证（值清空时移除该行，避免留下空凭证行） */
export function writeAuthCredential(
  headers: Array<{ key?: string; value?: string }> | null | undefined,
  value: string
): { key: string; value: string }[] {
  const lower = TIANYANCHA_AUTH_HEADER.toLowerCase();
  const others = (headers ?? [])
    .filter((h) => String(h?.key ?? '').trim().toLowerCase() !== lower)
    .map((h) => ({ key: String(h?.key ?? ''), value: String(h?.value ?? '') }));
  const v = typeof value === 'string' ? value : String(value ?? '');
  if (!v.trim()) return others;
  // 放在数组首位：与 HTTP 直觉一致，也让用户一眼看到鉴权头
  return [{ key: TIANYANCHA_AUTH_HEADER, value: v }, ...others];
}

/**
 * 供配置端 Select 使用的接口选项（含「(未命名接口)」兜底，绝不显示空白项）。
 *
 * ★ `only`（2026-12-08 新增）：按**用途**过滤，让下拉里只出现该用途的接口。
 *   🔴 为什么必须能过滤：搜索接口只出候选、判重接口只出结论，两者回答不同问题。
 *     若判重下拉里把「天眼查企业搜索」也列出来，用户很容易选它 → 每个真实存在的
 *     公司都判「已存在」→ 拦住全部新客户。**从下拉层面就不给它机会**，
 *     比事后弹警告更可靠（用户不会读警告，但会看下拉里有什么）。
 *   - `only === 'search'` → 只列搜索接口（字段弹窗的「搜索接口」一栏）；
 *   - `only === 'dup'` → 只列判重接口（字段弹窗的「判重接口」一栏）；
 *   - 不传 → 列全部（保持既有调用点行为不变）。
 */
export function listApiOptions(
  apis: Array<CustomerApiLike | null | undefined> | null | undefined,
  only?: 'search' | 'dup'
): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  (apis ?? []).forEach((a, i) => {
    const id = String(a?.id ?? '').trim();
    if (!a || !id) return; // 没有 id 的接口无法被引用，不进候选
    if (only && apiPurposeOf(a) !== only) return; // 按用途过滤（见上方注释）
    const name = String(a.name ?? '').trim() || `(未命名接口 ${i + 1})`;
    out.push({ value: id, label: name });
  });
  return out;
}

// ============================================================================
// 四、请求构造
// ============================================================================

/** 把 `[key,value]` 对追加到 URL 上（正确处理已有 query、hash、空 key） */
function appendQuery(endpoint: string, pairs: [string, string][]): string {
  const base = typeof endpoint === 'string' ? endpoint.trim() : '';
  if (!base) return '';
  const usable = pairs.filter(([k]) => k !== '');
  if (usable.length === 0) return base;

  // hash 必须留在最后（`...#frag`），query 拼在 hash 之前
  const hashIdx = base.indexOf('#');
  const hash = hashIdx >= 0 ? base.slice(hashIdx) : '';
  const noHash = hashIdx >= 0 ? base.slice(0, hashIdx) : base;

  // 已经被写成 `...?` / `...&` 结尾时不要再补分隔符，否则得到 `?&x=1`
  const sep = /[?&]$/.test(noHash) ? '' : noHash.includes('?') ? '&' : '?';
  const qs = usable
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${noHash}${sep}${qs}${hash}`;
}

/** 请求头数组 → 对象（跳过空 key；同名后者覆盖前者，与 HTTP 直觉一致） */
function headersToObject(
  headers: Array<{ key?: string; value?: string }> | null | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers ?? []) {
    const k = typeof h?.key === 'string' ? h.key.trim() : '';
    if (!k) continue;
    out[k] = typeof h?.value === 'string' ? h.value : String(h?.value ?? '');
  }
  return out;
}

/**
 * 构造一次查询请求 —— 纯函数，回归测试直接断言 url / method / headers / body。
 *
 * - **GET**：关键字与 extraParams 全部拼进 URL query（自动 encodeURIComponent）。
 * - **POST**：关键字与 extraParams 放进 JSON body；Content-Type 缺省 `application/json`
 *   （配置者若自己配了 Content-Type，则尊重配置，不覆盖）。
 *
 * 🔴 密钥不入前端：`headers` 里放的是**给自建代理鉴权的受限 token**，
 *   企业库的真实密钥应留在代理服务端 —— 这一点在配置端有醒目说明，
 *   此处不再做技术拦截（拦不住，且会误伤正常的代理鉴权需求）。
 */
export function buildLookupRequest(
  api: CustomerApiLike | null | undefined,
  keyword: string
): LookupRequest {
  const ep = typeof api?.endpoint === 'string' ? api.endpoint.trim() : '';
  const method: 'GET' | 'POST' = api?.method === 'POST' ? 'POST' : 'GET';
  const kwParam =
    typeof api?.keywordParam === 'string' && api.keywordParam.trim()
      ? api.keywordParam.trim()
      : DEFAULT_KEYWORD_PARAM;
  const kw = typeof keyword === 'string' ? keyword.trim() : '';
  const timeoutMs =
    Number.isFinite(Number(api?.timeoutMs)) && Number(api?.timeoutMs) >= 1000
      ? Math.min(Number(api?.timeoutMs), 60000)
      : DEFAULT_TIMEOUT_MS;

  const extras: [string, string][] = [];
  for (const p of api?.extraParams ?? []) {
    const k = typeof p?.key === 'string' ? p.key.trim() : '';
    if (!k) continue;
    extras.push([k, typeof p?.value === 'string' ? p.value : String(p?.value ?? '')]);
  }

  const headers = headersToObject(api?.headers);

  if (method === 'POST') {
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    const payload: Record<string, string> = { [kwParam]: kw };
    for (const [k, v] of extras) payload[k] = v;
    return {
      url: ep, // POST 不往 URL 上拼参数（避免代理只读 body 时关键字丢失）
      method,
      headers,
      body: JSON.stringify(payload),
      timeoutMs,
    };
  }

  const pairs: [string, string][] = [[kwParam, kw], ...extras];
  return { url: appendQuery(ep, pairs), method, headers, timeoutMs };
}

// ============================================================================
// 五、响应路径解析与候选抽取
// ============================================================================

/**
 * 按路径从对象里取值。
 *
 * 支持：点号分隔（`result.items`）、数组下标（`data.0.items` 或 `data[0].items`）。
 * 空路径 → 返回**根对象本身**（代理直接把数组当响应体时用得上）。
 * 任一段走不到 → 返回 `undefined`（不抛错，调用方无需 try/catch）。
 */
export function pickByPath(obj: unknown, path: string | null | undefined): unknown {
  const raw = typeof path === 'string' ? path.trim() : '';
  if (!raw) return obj;
  const normalized = raw.replace(/\[\s*(\d+)\s*\]/g, '.$1');
  const segs = normalized
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  let cur: unknown = obj;
  for (const seg of segs) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const i = Number(seg);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined;
      cur = cur[i];
      continue;
    }
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** 从对象里按候选键序列取第一个非空字符串 */
function pickString(obj: unknown, keys: readonly string[]): string {
  if (!obj || typeof obj !== 'object') return '';
  const o = obj as Record<string, unknown>;
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    // 个别接口会把名字包成 { text } / { name } 对象
    if (v && typeof v === 'object') {
      const inner = (v as Record<string, unknown>).text ?? (v as Record<string, unknown>).name;
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    }
  }
  return '';
}

/**
 * 归一化公司名 —— **仅用于等值比较**，绝不用于展示或写入。
 *
 * 处理的差异（都是同一家公司的常见书写差异）：
 *   - 全角括号 `（）` → 半角 `()`
 *   - 全角空格、所有空白 → 删除
 *   - 英文大小写 → 统一小写
 *
 * 🔴 刻意**不做**的归一化：删「有限公司」后缀、删「集团」、同义词替换。
 *   那是「同名判定」，不是「等值判定」——「阿里巴巴（中国）有限公司」与
 *   「阿里巴巴集团控股有限公司」是两家不同法人，把它们归一化会直接放脏数据入池。
 */
export function normalizeCompanyName(s: unknown): string {
  if (typeof s !== 'string') return '';
  return s
    .replace(/[\uFF08]/g, '(')
    .replace(/[\uFF09]/g, ')')
    .replace(/[\u3000]/g, ' ')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 抽取选项（名字字段是否显式配置决定要不要兜底，见 DEFAULT_NAME_FIELDS 注释） */
function nameOfItem(item: unknown, nameField: string): string {
  if (typeof item === 'string') return item.trim();
  if (item && typeof item === 'object') {
    return nameField ? pickString(item, [nameField]) : pickString(item, DEFAULT_NAME_FIELDS);
  }
  return '';
}

/**
 * 把「结果数据路径」定位到的节点归一成**可遍历的项数组**。
 *
 * 🔴 为什么必须支持「单个对象」（2026-12-04 修复的真实缺陷）：
 *   天眼查有两大类接口，返回形态**根本不同**：
 *     · **搜索类**（如 816 企业搜索）：`result.items` 是**数组**，一次给多个候选；
 *     · **精确查询类**（如 819 企业基本信息 `ic/baseinfoV3`）：`result` 直接是
 *       **一个公司对象** `{ id, name, creditCode, ... }`，**没有 items**。
 *   旧实现只认数组（`if (!Array.isArray(node)) return []`），于是精确查询类接口
 *   哪怕查询成功、响应里明明有规范公司名，也被判成「0 个候选」——
 *   用户看到的是「未找到匹配的企业」，而实际上是**插件的解析假设错了**。
 *   UI 上还反过来建议他改「结果路径」，可路径怎么改都不对（那里本来就没有数组）。
 *
 * 归一规则（顺序即优先级）：
 *   ① 数组 → 原样返回（搜索类，最常见的多候选形态）；
 *   ② 字符串 → 包成单元素数组（代理可能只返回一个名字）；
 *   ③ 非空对象 → 包成单元素数组（精确查询类，**这是一次有效命中**）；
 *   ④ 其余（undefined / null / 数字 / 布尔 / 空对象）→ 空数组。
 *      ⚠️ 空对象刻意返回空：那通常意味着「api 查了但没这公司」，不该伪造一个
 *      名称为空的候选出来（会让下拉出现空白项）。
 */
function toItemList(node: unknown): unknown[] {
  if (Array.isArray(node)) return node;
  if (typeof node === 'string') return node.trim() ? [node] : [];
  if (node && typeof node === 'object' && Object.keys(node as Record<string, unknown>).length > 0) {
    return [node];
  }
  return [];
}

/**
 * 从响应里抽取公司候选 —— 纯函数，回归测试直接断言去重/裁剪/兜底。
 *
 * 规则：
 *   ① 按 `resultPath` 定位节点（空路径 = 响应根本身），再经 `toItemList` 归一：
 *      **数组**（搜索类）与**单个对象**（精确查询类）都接受；
 *      定位不到可用节点 → 返回 []（有 `diagnoseLookupResponse` 负责说明原因）；
 *   ② 数组项可以是**字符串**（代理直接返回 `["阿里巴巴…"]`）或**对象**；
 *   ③ 名字 trim 后为空 → **丢弃**（留着会让下拉出现空白项，用户选中后写入空值）；
 *   ④ 按 `normalizeCompanyName` 的键**去重、保序**（同一家公司接口返回两条时只留第一条）；
 *   ⑤ 最多 `MAX_CANDIDATES` 条（超出部分截断，`extractCompanyCandidates` 的调用方可用
 *      `countRawItems` 得到原始条数并如实提示）。
 */
export function extractCompanyCandidates(
  payload: unknown,
  opts?: { resultPath?: string | null; nameField?: string | null; codeField?: string | null }
): CompanyCandidate[] {
  const node = pickByPath(payload, opts?.resultPath ?? '');
  const items = toItemList(node);
  if (items.length === 0) return [];
  const nameField = typeof opts?.nameField === 'string' ? opts!.nameField!.trim() : '';
  const codeField = typeof opts?.codeField === 'string' ? opts!.codeField!.trim() : '';

  const out: CompanyCandidate[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const name = nameOfItem(item, nameField);
    if (!name) continue;
    const key = normalizeCompanyName(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const code =
      codeField && item && typeof item === 'object'
        ? pickString(item, [codeField])
        : item && typeof item === 'object'
          ? pickString(item, DEFAULT_CODE_FIELDS)
          : '';
    out.push(code ? { name, code } : { name });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/**
 * 统计「原始结果条数」（截断提示用）。
 * 与 `extractCompanyCandidates` 走**同一个** `resultPath` 与 `toItemList`，
 * 保证两个数字同源 —— 否则会出现「说返回 1 条、却解析出 0 个候选」的自相矛盾。
 */
export function countRawItems(
  payload: unknown,
  opts?: { resultPath?: string | null }
): number {
  const node = pickByPath(payload, opts?.resultPath ?? '');
  return toItemList(node).length;
}

/**
 * 自动探测「数组在响应的哪个路径下」 —— 供配置端「测试连接」给出建议路径。
 *
 * 🔴 为什么值得做：配置者往往不记得自己的代理包了几层（`result.items` / `data.list` /
 *   直接是数组）。与其让他反复猜、反复改配置，不如探一层并**明确告诉他路径是什么**。
 *   探测范围仅限前 `maxDepth` 层，避免在超大响应上遍历开销失控。
 *
 * 🔴 为什么必须**跳过标量**（2026-12-04 修复）：
 *   精确查询类接口（如天眼查 819 `ic/baseinfoV3`）的响应里常有 `historyNameList: []`
 *   （曾用名列表，通常是空数组）。旧实现会一头钻进去把它当成「你要的结果数组」，
 *   于是「测试连接」给出**自相矛盾**的建议：
 *     「已自动探测到数组位于 historyNameList，请把结果路径改为 historyNameList」
 *   而那个数组里根本不是企业列表 —— 配置者照着改，只会更错。
 *   故：数组里若没有任何对象/字符串项，就不算有效结果容器，继续找。
 *
 * @returns 形如 `result.items` 的路径；探不到时返回 `''`
 */
export function findArrayPath(payload: unknown, maxDepth = 3): string {
  const walk = (node: unknown, path: string, depth: number): string => {
    if (Array.isArray(node)) {
      // 空数组或全是标量的数组 → 不是「企业列表」容器，别拿它误导配置者
      return node.some((x) => x !== null && (typeof x === 'object' || typeof x === 'string'))
        ? path
        : '';
    }
    if (depth >= maxDepth) return '';
    if (!node || typeof node !== 'object') return '';
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      // 跳过错误码/原因这类标量键所在的层级噪声没什么意义，直接顺序探测即可
      const found = walk(v, path ? `${path}.${k}` : k, depth + 1);
      if (found) return found;
    }
    return '';
  };
  return walk(payload, '', 0);
}

// ============================================================================
// 六、业务错误码与响应诊断
// ============================================================================

/** 读取响应里的业务错误码（原样返回，便于日志与界面对照） */
export function readApiErrorCode(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const o = payload as Record<string, unknown>;
  for (const k of ERROR_CODE_KEYS) {
    if (o[k] !== undefined && o[k] !== null) return o[k];
  }
  return undefined;
}

/** 读取响应里的错误原因文案 */
export function readApiErrorReason(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const o = payload as Record<string, unknown>;
  for (const k of ERROR_REASON_KEYS) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * 错误码是否表示「成功」。
 * 兼容 `0` / `'0'` / undefined（有些代理直接返回数组，不带错误码 → 视为成功）。
 */
export function isApiCodeOk(code: unknown): boolean {
  if (code === undefined || code === null) return true;
  if (code === 0 || code === '0') return true;
  return false;
}

/**
 * ★ 天眼查 816（企业搜索）的**全套官方错误码**（唯一权威来源，别处一律引用这里）。
 *
 * 🔴 为什么必须逐一按官方文档抄，而不是「按字面猜」：
 *   本文件早期版本凭印象写成「300003=余额不足、300006=参数错误」——**全部错位**。
 *   这类错误的代价不对称：用户看到「余额不足」会去充值，实际是「账号过期」，
 *   充了钱照样用不了，然后不再相信插件的任何提示。
 *   官方文档（https://www.tianyancha.com/data/api/816 → 错误代码表）原文：
 *     0      请求成功
 *     300000 经查无结果
 *     300001 请求失败
 *     300002 账号失效
 *     300003 账号过期
 *     300004 访问频率过快
 *     300005 无权限访问此api
 *     300006 余额不足
 *     300007 剩余次数不足
 *     300008 缺少必要参数
 *     300009 账号信息有误
 *     300010 URL不存在
 *     300011 此IP无权限访问此api
 *     300012 报告生成中
 */
export const TIANYANCHA_ERROR_CODES: Readonly<Record<string, string>> = {
  '300000': '经查无结果',
  '300001': '请求失败',
  '300002': '账号失效',
  '300003': '账号过期',
  '300004': '访问频率过快',
  '300005': '无权限访问此api',
  '300006': '余额不足',
  '300007': '剩余次数不足',
  '300008': '缺少必要参数',
  '300009': '账号信息有误',
  '300010': 'URL不存在',
  '300011': '此IP无权限访问此api',
  '300012': '报告生成中',
};

/**
 * 「本次查询成功执行、只是没有匹配企业」的错误码集合。
 *
 * 🔴 必须与真正的故障严格区分：它应当显示「未找到匹配」这类**中性/空态**文案，
 *   绝不能弹红色故障框 —— 否则用户会以为系统坏了。
 *   300000（经查无结果）：官方语义即「查了，确实没有」。
 *   300012（报告生成中）：天眼查部分接口是异步出报告，此处**不当作失败**，
 *   让填表人继续等下一次查询，而不是看到一个吓人的红框。
 */
export const NO_RESULT_CODES: readonly string[] = ['300000', '300012'];

/** 该错误码是否表示「查询成功但没有匹配结果」（而非故障） */
export function isNoResultCode(code: unknown): boolean {
  return NO_RESULT_CODES.includes(String(code ?? '').trim());
}

/**
 * 把业务错误码翻成「结论 + 处置」。
 *
 * ⚠️ 与 `isNoResultCode` 的分工：本函数只负责**文案**；「算不算空结果」由
 *   `isNoResultCode` 单点判定，避免两处各写一套 NO_RESULT 名单而漂移。
 *   `noResult` 字段直接复用它，保证文案与判定同源。
 */
export function describeApiErrorCode(
  code: unknown,
  reason?: string
): { title: string; action: string; noResult: boolean } {
  const s = String(code ?? '').trim();
  const detail = typeof reason === 'string' && reason.trim() ? `（接口返回：${reason.trim()}）` : '';
  const noResult = isNoResultCode(s);
  switch (s) {
    case '300000':
      return { title: '接口查询成功，但没有匹配的企业', action: detail, noResult };
    case '300001':
      return {
        title: '企业库返回「请求失败」（不是没查到，是这次请求本身没成功）',
        action: '请稍后重试；若持续出现，请联系表单配置者查看自建代理的服务端日志。' + detail,
        noResult,
      };
    case '300002':
      return {
        title: '企业库账号已失效（凭证需要更换）',
        action:
          '请联系表单配置者核对企业库账号状态并更新凭证（AK / token）—— 不是余额问题，充钱无效。' +
          detail,
        noResult,
      };
    case '300003':
      return {
        title: '企业库账号已过期（凭证需要续期）',
        action: '请联系表单配置者续期企业库账号后更新凭证 —— 与余额无关，充钱无效。' + detail,
        noResult,
      };
    case '300004':
      return {
        title: '调用频率过快，接口暂时限流',
        action: '请稍等几秒再试（输入关键字时不必每敲一个字都查询，可放慢录入速度）。' + detail,
        noResult,
      };
    case '300005':
      return {
        title: '当前企业库账号**没有开通**这个接口的权限',
        action:
          '请联系表单配置者在其企业库账号中开通「企业搜索」接口（该项按接口单独授权）。' + detail,
        noResult,
      };
    case '300006':
      return {
        title: '企业库账号余额不足',
        action: '请联系表单配置者为该企业库账号充值后重试。' + detail,
        noResult,
      };
    case '300007':
      return {
        title: '企业库账号的剩余调用次数不足',
        action: '请联系表单配置者购买/追加调用次数（与账户余额是两回事）。' + detail,
        noResult,
      };
    case '300008':
      return {
        title: '接口缺少必要参数（关键字没送到企业库）',
        action:
          '请联系表单配置者检查接口配置：关键字参数名与自建代理的约定是否一致（天眼查 816 为 word，代理侧通常为 keyword）。' +
          detail,
        noResult,
      };
    case '300009':
      return {
        title: '企业库账号信息有误（凭证可能抄错或有空格）',
        action: '请联系表单配置者重新核对并粘贴凭证，注意不要带多余空格。' + detail,
        noResult,
      };
    case '300010':
      return {
        title: '企业库接口地址不存在（URL 写错或接口已下线）',
        action:
          '请联系表单配置者核对自建代理里配置的上游地址：816 为 http://open.api.tianyancha.com/services/open/search/2.0 。' +
          detail,
        noResult,
      };
    case '300011':
      return {
        title: '企业库不允许当前出口 IP 访问（IP 白名单未放行）',
        action:
          '请联系表单配置者把自建代理所在的服务器 IP 加入企业库账号的白名单。' + detail,
        noResult,
      };
    case '300012':
      return {
        title: '企业库正在生成结果（报告类接口的异步态，稍后重试即可）',
        action: '请稍候几秒后重新查询。' + detail,
        noResult,
      };
    default:
      return {
        title: `外部接口返回失败（错误码 ${s}）`,
        action: '请联系表单配置者检查自建代理与企业库账号状态。' + detail,
        noResult,
      };
  }
}

/** 响应诊断结论（供配置端「测试连接」逐条展示） */
export interface LookupDiagnosis {
  ok: boolean;
  /** 业务错误码（如天眼查的 300000） */
  errorCode?: unknown;
  errorReason: string;
  /** 实际取到数组的路径（等于配置的 resultPath，或自动探测结果） */
  containerPath: string;
  /** 该路径是否为自动探测所得（true = 与配置不符，建议改配置） */
  pathDetected: boolean;
  /** 原始结果条数 */
  rawCount: number;
  /** 去重裁剪后的候选 */
  candidates: CompanyCandidate[];
  /** 一句话结论 */
  message: string;
}

/**
 * 诊断一次查询响应 —— 纯函数，配置端「测试连接」按钮的核心。
 *
 * 它要回答配置者最关心的四个问题：
 *   ① 接口通不通（HTTP 层）—— 由请求层先判，这里只管拿到 payload 之后；
 *   ② 业务上成功了吗（error_code）；
 *   ③ 数组在哪个路径下（配置的 resultPath 对不对）；
 *   ④ 抽出来几条、长什么样（候选是否正确）。
 */
export function diagnoseLookupResponse(
  payload: unknown,
  opts?: { resultPath?: string | null; nameField?: string | null; codeField?: string | null }
): LookupDiagnosis {
  const code = readApiErrorCode(payload);
  const reason = readApiErrorReason(payload);
  if (!isApiCodeOk(code)) {
    // 300000「无结果」在诊断语义上算「接口是通的」，但结论要如实说清没查到
    const d = describeApiErrorCode(code, reason);
    return {
      ok: false,
      errorCode: code,
      errorReason: reason,
      containerPath: '',
      pathDetected: false,
      rawCount: 0,
      candidates: [],
      message: `${d.title}${d.action ? `。${d.action}` : ''}`,
    };
  }

  const configured = typeof opts?.resultPath === 'string' ? opts!.resultPath!.trim() : '';
  const node = pickByPath(payload, configured);
  /**
   * ★ 数组（搜索类）与**单个对象**（精确查询类，如天眼查 819 baseinfoV3）都算命中。
   *
   * 🔴 旧实现只判 `Array.isArray`，于是精确查询类接口即使查到了公司，
   *   也会掉进下面的「自动探测」分支，给出「请把结果路径改为 xxx」的错误建议 ——
   *   而那里本来就没有数组，路径怎么改都不对。这是造成「明明查到了却报没找到」的真因。
   */
  const items = toItemList(node);
  if (items.length > 0) {
    const candidates = extractCompanyCandidates(payload, opts);
    const rawCount = countRawItems(payload, opts);
    const where = configured || '(响应根)';
    const shapeHint = Array.isArray(node) ? '' : '（该接口返回单个公司对象，已按 1 条处理）';
    return {
      ok: true,
      errorCode: code,
      errorReason: reason,
      containerPath: where,
      pathDetected: false,
      rawCount,
      candidates,
      message: candidates.length
        ? `读取成功：在「${where}」下取到 ${rawCount} 条${shapeHint}，解析出 ${candidates.length} 个候选`
        : `读取成功，但${rawCount ? `${rawCount} 条记录里没有解析出任何公司名` : '结果为空'}。` +
          `请检查「企业名称字段名」是否为 ${opts?.nameField || 'name'}（当前响应该键的值为 ${
            rawCount ? JSON.stringify(pickByPath(node, Array.isArray(node) ? `0.${opts?.nameField || 'name'}` : (opts?.nameField || 'name'))) : '—'
          }）`,
    };
  }

  // 配置的路径取不到可用节点 → 自动探测并给建议
  const detected = findArrayPath(payload);
  if (detected) {
    const candidates = extractCompanyCandidates(payload, { ...opts, resultPath: detected });
    const rawCount = countRawItems(payload, { resultPath: detected });
    return {
      ok: true,
      errorCode: code,
      errorReason: reason,
      containerPath: detected,
      pathDetected: true,
      rawCount,
      candidates,
      message:
        `接口是通的，但按当前配置的路径「${configured || '(响应根)'}」取不到结果。` +
        `已自动探测到结果位于「${detected}」，请把「结果数据路径」改为 ${detected}。` +
        `（该路径下共 ${rawCount} 条，解析出 ${candidates.length} 个候选）`,
    };
  }

  const topKeys =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? Object.keys(payload as Record<string, unknown>).slice(0, 12).join('、')
      : typeof payload;
  /**
   * ★ 这里必须同时提示「精确查询类」的写法（2026-12-04）。
   *
   * 旧文案只说「没找到结果数组 / 请确认代理返回的是企业列表」，会让用天眼查 819
   * （baseinfoV3，返回单个公司对象）的配置者以为**这个接口不适用**，
   * 而不是意识到「路径应填 result、不要再加 .items」。措辞要给出两条出路。
   */
  return {
    ok: false,
    errorCode: code,
    errorReason: reason,
    containerPath: '',
    pathDetected: false,
    rawCount: 0,
    candidates: [],
    message:
      `接口有响应，但按当前路径「${configured || '(响应根)'}」取不到公司信息，` +
      `响应顶层字段为：${topKeys}。` +
      `两种接口写法不同：**搜索类**返回多个候选 → 路径填「result.items」；` +
      `**精确查询类**（如企业基本信息 baseinfoV3）只返回一个公司对象 → 路径填「result」。` +
      `请按你的接口实际结构填写。`,
  };
}

// ============================================================================
// 七、网络 / HTTP 错误分类
// ============================================================================

export type LookupErrorKind =
  | 'config'
  | 'timeout'
  | 'cors'
  | 'http'
  | 'api'
  | 'json'
  | 'network'
  | 'unknown';

export interface LookupErrorInfo {
  kind: LookupErrorKind;
  title: string;
  action: string;
}

/**
 * 把请求层抛出的异常翻成「可操作的结论」 —— 纯函数。
 *
 * 🔴 为什么必须单列（本项目 permError.ts 的同类教训）：
 *   浏览器对 **CORS 失败**、**CSP 拦截**、**断网**、**DNS 失败** 全都只给一句
 *   无差别的 `TypeError: Failed to fetch` —— 如果直接把这句丢给用户，
 *   他会反复点重试；而真正的原因（代理没配 CORS 头 / 飞书沙箱拦了外呼 / 地址写错）
 *   处置方式完全不同。所以这里按 kind 列出**互斥的几种可能**，并给出各自的排查动作。
 *
 * @param e       捕获到的异常
 * @param httpStatus 若请求层已拿到 HTTP 状态码（非 2xx 时会走到这里）
 * @param opts.endpoint 接口地址（用于提示里带上域名，方便用户核对）
 */
export function classifyLookupError(
  e: unknown,
  httpStatus?: number | null,
  opts?: { endpoint?: string }
): LookupErrorInfo {
  const host = (() => {
    const ep = typeof opts?.endpoint === 'string' ? opts.endpoint : '';
    const m = /^https?:\/\/([^/?#]+)/i.exec(ep.trim());
    return m ? m[1] : '';
  })();

  if (typeof httpStatus === 'number' && httpStatus > 0 && (httpStatus < 200 || httpStatus >= 300)) {
    if (httpStatus === 401 || httpStatus === 403) {
      return {
        kind: 'http',
        title: `外部接口拒绝访问（HTTP ${httpStatus}）`,
        action:
          '通常是代理侧的鉴权信息不正确或已过期。请让表单配置者检查「请求头」里的 token / AK，' +
          '以及代理本身是否允许当前来源访问。',
      };
    }
    if (httpStatus === 404) {
      return {
        kind: 'http',
        title: '接口地址不存在（HTTP 404）',
        action: `请让表单配置者核对「接口地址」是否写对${host ? `（当前指向 ${host}）` : ''}。`,
      };
    }
    if (httpStatus >= 500) {
      return {
        kind: 'http',
        title: `外部接口服务端出错（HTTP ${httpStatus}）`,
        action: '请稍后重试；若持续出现，请让配置者查看自建代理与企业库服务端的日志。',
      };
    }
    return {
      kind: 'http',
      title: `外部接口返回异常状态（HTTP ${httpStatus}）`,
      action: '请稍后重试；若持续出现，请让配置者检查代理服务的转发配置。',
    };
  }

  const err = e as { name?: string; message?: string } | null | undefined;
  const name = String(err?.name ?? '');
  const msg = String(err?.message ?? e ?? '');
  const lower = msg.toLowerCase();

  if (name === 'AbortError' || /abort/i.test(lower)) {
    return {
      kind: 'timeout',
      title: '查询超时',
      action:
        '外部接口在限定时间内没有响应。请稍后重试；若持续超时，请让配置者检查代理服务的响应速度，' +
        '或适当调大该接口的「超时时间」。',
    };
  }

  if (name === 'TypeError' || /failed to fetch|networkerror|load failed|network request failed/i.test(lower)) {
    /**
     * 🔴 Anycross 端点要**先单独讲**：它的处置方式与自建代理完全不同。
     *   都按「自建代理」提示会让用户跑去部署一个根本不需要的代理 ——
     *   实际上该做的只是在飞书集成平台的工作流里补一条响应头。
     *   实测（2026-12-07）：该回调地址默认不返回 Access-Control-Allow-Origin，
     *   浏览器必拦；这是**最可能**的失败原因，故排在第一位陈述。
     */
    if (isAnycrossEndpoint(opts?.endpoint)) {
      return {
        kind: 'cors',
        title: '无法连接飞书集成平台回调地址（请求被浏览器拦下）',
        action:
          `该地址是**飞书集成平台（Anycross）**的工作流回调地址。最常见的原因是工作流` +
          `**没有返回跨域响应头** —— 浏览器会直接拦下请求（且该请求**不会出现在 Network 面板里**）。` +
          `请在集成平台里打开这个工作流：给「**同步回调**」节点补一条响应头 ` +
          `\`Access-Control-Allow-Origin\`（值填 \`*\` 或飞书域名），保存后**重新发布**工作流；` +
          `同时确认工作流处于「已发布」状态。` +
          `若补过头仍连不上，再按顺序排查：① 工作流是否被停用；② 地址是否已变更` +
          `（集成平台重建工作流会换地址，需重新点「填入天眼查（Anycross）」）；` +
          `③ 飞书插件沙箱是否放行了 open.feishu.cn。`,
      };
    }
    return {
      kind: 'cors',
      title: '无法连接外部接口（请求被浏览器拦下，或网络不可达）',
      action:
        `同一个报错对应三种原因，按以下顺序排查：` +
        `① 代理未正确返回 CORS 头 —— 必须用 \`Access-Control-Allow-Origin\` 按请求来源精确回填（不能用 \`*\`），` +
        `并正确处理 OPTIONS 预检；` +
        `② 飞书插件沙箱的外呼白名单未放行该域名；` +
        `③ 接口地址写错或服务未启动${host ? `（当前指向 ${host}）` : ''}。` +
        `⚠️ 被浏览器拦下的请求**不会出现在 Network 面板里**，控制台通常有 ` +
        `\`Refused to connect ... violates ... connect-src\` 或 CORS 字样。`,
    };
  }

  if (/json|unexpected token|parse/i.test(lower)) {
    return {
      kind: 'json',
      title: '外部接口返回的内容不是合法 JSON',
      action:
        '代理可能返回了 HTML 错误页（如网关 502 页面）或纯文本。请让配置者确认代理返回的是 JSON。',
    };
  }

  return {
    kind: 'unknown',
    title: '查询外部接口失败',
    action: msg ? `错误信息：${msg}` : '请稍后重试；若持续失败，请联系表单配置者检查接口配置。',
  };
}

// ============================================================================
// 八、触发时机与防脏数据判定
// ============================================================================

/** 至少输入几个字符才发起查询（缺省 2，合法区间 1~10） */
export function resolveMinChars(minChars?: number | null): number {
  const n = Number(minChars);
  if (!Number.isFinite(n)) return DEFAULT_MIN_CHARS;
  return Math.min(10, Math.max(1, Math.trunc(n)));
}

/**
 * 当前关键字是否**值得发一次查询**。
 *
 * 🔴 为什么要拦：每敲一个字就打接口，既烧配额（企业库按次计费）也会触发
 *   飞书「单 block 最大并发 5 个请求」的限制，把真正的查询挤掉。
 *   加上防抖后，这里的 minChars 是第二道闸。
 */
export function shouldLookup(keyword: unknown, minChars?: number | null): boolean {
  const k = typeof keyword === 'string' ? keyword.trim() : '';
  return k.length >= resolveMinChars(minChars);
}

/**
 * 判定「字段当前的值能否被接受」 —— **防脏数据的最后一道闸**，纯函数。
 *
 * 🔴 为什么判定要依赖 `confirmed` 而不是「值是否在候选列表里」：
 *   候选列表是**易失的**（下拉收起、重新搜索、切换记录后都会清空）。
 *   若用「值 ∈ candidates」判，用户选好之后一失焦/一提交，candidates 可能已经空了，
 *   就会把**合法值误判为脏数据**并清空 —— 那比放脏数据更糟（用户会以为系统在吃数据）。
 *   因此组件在用户「选定候选」的那一刻把原文快照进 `confirmed`，之后只比快照。
 *
 * 三种接受情形：
 *   ① 值为空 → 接受（空值另有必填校验负责，不属于「脏数据」）；
 *   ② 值 === 已确认的规范名 → 接受（用户确实从候选里选过）；
 *   ③ `allowFreeText === true` → 接受（配置者明确允许手打，如查不到的小微客户）。
 * 其余一律拒绝，调用方应**清空该值并提示**（`noMatchHint`）。
 */
export function judgeLookupValue(input: {
  value: unknown;
  /** 用户从候选中确认过的规范名（组件快照） */
  confirmed?: string | null;
  allowFreeText?: boolean;
}): { accepted: boolean; reason: 'empty' | 'confirmed' | 'free-allowed' | 'unconfirmed' } {
  const v = typeof input.value === 'string' ? input.value.trim() : '';
  if (!v) return { accepted: true, reason: 'empty' };
  const c = typeof input.confirmed === 'string' ? input.confirmed.trim() : '';
  if (c && normalizeCompanyName(c) === normalizeCompanyName(v)) {
    return { accepted: true, reason: 'confirmed' };
  }
  if (input.allowFreeText === true) return { accepted: true, reason: 'free-allowed' };
  return { accepted: false, reason: 'unconfirmed' };
}

/**
 * 值是否**等于某个已知候选**（用于「失焦即时反馈」）。
 * 与 `judgeLookupValue` 分工：这个是**提示性**判定（候选还在内存时给用户即时反馈），
 * 那个是**决定性**判定（提交/失焦时定生死，不依赖候选列表）。
 */
export function matchesCandidate(
  value: unknown,
  candidates: Array<CompanyCandidate | null | undefined> | null | undefined
): boolean {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return false;
  const n = normalizeCompanyName(v);
  return (candidates ?? []).some((c) => !!c && normalizeCompanyName(c.name) === n);
}

// ============================================================================
// 九、文案生成（纯函数，供回归测试真实调用）
// ============================================================================

/**
 * 输入器下方的状态文案。
 *
 * 🔴 抽成纯函数的原因（与 `optionError.buildRefFooterText` 同一教训）：
 *   这类文案最容易出现「把失败说成成功」的误导（例如查询失败却写「未找到匹配」），
 *   而内联三元表达式无法被回归测试真实调用验证。所以一律抽出来断言。
 */
export function buildLookupFooterText(input: {
  searching: boolean;
  hasError: boolean;
  /** 至少几个字才查询（用于未达阈值时的提示） */
  minChars: number;
  /** 已输入字数（trim 后） */
  typedLength: number;
  /** 是否已经发起过至少一次查询 */
  queried: boolean;
  candidateCount: number;
  /** 原始结果条数（> candidateCount 说明被裁剪过） */
  rawCount?: number;
  /** 值是否已确认（用户从候选选定） */
  confirmed?: boolean;
  /** 是否允许自由录入 */
  allowFreeText?: boolean;
}): string {
  if (input.searching) return '正在查询企业库…';
  if (input.hasError) return '⚠️ 查询失败（这不等于「没有匹配的企业」）—— 请看上方说明';
  if (!input.queried) {
    return input.typedLength >= input.minChars
      ? '按回车或稍候即可查询'
      : `输入至少 ${input.minChars} 个字后自动查询规范公司名`;
  }
  if (input.candidateCount === 0) {
    return input.allowFreeText
      ? '未找到匹配的企业，可直接手工录入名称（已允许自由录入）'
      : '未找到匹配的企业，请换个关键字；名称必须从候选列表中选择';
  }
  const extra =
    typeof input.rawCount === 'number' && input.rawCount > input.candidateCount
      ? `（接口返回 ${input.rawCount} 条，仅展示前 ${input.candidateCount} 条）`
      : '';
  const tail = input.confirmed ? ' · 已选定' : ' · 请点击选择规范全称';
  return `找到 ${input.candidateCount} 个候选${extra}${tail}`;
}

/** 下拉空态文案（同样必须区分「查了没结果」与「查失败」） */
export function buildLookupEmptyContent(input: {
  searching: boolean;
  hasError: boolean;
  typedLength: number;
  minChars: number;
  queried: boolean;
  allowFreeText?: boolean;
}): string {
  if (input.searching) return '正在查询…';
  if (input.hasError) return '查询失败，详见上方说明';
  if (input.typedLength < input.minChars) return `请输入至少 ${input.minChars} 个字`;
  if (!input.queried) return '正在准备查询…';
  return input.allowFreeText
    ? '未找到匹配的企业（可直接手工录入）'
    : '未找到匹配的企业，请换个关键字或核对公司全称';
}

/** 未选定就离开时的提示文案（allowFreeText=false 时清空并显示） */
export function buildUnconfirmedHint(custom?: string | null): string {
  const c = typeof custom === 'string' ? custom.trim() : '';
  if (c) return c;
  return '该字段要求从候选列表中选择规范公司全称，已清空未确认的内容 —— 请重新搜索并点击候选项';
}

/** 查不到候选时的提示文案（配置者可自定义） */
export function buildNoMatchHint(custom?: string | null): string {
  const c = typeof custom === 'string' ? custom.trim() : '';
  if (c) return c;
  return '未找到匹配的企业。请尝试用更完整的公司名关键字，或联系配置者确认接口是否可用';
}

// ============================================================================
// 十三、客户档案库判重（外部查重）
// ============================================================================

/** 结论字段「为真」的字面集合（大小写不敏感） */
const TRUTHY_WORDS: readonly string[] = ['true', 'y', 'yes', '1', '是', '有', '重复', '存在', '已存在'];
/** 结论字段「为假」的字面集合（大小写不敏感） */
const FALSY_WORDS: readonly string[] = ['false', 'n', 'no', '0', '否', '无', '不重复', '不存在', '不存在此客户'];

/**
 * 把判重结论的**原始值**归一成三态布尔。
 *
 * 🔴 为什么必须归一出独立的 `'unknown'` 而不是 `Boolean(v)`：
 *   结论字段可能压根没取到（路径配错 / 接口改版）。若用 `Boolean(undefined) === false`
 *   交给 `duplicateWhen: 'falsy'` 去解释，就会得到「重复」—— 一个配错的路径会把
 *   **全部新客户判成重复、业务当场停摆**；反过来配成 `'truthy'` 则**全部放行**。
 *   两种都是灾难。所以「取不到」必须单独成一态，由调用方当作「无法校验」处理。
 *
 * 支持的取值形态：
 *   - 布尔：`true` / `false`
 *   - 数字：`1` / `0`（其余数字按真值处理：非 0 为真）
 *   - 字符串：`'true'/'false'/'1'/'0'/'y'/'n'/'yes'/'no'/'是'/'否'`（大小写与首尾空白不敏感）
 *   - 空字符串 / `null` / `undefined` / `NaN` → `'unknown'`
 *   - 对象 / 数组 → `'unknown'`（判重结论不该是结构体，取不到就如实说不知道）
 */
export function toTriBool(v: unknown): 'true' | 'false' | 'unknown' {
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v === null || v === undefined) return 'unknown';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 'unknown';
    return v === 0 ? 'false' : 'true';
  }
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (!s) return 'unknown';
    if (TRUTHY_WORDS.includes(s)) return 'true';
    if (FALSY_WORDS.includes(s)) return 'false';
    return 'unknown';
  }
  return 'unknown';
}

/**
 * 判重契约是否**完整可用**（纯函数，配置端与提交链路共用）。
 *
 * 完整 = 接口开了判重 + 结论路径非空 + 明确了「哪种值代表重复」。
 * 🔴 不完整时调用方必须按「无法校验」处理并**阻止提交**，
 *   绝不能退化成「不重复」放行 —— 那等于用户以为开了校验、实际什么都没查。
 */
export function isDupContractReady(
  api: CustomerApiLike | null | undefined
): boolean {
  const c = api?.dupCheck;
  if (!c || c.enabled !== true) return false;
  if (!String(c.resultPath ?? '').trim()) return false;
  if (c.duplicateWhen !== 'truthy' && c.duplicateWhen !== 'falsy') return false;
  return true;
}

/** 判重结论（三分：重复 / 不重复 / 无法判定 —— 三者处置完全不同） */
export type DupVerdict = 'dup' | 'clear' | 'unknown';

/**
 * ★ 判重接口 id 的**唯一定义源**：判重接口优先，回落搜索接口。
 *
 * 🔴🔴 为什么必须抽成一处导出的纯函数（2026-12-07）：
 *   「这个字段判重时该用哪个接口」现在有**三个**调用点 ——
 *     ① 提交链路收集目标（`uniqueCheck.collectLibraryDupTargets`，主表与子表两处循环）；
 *     ② **选中即查**（`CustomerLookupInput` 在用户选定候选后立刻请求）；
 *     ③ 配置面板显示「判重将使用哪个接口」（`CustomerLookupEditor`）。
 *   三者若各写一份 `dupApiId ?? apiId`，将来改口径（例如「判重接口必须显式指定」）
 *   极易只改一两处，表现为「弹窗显示 A、实际请求 B」——本项目反复踩过这个坑。
 *
 * 🔴 用 trim 感知的取值而不是裸 `??`：`??` 只在 null/undefined 时回落，
 *   而配置面板的**本地编辑态**用空串 `''` 表示「还没选」。空串与空白串都按「未指定」
 *   处理，才能让「编辑态」与「已落盘配置」走同一套判断。
 *
 * 🔴 两者都为空 → 返回 `undefined`（保持「由 resolveCustomerApi 按『只有一个接口』
 *   的缺省语义回落到第一个」的存量行为，零破坏）。
 */
export function dupApiIdOf(
  cfg:
    | { dupApiId?: string | null; apiId?: string | null }
    | null
    | undefined
): string | undefined {
  const dup = typeof cfg?.dupApiId === 'string' ? cfg.dupApiId.trim() : '';
  if (dup) return dup;
  const search = typeof cfg?.apiId === 'string' ? cfg.apiId.trim() : '';
  return search || undefined;
}

/**
 * ★ 「选中即查」命中重复时的固定建议（用户原话，2026-12-07）。
 *
 * 🔴 为什么是「建议查看/补充已有资料」而不是「拦住不让填」：
 *   用户明确要求「保留并标红」—— 因为命中重复**不代表这次录入一定是错的**：
 *   业务上可能正是要给这个客户补一条本表的记录（本表与档案库不是同一张表）。
 *   所以这里只提示、不阻断；真正的硬拦放在**提交时**的兜底闸门上。
 */
export const DUP_PICK_ADVICE = '为避免重复建档，建议直接查看或补充该客户资料';

export interface DupJudgement {
  verdict: DupVerdict;
  /** 从响应里实际取到的原始结论值（供配置端「测试判重」展示，排查取值方向） */
  raw: unknown;
  /** 面向用户的一句话说明（仅在无法判定或重复时非空） */
  message: string;
}

/**
 * 从一次判重响应里得出结论 —— **纯函数**，配置端测试与提交链路共用同一条链路。
 *
 * @param payload 响应体（已解析的 JSON）
 * @param contract 接口上的判重契约
 *
 * 判定：
 *   - 契约不完整 → `unknown`（并说明缺什么）
 *   - 按 `resultPath` 取不到值 / 取到无法解释的值 → `unknown`
 *   - 归一后与 `duplicateWhen` 一致 → `dup`
 *   - 归一后与 `duplicateWhen` 相反 → `clear`
 */
export function judgeDupPayload(
  payload: unknown,
  contract: CustomerDupContractLike | null | undefined
): DupJudgement {
  const path = typeof contract?.resultPath === 'string' ? contract.resultPath.trim() : '';
  const when = contract?.duplicateWhen;
  if (contract?.enabled !== true) {
    return { verdict: 'unknown', raw: undefined, message: '该接口未启用判重能力。' };
  }
  if (!path) {
    return {
      verdict: 'unknown',
      raw: undefined,
      message: '未配置「判重结论字段路径」，无法判断客户是否已存在。',
    };
  }
  if (when !== 'truthy' && when !== 'falsy') {
    return {
      verdict: 'unknown',
      raw: undefined,
      message: '未指定「哪种取值代表重复」，无法判断客户是否已存在。',
    };
  }
  const raw = pickByPath(payload, path);
  const tri = toTriBool(raw);
  if (tri === 'unknown') {
    return {
      verdict: 'unknown',
      raw,
      message:
        raw === undefined
          ? `响应里按路径「${path}」取不到判重结论字段（接口可能改了结构，或路径写错）。`
          : `判重结论字段「${path}」的值是「${String(raw)}」，无法解释成「是 / 否」。`,
    };
  }
  const isDup = (when === 'truthy' && tri === 'true') || (when === 'falsy' && tri === 'false');
  return {
    verdict: isDup ? 'dup' : 'clear',
    raw,
    message: isDup ? dupMessageOf(contract) : '',
  };
}

/** 重复时的提示框正文（配置者可自定义，缺省「此客户已存在」） */
export function dupMessageOf(contract: CustomerDupContractLike | null | undefined): string {
  const m = typeof contract?.message === 'string' ? contract.message.trim() : '';
  return m || '此客户已存在';
}

/**
 * 判重契约配置是否**自相矛盾/易错**（供配置端给 warning，不做拦截）。
 * 返回 null 表示没问题。
 */
export function describeDupContractRisk(
  contract: CustomerDupContractLike | null | undefined
): string | null {
  if (!contract || contract.enabled !== true) return null;
  if (!String(contract.resultPath ?? '').trim()) {
    return '尚未填写「判重结论字段路径」，开启后提交会被判为「无法校验」而阻止写入。';
  }
  if (contract.duplicateWhen !== 'truthy' && contract.duplicateWhen !== 'falsy') {
    return '尚未指定「哪种取值代表重复」，开启后提交会被判为「无法校验」而阻止写入。';
  }
  return null;
}
