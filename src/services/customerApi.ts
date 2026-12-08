/**
 * 「客户档案录入」的**请求层**：实际发起对自建代理的 HTTP 调用。
 *
 * 🔴 本文件是全仓**唯一**允许出现 `fetch` 的地方（此前 src/ 零网络调用）。
 *   之所以集中到一处而不是散在组件里：请求策略（超时、取消、去重、缓存、
 *   错误分类）必须在所有字段之间**一致**，散开写必然各写一套、互相矛盾。
 *
 * 🔴 架构前提（与 utils/customerLookup.ts 顶部注释同源，此处再强调一次）：
 *   飞书插件是纯前端 iframe，无后端。天眼查这类企业库需密钥且不开 CORS，
 *   浏览器直连必然失败。因此 endpoint 一律是**配置者自建代理**：
 *      插件 → 代理（持密钥、配 CORS）→ 企业库
 *   本层只负责「把请求发对、把响应读回来、把失败讲清楚」。
 *
 * 🔴 三条必须守住的边界：
 *   ① **失败绝不伪装成空结果**。`queryCompanyCandidates` 返回的对象里
 *      `error` 与 `candidates: []` 是互斥的两种事实：前者是「读不到」，
 *      后者是「读到了，确实没有」。组件据此决定显示错误框还是「未找到匹配」。
 *      本项目在引用选项功能上正是踩过「把失败说成 0 个选项」的坑。
 *   ② **只缓存成功事实**。缓存里只放「查询成功」的结果（含空数组 —— 空是成功的事实），
 *      失败一律不入缓存，下次自动重试；否则一次抖动会让该关键字整个会话查不到。
 *      同理，**不缓存「未找到」超过很短时间**：企业库数据会变，用户可能刚录完就查。
 *   ③ **并发不叠加**。同一 (接口 + 关键字) 的进行中请求复用同一个 Promise；
 *      关键字变化时后者主动取消前者（AbortController），避免飞书
 *      「单 block 最大 5 并发」被无意义的重叠请求吃满。
 */
import {
  buildLookupRequest,
  extractCompanyCandidates,
  countRawItems,
  pickByPath,
  readApiErrorCode,
  readApiErrorReason,
  isApiCodeOk,
  isNoResultCode,
  describeApiErrorCode,
  classifyLookupError,
  resolveCustomerApi,
  judgeDupPayload,
  isDupContractReady,
  dupMessageOf,
  type CompanyCandidate,
  type CustomerApiLike,
  type DupVerdict,
  type LookupErrorInfo,
} from '../utils/customerLookup';

/** 一次查询的结果（成功与失败是**互斥**的两种事实，见文件头注释 ①） */
export interface LookupOutcome {
  /** 候选（成功时可能为空数组 = 确实没查到） */
  candidates: CompanyCandidate[];
  /** 失败信息（成功后必为 undefined） */
  error?: LookupErrorInfo;
  /** 原始结果条数（> candidates.length 说明被裁剪，UI 可如实提示） */
  rawCount: number;
  /** 接口返回的业务错误码（如 300000 = 无结果） */
  apiCode?: unknown;
  /** 本次耗时（毫秒，供「测试连接」展示） */
  elapsedMs: number;
  /** 响应体原文（仅「测试连接」需要，正常填充流程不保留，避免占内存） */
  rawPayload?: unknown;
  /**
   * ★ 是否因**调用方主动取消**（关键字已变 / 组件卸载）而提前结束。
   *
   * 🔴 必须有这个显式标志：取消时返回的也是「空候选 + 无 error」，
   *   与「真的没查到」形态完全一样。若组件只看 candidates/error，
   *   就会把「用户还在打字」当成「未找到匹配的企业」闪一下提示 ——
   *   更糟的是在竞态下可能把后一次查询的结果误清空。
   */
  canceled?: boolean;
}

/**
 * 缓存条目：**只缓存成功事实**（见文件头注释 ②）。
 * `at` 用于 TTL —— 企业库数据会新增/改名，长期缓存会让用户「刚登记的客户搜不到」。
 */
interface CacheEntry {
  candidates: CompanyCandidate[];
  rawCount: number;
  apiCode?: unknown;
  at: number;
}

const cache = new Map<string, CacheEntry>();
/** 缓存上限（超过则整体清空，实现极简且不会无限增长） */
const CACHE_MAX = 200;
/**
 * 成功结果的保鲜期（毫秒）。
 * 取 5 分钟：短到能感知企业库新增，长到能覆盖「同一关键字反复调整」的高频重查。
 */
export const LOOKUP_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * 「无结果」（业务码 300000 / 空数组）的保鲜期（毫秒）。
 * 🔴 比成功结果**更短**（30 秒）：企业库不断有新注册企业，
 *   用户可能刚被提示「查不到」就去别的系统登记完再回来查 —— 30 秒足够避免打字抖动，
 *   又不至于让用户以为系统坏了。
 */
export const LOOKUP_EMPTY_TTL_MS = 30 * 1000;

/** 进行中的请求（key → 可取消句柄），用于复用与主动取消 */
interface Inflight {
  promise: Promise<LookupOutcome>;
  abort: () => void;
  keyword: string;
}
const inflight = new Map<string, Inflight>();

/** 清空缓存（切换数据源 / 配置变更后调用） */
export function clearLookupCache(): void {
  cache.clear();
}

function cacheKeyOf(api: CustomerApiLike, keyword: string): string {
  // 接口 id + endpoint 双参与：配置者改了地址（id 不变）时必须视为另一个缓存空间，
  // 否则会拿到旧地址查出来的结果 —— 这类「配置改了但结果没变」的错觉很难排查。
  return `${String(api.id ?? '')}::${String(api.endpoint ?? '')}::${keyword.trim().toLowerCase()}`;
}

function isCacheFresh(e: CacheEntry): boolean {
  const ttl = e.candidates.length === 0 ? LOOKUP_EMPTY_TTL_MS : LOOKUP_CACHE_TTL_MS;
  return Date.now() - e.at < ttl;
}

/** 取消所有进行中的请求（组件卸载时调用，避免回调往已卸载的组件写状态） */
export function cancelAllLookups(): void {
  for (const f of inflight.values()) f.abort();
  inflight.clear();
}

/**
 * 发起（或复用）一次企业查询。
 *
 * @param api      接口定义（已由 `resolveCustomerApi` 解析出来，本层不再判配置完整性）
 * @param keyword  关键字（调用方应先用 `shouldLookup` 判过阈值）
 * @param opts.signal  外部取消信号（组件卸载）；与内部超时信号联动
 * @param opts.noCache 跳过缓存（「测试连接」按钮用，必须打到真实接口）
 * @param opts.keepPayload 是否保留响应原文（「测试连接」要展示给配置者看）
 */
export function queryCompanyCandidates(
  api: CustomerApiLike | null | undefined,
  keyword: string,
  opts?: { signal?: AbortSignal; noCache?: boolean; keepPayload?: boolean }
): Promise<LookupOutcome> {
  const kw = typeof keyword === 'string' ? keyword.trim() : '';
  if (!api || !String(api.endpoint ?? '').trim()) {
    return Promise.resolve({
      candidates: [],
      rawCount: 0,
      elapsedMs: 0,
      error: {
        kind: 'config',
        title: '外部接口未配置完整',
        action:
          '该字段所属的「客户档案录入」没有可用的接口地址，请联系表单配置者完善接口配置。',
      },
    });
  }
  if (!kw) {
    return Promise.resolve({
      candidates: [],
      rawCount: 0,
      elapsedMs: 0,
      error: {
        kind: 'config',
        title: '关键字为空',
        action: '请先输入要查询的公司名关键字。',
      },
    });
  }

  const key = cacheKeyOf(api, kw);
  if (!opts?.noCache) {
    const hit = cache.get(key);
    if (hit && isCacheFresh(hit)) {
      return Promise.resolve({
        candidates: hit.candidates.map((c) => ({ ...c })),
        rawCount: hit.rawCount,
        apiCode: hit.apiCode,
        elapsedMs: 0,
      });
    }
    // 过期条目顺手清掉，避免 Map 里堆积陈旧数据
    if (hit) cache.delete(key);
  }

  // 复用进行中的同 key 请求（不重复打接口）
  const existing = inflight.get(key);
  if (existing && !opts?.noCache) return existing.promise;

  const req = buildLookupRequest(api, kw);
  let abortFn: () => void = () => {};
  const promise = (async (): Promise<LookupOutcome> => {
    const startedAt = Date.now();
    const controller = new AbortController();
    /**
     * 🔴 用**显式标记**区分「外部取消」与「内部超时」。
     *   两者最终都表现为同一个 AbortError（同一个 controller），
     *   若只看 `signal.aborted` 无法分辨，就会把「用户继续打字、我们主动放弃上一个请求」
     *   这种正常行为显示成红色超时错误框 —— 用户每敲一个字闪一次。
     *   ⚠️ `abortFn`（供 `cancelAllLookups` 等主动取消用）也必须打上外部取消标记，
     *      否则组件卸载时的清理会被误报成超时失败。
     */
    let timedOut = false;
    let outerAborted = false;
    abortFn = () => {
      outerAborted = true;
      controller.abort();
    };
    const onOuterAbort = () => {
      outerAborted = true;
      controller.abort();
    };
    if (opts?.signal) {
      if (opts.signal.aborted) outerAborted = true;
      else opts.signal.addEventListener('abort', onOuterAbort);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, req.timeoutMs);

    let httpStatus: number | null = null;
    try {
      const res = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
        signal: controller.signal,
        // 企业查询是「按需精确查询」，不参与缓存协商，避免代理/CDN 返回陈旧列表
        cache: 'no-store',
        // 不携带 cookie：插件与代理之间靠 Authorization 头鉴权（飞书 iframe 里
        // 第三方 cookie 本就不被发送，带上 credentials 反而可能触发额外的预检失败）
        credentials: 'omit',
      });
      httpStatus = res.status;

      if (!res.ok) {
        const info = classifyLookupError(
          new Error(`HTTP ${res.status}`),
          res.status,
          { endpoint: req.url }
        );
        return { candidates: [], rawCount: 0, elapsedMs: Date.now() - startedAt, error: info };
      }

      let payload: unknown;
      const text = await res.text();
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        /**
         * 🔴 非 JSON 响应必须显式归类为 `json` 错误。
         *   常见场景：代理挂了 → 网关返回 502 的 HTML 错误页（HTTP 仍是 200 的情况也存在，
         *   例如某些代理把上游错误包装成 200 + HTML）。若此处静默返回空数组，
         *   用户会看到「未找到匹配的企业」—— 把「代理坏了」说成「这家公司不存在」。
         */
        return {
          candidates: [],
          rawCount: 0,
          elapsedMs: Date.now() - startedAt,
          rawPayload: opts?.keepPayload ? text.slice(0, 2000) : undefined,
          error: classifyLookupError(
            new SyntaxError('响应不是合法 JSON'),
            null,
            { endpoint: req.url }
          ),
        };
      }

      const apiCode = readApiErrorCode(payload);
      if (!isApiCodeOk(apiCode)) {
        const d = describeApiErrorCode(apiCode, readApiErrorReason(payload));
        /**
         * 🔴 300000（无结果）**不是故障**：接口通了、确实没这家公司。
         *   此时要返回**没有 error 的空结果**（让 UI 显示「未找到匹配」），
         *   绝不能挂 error —— 否则用户看到红色报错框，会以为系统坏了而反复重试。
         */
        if (d.noResult) {
          const empty: LookupOutcome = {
            candidates: [],
            rawCount: 0,
            apiCode,
            elapsedMs: Date.now() - startedAt,
            rawPayload: opts?.keepPayload ? payload : undefined,
          };
          cache.set(key, { candidates: [], rawCount: 0, apiCode, at: Date.now() });
          return empty;
        }
        return {
          candidates: [],
          rawCount: 0,
          apiCode,
          elapsedMs: Date.now() - startedAt,
          rawPayload: opts?.keepPayload ? payload : undefined,
          error: { kind: 'api', title: d.title, action: d.action },
        };
      }

      const candidates = extractCompanyCandidates(payload, {
        resultPath: api.resultPath,
        nameField: api.nameField,
        codeField: api.codeField,
      });
      const rawCount = countRawItems(payload, { resultPath: api.resultPath });

      if (candidates.length === 0) {
        /**
         * 「响应里取不到结果数组」与「结果数组确实是空的」是两种不同的事实：
         *   - 数组为空 → 确实没查到（正常空结果，缓存 30s）；
         *   - 数组取不到（resultPath 配错）→ **配置错误**，不能缓存，必须报出来，
         *     否则用户永远看到「未找到匹配」而配置者以为配好了。
         */
        const node = pickByPath(payload, api.resultPath);
        if (!Array.isArray(node)) {
          return {
            candidates: [],
            rawCount: 0,
            elapsedMs: Date.now() - startedAt,
            rawPayload: opts?.keepPayload ? payload : undefined,
            error: {
              kind: 'config',
              title: '接口返回了数据，但按当前配置取不到企业列表',
              action:
                `请在配置里检查「结果数据路径」是否为 ${api.resultPath || '(空=响应根)'}；` +
                `可用配置面板的「测试连接」查看接口实际返回结构与建议路径。`,
            },
          };
        }
        const empty: LookupOutcome = {
          candidates: [],
          rawCount,
          elapsedMs: Date.now() - startedAt,
          rawPayload: opts?.keepPayload ? payload : undefined,
        };
        cache.set(key, { candidates: [], rawCount, at: Date.now() });
        return empty;
      }

      cache.set(key, {
        candidates: candidates.map((c) => ({ ...c })),
        rawCount,
        at: Date.now(),
      });
      if (cache.size > CACHE_MAX) cache.clear();

      return {
        candidates,
        rawCount,
        elapsedMs: Date.now() - startedAt,
        rawPayload: opts?.keepPayload ? payload : undefined,
      };
    } catch (e) {
      /**
       * 🔴 外部取消 → 不是「失败」，是调用方主动放弃（关键字变了 / 组件卸载）。
       *   返回带 `canceled` 标记的空结果，组件据此静默忽略，绝不闪错误框。
       */
      if (outerAborted && !timedOut) {
        return {
          candidates: [],
          rawCount: 0,
          elapsedMs: Date.now() - startedAt,
          canceled: true,
        };
      }
      // 超时已被 classifyLookupError 按 AbortError 归为 timeout
      const info = classifyLookupError(e, httpStatus, { endpoint: req.url });
      return { candidates: [], rawCount: 0, elapsedMs: Date.now() - startedAt, error: info };
    } finally {
      clearTimeout(timer);
      if (opts?.signal) opts.signal.removeEventListener('abort', onOuterAbort);
      inflight.delete(key);
    }
  })();

  inflight.set(key, { promise, abort: () => abortFn(), keyword: kw });
  return promise;
}

/**
 * 「测试连接」：强制打到真实接口、保留响应原文，返回诊断所需的一切。
 * 与 `queryCompanyCandidates` 分开是因为它**必须绕开缓存**（配置者改完配置要立刻验证）。
 */
export async function testCustomerApi(
  api: CustomerApiLike | null | undefined,
  keyword: string
): Promise<LookupOutcome> {
  return queryCompanyCandidates(api, keyword, { noCache: true, keepPayload: true });
}

/**
 * 解析接口 + 查询的组合入口：组件拿到「字段配置 + 表单级注册表」后一次调用即可。
 * 把 `resolveCustomerApi` 的三种失败原因（无接口 / id 失配）也统一成 `LookupOutcome.error`，
 * 让组件只需处理一种错误形态。
 */
export async function lookupForField(input: {
  apis: Array<CustomerApiLike | null | undefined> | null | undefined;
  apiId?: string | null;
  keyword: string;
  signal?: AbortSignal;
}): Promise<LookupOutcome> {
  const r = resolveCustomerApi(input.apis, input.apiId);
  if (!r.api) {
    return {
      candidates: [],
      rawCount: 0,
      elapsedMs: 0,
      error: { kind: 'config', title: '客户档案录入不可用', action: r.message },
    };
  }
  return queryCompanyCandidates(r.api, input.keyword, { signal: input.signal });
}

// ============================================================================
// 客户档案库判重（外部查重）
// ============================================================================

/** 一次外部判重的结果 —— 三分，**绝不把「查不了」混进「不重复」** */
export interface DupOutcome {
  /** 'dup' 重复 / 'clear' 不重复 / 'unknown' 无法判定 */
  verdict: DupVerdict;
  /** 重复时的提示框正文（配置者可自定义） */
  message: string;
  /** 无法判定的原因（verdict='unknown' 时必非空） */
  reason?: string;
  /** 从响应里取到的原始结论值（供配置端「测试判重」展示取值方向，排查期救命） */
  raw?: unknown;
  /** 响应体原文（仅测试用） */
  rawPayload?: unknown;
  /** 本次耗时（毫秒） */
  elapsedMs: number;
}

/**
 * 用**同一个客户档案库接口**判定「该客户是否已存在」。
 *
 * 与 `queryCompanyCandidates` 的关系：共用地址/方法/参数名/请求头（`buildLookupRequest`），
 * 但**语义完全不同** —— 这里只关心一个布尔结论，不解析候选列表。
 *
 * 🔴 四条边界，缺一条都会造成「以为查过了、其实没查」：
 *   ① **不复用查询缓存**：判重必须问最新状态。缓存 5 分钟前「没查到」的结果，
 *      会让刚被别人录入的客户被静默放行。
 *   ② **契约不完整直接判 'unknown'**：不猜方向、不回落成 'clear'。
 *   ③ **请求/业务错误 → 'unknown'**：网络挂了、代理 502、鉴权失效都不是「不重复」。
 *   ④ **响应里取不到结论字段 → 'unknown'**：路径写错比「查不到」危险得多。
 *
 * @param api     接口定义（须带 `dupCheck` 契约）
 * @param value   待判定的客户名称（作为关键字发出）
 * @param opts.keepPayload 是否保留响应原文（「测试判重」按钮用）
 * @param opts.signal 外部取消信号（**选中即查**用：用户连挑几个候选时，
 *   旧请求必须能被作废，否则旧响应会盖掉新候选的结论 → 显示错误的判重结果）
 */
export async function checkCustomerDup(
  api: CustomerApiLike | null | undefined,
  value: string,
  opts?: { keepPayload?: boolean; signal?: AbortSignal }
): Promise<DupOutcome> {
  const startedAt = Date.now();
  const contract = api?.dupCheck;
  const msg = dupMessageOf(contract);

  if (!api || !String(api.endpoint ?? '').trim()) {
    return {
      verdict: 'unknown',
      message: msg,
      reason: '该字段所属的「客户档案录入」没有可用的接口地址，无法校验客户是否已存在。',
      elapsedMs: 0,
    };
  }
  if (!isDupContractReady(api)) {
    return {
      verdict: 'unknown',
      message: msg,
      reason:
        '该接口未完整配置判重契约（需要「判重结论字段路径」与「哪种取值代表重复」两项）。' +
        '请联系表单配置者补全，否则无法校验客户是否已存在。',
      elapsedMs: 0,
    };
  }

  const kw = typeof value === 'string' ? value.trim() : '';
  if (!kw) {
    // 空值不判重（没有可比较的内容），按 clear 处理但不发请求
    return { verdict: 'clear', message: '', elapsedMs: 0 };
  }

  const req = buildLookupRequest(api, kw);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  /**
   * ★ 外部取消信号与内置超时的**组合**（2026-12-07 新增）。
   *
   * 🔴 为什么手工桥接而不是 `AbortSignal.any([...])`：
   *   后者是较新的 API（Node 20 / Chrome 116+ 才有），插件跑在宿主 iframe 里，
   *   浏览器版本不可控。手工桥接只需 `addEventListener('abort')` —— 到处都有。
   *
   * 🔴 为什么必须支持外部取消：「选中即查」下用户可能连点三个候选，
   *   三个请求并发。谁最后返回谁就写状态 → 第 1 个候选的结论会盖掉第 3 个的，
   *   表现为「我选的明明是这家，却说已存在（那是上一家的结论）」。
   *   外部 signal 由调用方按「代际」给出，旧代际直接 abort。
   */
  const external = opts?.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort);
  }

  let httpStatus: number | null = null;
  try {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      signal: controller.signal,
      // 🔴 判重必须拿最新状态：禁止任何缓存协商
      cache: 'no-store',
      credentials: 'omit',
    });
    httpStatus = res.status;
    if (!res.ok) {
      const info = classifyLookupError(new Error(`HTTP ${res.status}`), res.status, {
        endpoint: req.url,
      });
      return {
        verdict: 'unknown',
        message: msg,
        reason: `${info.title}${info.action ? `。${info.action}` : ''}`,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const text = await res.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      const info = classifyLookupError(new SyntaxError('响应不是合法 JSON'), null, {
        endpoint: req.url,
      });
      return {
        verdict: 'unknown',
        message: msg,
        reason: `${info.title}${info.action ? `。${info.action}` : ''}`,
        rawPayload: opts?.keepPayload ? text.slice(0, 2000) : undefined,
        elapsedMs: Date.now() - startedAt,
      };
    }

    /**
     * 业务错误码与判重结论的关系（**先判错误码，再判结论**）：
     *
     * - 错误码**不是**「无结果」类（如 300002 账号失效、300006 余额不足）：
     *   接口本身就没正常工作，此刻响应里任何字段都不可信 → 一律 `unknown`。
     *   🔴 若这里仍去取 `IsNULL`，某些接口的默认值是 `false`/`null`，
     *   配合 `duplicateWhen='falsy'` 就会被解释成「重复」或「不重复」——
     *   一个鉴权失效会变成「全部客户都重复」（业务停摆）或「全部放行」（脏数据）。
     * - 错误码**是**「无结果」类（天眼查 300000/300012）：接口通了、库里查不到这家，
     *   这**不排除**接口在无结果时仍明确给出 `IsNULL` 结论 → 交给 `judgeDupPayload` 判定。
     * - 错误码 OK：正常按契约判定。
     */
    const code = readApiErrorCode(payload);
    const codeOk = isApiCodeOk(code);
    if (!codeOk && !isNoResultCode(code)) {
      const d = describeApiErrorCode(code, readApiErrorReason(payload));
      return {
        verdict: 'unknown',
        message: msg,
        reason: `${d.title}${d.action ? `。${d.action}` : ''}`,
        rawPayload: opts?.keepPayload ? payload : undefined,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const j = judgeDupPayload(payload, contract);
    if (j.verdict === 'unknown') {
      const d = codeOk ? null : describeApiErrorCode(code, readApiErrorReason(payload));
      return {
        verdict: 'unknown',
        message: msg,
        reason: d ? `${d.title}${d.action ? `。${d.action}` : ''}（另：${j.message}）` : j.message,
        raw: j.raw,
        rawPayload: opts?.keepPayload ? payload : undefined,
        elapsedMs: Date.now() - startedAt,
      };
    }
    return {
      verdict: j.verdict,
      message: j.message,
      raw: j.raw,
      rawPayload: opts?.keepPayload ? payload : undefined,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (e) {
    const info = classifyLookupError(e, httpStatus, { endpoint: req.url });
    return {
      verdict: 'unknown',
      message: msg,
      reason: `${info.title}${info.action ? `。${info.action}` : ''}`,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    // 🔴 必须解绑：外部 signal 的生命周期比本次请求长（同一控件反复用），
    //   不解绑会越挂越多监听器（长会话里积累成内存泄漏）。
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/** 「测试判重」：绕开一切缓存、保留响应原文，供配置端确认取值方向 */
export async function testCustomerDup(
  api: CustomerApiLike | null | undefined,
  value: string
): Promise<DupOutcome> {
  return checkCustomerDup(api, value, { keepPayload: true });
}
