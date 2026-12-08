#!/usr/bin/env node
/**
 * 客户档案录入 · 自建代理（零依赖单文件）
 * ============================================================================
 *
 * 【为什么必须有这一层】
 * 飞书多维表格插件是**纯前端 iframe**，没有后端，也拿不到通用网络能力。
 * 而天眼查这类企业库有两个硬约束：
 *   ① 需要密钥鉴权 —— 写进前端代码即等于公开泄露；
 *   ② 未开放 CORS —— 浏览器直接请求会被拦（连 Network 面板都不出现）。
 * 所以唯一可行的链路是：
 *
 *     飞书插件  →  本代理（持密钥 + 配 CORS）  →  企业库
 *
 * 本文件就是「本代理」的最小可用实现，供本地联调与自建部署使用。
 *
 * 【启动】
 *   node tools/customer-lookup-proxy/proxy.mjs
 *
 *   首次使用请在同目录建 `proxy.config.json`（可选，缺省用内置默认值）：
 *   {
 *     "port": 8899,
 *     "token": "你的天眼查 open api token",
 *     "upstream": "http://open.api.tianyancha.com/services/open/search/2.0",
 *     "mock": false
 *   }
 *   也可以完全用环境变量（环境变量优先级高于配置文件）：
 *     PORT / HOST / TIANYANCHA_TOKEN / UPSTREAM / UPSTREAM_KEYWORD_PARAM /
 *     KEYWORD_PARAM / INJECT_UPSTREAM_AUTH / MOCK=1 / ALLOW_ORIGINS
 *
 *   想先跑通插件链路、还没有企业库账号？设 `"mock": true` 即可返回模拟数据。
 *
 * 【★ 中转模式：绕开 Anycross 不返回 CORS 头的问题】（2026-07-12 新增）
 *
 *   🔴 问题：飞书集成平台回调地址（open.feishu.cn/anycross/trigger/callback/…）
 *      **默认不返回 Access-Control-Allow-Origin**，浏览器直接拦下 fetch
 *      （表现为插件报「无法连接飞书集成平台回调地址」，且 Network 面板里看不到请求）。
 *      实测：正常安全策略 `Failed to fetch`；`--disable-web-security` 下 200 + 真实数据。
 *      修法本应在集成平台侧给「同步回调」节点补响应头 —— 但若暂时改不了，可走本代理中转。
 *
 *   🔴 做法：让本代理去请求那个回调地址（**服务端到服务端不受 CORS 约束**），
 *      再由本代理把结果连同 CORS 头回给浏览器：
 *   {
 *     "upstream": "https://open.feishu.cn/anycross/trigger/callback/<你的回调 ID>",
 *     "upstreamKeywordParam": "CustomerName",
 *     "injectUpstreamAuth": false      ← 必须关掉！Anycross 由集成平台托管密钥，不需要 token
 *   }
 *   然后插件侧「接口地址」仍填 `http://localhost:8899/api/company`（不变）。
 *
 *   ⚠️ 这只是**联调/过渡手段**：生产环境仍建议在集成平台补齐 CORS 响应头，
 *      让插件直连 Anycross，少一跳（少一个进程要维护）。
 *
 * 【插件侧怎么填】（配置面板 →「05 客户档案录入接口」）
 *
 *   本机代理有两种填法，**关键字参数名不同**，代理两种都接受（见 keywordAliases）：
 *
 *   ① 「填入天眼查（自建代理）」按钮：
 *      接口地址    http://localhost:8899/api/company     ← 正式环境换成你的 https 域名
 *      关键字参数  keyword / word（本代理默认读 keyword）
 *      结果路径    result.items
 *   ② 「填入天眼查（Anycross）」按钮：地址会被自动填成**飞书集成平台回调地址**，
 *      要改用本机代理联调，请手动把地址换成 http://localhost:8899/api/company，
 *      并把「关键字参数名」改成 CustomerName（代理同样认得）。
 *
 *   其余两项两处一致：企业名称字段 name、信用代码字段 creditCode。
 *   ⚠️ 若飞书是 https 页面，`http://localhost` 属浏览器豁免的混合内容特例，
 *      通常可用；但若被沙箱的 connect-src 拦下，请改用 https 域名（见文末「排查」）。
 *
 * 【能对接别的企业库吗】
 *   可以。本代理与上游之间只做「转发 + 注入密钥 + 参数改名」，
 *   改 `upstream` / `upstreamKeywordParam` 即可对接企查查、启信宝等；
 *   若上游返回结构不同，在**插件侧**配好「结果路径 / 企业名称字段」即可，
 *   本代理不需要改代码（响应对插件是原样透传的）。
 *
 * 【安全须知（必读）】
 *   - `token` 只存在本进程内存与本地配置文件里，**绝不下发给前端**；
 *   - `allowOrigins` 为空时本代理会**回显请求来源**（方便联调），此时任何网页
 *     都能调用你本机的代理。本地联调可接受；一旦部署到公网，**务必**把它填成
 *     飞书域名白名单（如 ["https://base.feishu.cn"]），否则等于开放了一个
 *     免鉴权的企业库查询入口；
 *   - 正式环境建议再加 `proxyAuthToken`（插件侧在「请求头」里带
 *     `Authorization: <该值>`），防止代理被扫描到后滥用。
 *
 * 【排查：插件报「无法连接外部接口」怎么办】
 *   按顺序排查三件事：
 *     ① 本代理是否在跑（浏览器打开 http://localhost:8899/health 应返回 JSON）；
 *     ② CORS 是否放行（本代理已按请求来源精确回填，**不是** `*`）——
 *        注意：被浏览器拦下的请求不会出现在 Network 面板，属于正常现象；
 *     ③ 飞书插件沙箱的外呼白名单是否放行该域名。不确定时可用仓库里的
 *        `output/net-probe.html` 在插件沙箱内探测连通性。
 * ============================================================================
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = {
  /** 监听端口 */
  port: 8899,
  /**
   * 监听地址。缺省 `127.0.0.1`（仅本机可访问）——
   * 贴到公网前请显式改成 0.0.0.0 并配好 allowOrigins / proxyAuthToken。
   */
  host: '127.0.0.1',
  /** 企业库 token（天眼查 open api）。代理转发时注入到 Authorization 头 */
  token: '',
  /** 上游企业库接口（🔴 默认对齐天眼查 816「企业搜索」官方地址，见 https://www.tianyancha.com/data/api/816 ）
   *  ⚠️ 注意结尾是 /2.0：天眼查另有 /2.1 版本，两者路径不同、不要混用。
   */
  upstream: 'http://open.api.tianyancha.com/services/open/search/2.0',
  /** 从插件请求里读关键字的参数名 */
  keywordParam: 'keyword',
  /**
   * ★ 关键字的**别名**（2026-12-07 新增）。
   *
   * 🔴 为什么需要：插件侧现在有两种预设 ——
   *   「自建代理」发 `keyword`，「Anycross 代理」发 `CustomerName`。
   *   本地联调时用户会在两者间切换，若代理只认一个名字，另一种会直接 400
   *   （表现为「换个预设就查不到了」，很容易被误判成接口坏了）。
   *   故这里一并接受，任意一个命中即可。
   */
  keywordAliases: ['CustomerName', 'word', 'companyName', 'name'],
  /** 转发给上游时关键字叫什么（天眼查是 word，与插件侧的 keyword 不同） */
  upstreamKeywordParam: 'word',
  /**
   * ★ 是否向上游注入 `Authorization`（2026-12-07 新增）。
   *
   * 🔴 为什么需要开关：本代理有两种**性质完全不同**的上游 ——
   *   · **天眼查官方接口**（自建代理模式）：必须注入凭证，缺 token 直接失败；
   *   · **飞书集成平台（Anycross）回调地址**：**完全不需要鉴权**（密钥在集成平台侧托管）。
   *     若仍强行要求 token，用户会被 500「未配置 token」卡住，误以为代理本身坏了。
   *   另外 Anycross 回调地址默认**不返回 CORS 头**（浏览器必拦，实测见 README），
   *   而本代理**会**加 CORS 头 —— 于是「插件 → 本代理 → Anycross」构成一条**可用中转路径**：
   *   集成平台侧暂时改不了响应头时，用这条路径就能让插件跑通。
   */
  injectUpstreamAuth: true,
  /**
   * 回显任意来源。安全提示见文件头「安全须知」。
   * 缺省 [] = 回显请求 Origin（联调方便）；填了则严格白名单。
   */
  allowOrigins: [],
  /** 代理自身的鉴权 token（可选）。设了之后插件必须带同值 Authorization 头 */
  proxyAuthToken: '',
  /** 上游请求超时（毫秒） */
  timeoutMs: 8000,
  /** 返回模拟数据（没有企业库账号时用于跑通链路） */
  mock: false,
};

function loadConfig() {
  const fromFile = {};
  const cfgPath = path.join(__dirname, 'proxy.config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      Object.assign(fromFile, JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
    } catch (e) {
      console.error(`[proxy] ⚠️ proxy.config.json 解析失败，已忽略该文件：${e.message}`);
    }
  }
  const fromEnv = {};
  const putIf = (key, val, cast) => {
    if (val !== undefined && val !== '') fromEnv[key] = cast ? cast(val) : val;
  };
  putIf('port', process.env.PORT, (v) => Number(v));
  putIf('host', process.env.HOST);
  putIf('token', process.env.TIANYANCHA_TOKEN);
  putIf('upstream', process.env.UPSTREAM);
  putIf('upstreamKeywordParam', process.env.UPSTREAM_KEYWORD_PARAM);
  putIf('keywordParam', process.env.KEYWORD_PARAM);
  putIf('injectUpstreamAuth', process.env.INJECT_UPSTREAM_AUTH, (v) => v !== '0' && v.toLowerCase() !== 'false');
  putIf('proxyAuthToken', process.env.PROXY_AUTH_TOKEN);
  putIf('mock', process.env.MOCK, (v) => v === '1' || v.toLowerCase() === 'true');
  putIf('allowOrigins', process.env.ALLOW_ORIGINS, (v) =>
    v.split(',').map((s) => s.trim()).filter(Boolean)
  );
  return { ...DEFAULT_CONFIG, ...fromFile, ...fromEnv };
}

const CFG = loadConfig();

// ---------------------------------------------------------------------------
// 模拟数据（mock 模式）
// ---------------------------------------------------------------------------

const MOCK_ITEMS = [
  { id: 1001, name: '阿里巴巴（中国）有限公司', creditCode: '91330100799655058B', legalPersonName: '张勇' },
  { id: 1002, name: '阿里巴巴（北京）软件服务有限公司', creditCode: '91110108MA01XXXX1A', legalPersonName: '李四' },
  { id: 1003, name: '阿里巴巴集团控股有限公司', creditCode: '—（境外注册）', legalPersonName: '—' },
  { id: 1004, name: '腾讯科技（深圳）有限公司', creditCode: '91440300710921524N', legalPersonName: '马化腾' },
  { id: 1005, name: '北京字节跳动科技有限公司', creditCode: '91110108551385082Q', legalPersonName: '张利东' },
];

function mockPayload(keyword) {
  const kw = String(keyword || '').trim();
  const items = MOCK_ITEMS.filter((it) => !kw || it.name.includes(kw));
  /**
   * ★ `IsNULL` = 「库里查无此企业」的判重结论（2026-12-04 新增，便于本地验证「测试判重」）。
   *
   * 🔴 语义对齐天眼查的风格：`IsNULL=true` 表示**这个关键字没有匹配到任何企业**（不存在）。
   *   因此在本 mock 里：
   *     - 输入 `MOCK_ITEMS` 里的公司名 → items 非空 → `IsNULL=false`（**已存在** → 判重命中）
   *     - 输入任意其它名字         → items 为空 → `IsNULL=true`（不存在 → 校验通过）
   *   ⚠️ 这只是一个**可验证的参照方向**（对应 `duplicateWhen: 'falsy'`），
   *     真实接口的方向必须以配置端「测试判重」的实测结果为准 —— 所以插件侧**不给缺省方向**。
   */
  const isNull = items.length === 0;
  return {
    error_code: items.length ? 0 : 300000,
    reason: items.length ? 'ok' : '无匹配企业',
    result: { total: items.length, items, IsNULL: isNull },
    _mock: true,
  };
}

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

/**
 * 按**请求来源精确回填** `Access-Control-Allow-Origin`。
 *
 * 🔴 为什么不能用 `*`：飞书官方明确要求代理端按请求 Origin 回填，
 *   通配符在带鉴权头的场景下会被浏览器拒绝。
 *   同时必须带 `Vary: Origin`，否则中间缓存可能把 A 来源的响应发给 B 来源。
 *
 * @returns null 表示来源被白名单拒绝（调用方应回 403）
 */
function buildCors(req, forPreflight) {
  const origin = req.headers.origin;
  const headers = {};
  if (!origin) return headers; // 非浏览器请求（如 curl）：无需 CORS 头

  if (CFG.allowOrigins.length && !CFG.allowOrigins.includes(origin)) return null;

  headers['Access-Control-Allow-Origin'] = origin;
  headers['Vary'] = 'Origin';
  if (forPreflight) {
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    // 回显预检请求声明的头，足够覆盖 Content-Type / Authorization 等
    headers['Access-Control-Allow-Headers'] =
      req.headers['access-control-request-headers'] || 'Content-Type, Authorization';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      // 防御：企业查询请求体不该超过 64KB
      if (size > 65536) {
        req.destroy();
        resolve('');
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

/** 所有可被认作「关键字」的参数名（主名 + 别名），按优先级排列 */
function keywordNames() {
  return [CFG.keywordParam, ...(CFG.keywordAliases || [])];
}

/** 该参数名是否为「关键字」（任一别名都算） */
function isKeywordName(k) {
  return keywordNames().includes(k);
}

/**
 * 从请求里取出关键字（GET 走 query，POST 走 JSON body）。
 *
 * 🔴 依次尝试主名与全部别名：这样「自建代理（keyword）」与
 *   「Anycross 代理（CustomerName）」两种预设都能打同一台本地代理，
 *   联调时切预设不必改代理配置。
 */
function pickKeyword(req, query, bodyText) {
  for (const key of keywordNames()) {
    const q = query.get(key);
    if (q) return q;
  }
  if (bodyText) {
    try {
      const b = JSON.parse(bodyText);
      if (b && typeof b === 'object') {
        for (const key of keywordNames()) {
          if (b[key] !== undefined && b[key] !== null && String(b[key]) !== '') return String(b[key]);
        }
      }
    } catch {
      /* body 不是 JSON：忽略，交给下面的兜底 */
    }
  }
  return '';
}

/** 从 query / body 里汇总要转发给上游的参数（关键字已改名，其余原样透传） */
function collectUpstreamParams(query, bodyText) {
  const out = new URLSearchParams();
  for (const [k, v] of query.entries()) {
    if (isKeywordName(k)) continue; // 关键字稍后改名，避免重复
    out.append(k, v);
  }
  if (bodyText) {
    try {
      const b = JSON.parse(bodyText);
      if (b && typeof b === 'object' && !Array.isArray(b)) {
        for (const [k, v] of Object.entries(b)) {
          if (isKeywordName(k)) continue;
          if (v === undefined || v === null) continue;
          out.append(k, typeof v === 'string' ? v : JSON.stringify(v));
        }
      }
    } catch {
      /* 非 JSON body：忽略 */
    }
  }
  return out;
}

/** 日志（绝不打印 token） */
function logLine(req, status, note) {
  const origin = req.headers.origin || '-';
  console.log(`[proxy] ${new Date().toISOString()} ${req.method} ${req.url} → ${status} (origin=${origin}${note ? `, ${note}` : ''})`);
}

// ---------------------------------------------------------------------------
// 主处理
// ---------------------------------------------------------------------------

async function handleCompanyLookup(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const query = url.searchParams;

  // 代理自身鉴权（可选）
  if (CFG.proxyAuthToken) {
    const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (got !== CFG.proxyAuthToken) {
      sendJson(res, 401, {
        error_code: -1,
        reason: '代理鉴权失败：请在插件「请求头」里带上正确的 Authorization',
      });
      logLine(req, 401, 'proxy auth failed');
      return;
    }
  }

  let bodyText = '';
  if (req.method === 'POST') bodyText = await readBody(req);

  const keyword = pickKeyword(req, query, bodyText);
  if (!String(keyword).trim()) {
    sendJson(res, 400, {
      error_code: 300001,
      reason: `缺少关键字参数（可接受的参数名：${keywordNames().join(' / ')}）`,
      result: { total: 0, items: [] },
    });
    logLine(req, 400, 'empty keyword');
    return;
  }

  const startedAt = Date.now();

  // ---- mock 模式：没有企业库账号也能跑通链路 ----
  if (CFG.mock) {
    const payload = mockPayload(keyword);
    sendJson(res, 200, payload);
    logLine(req, 200, `mock, kw=${keyword}, items=${payload.result.items.length}`);
    return;
  }

  /**
   * 🔴 只有**需要注入凭证**的上游（自建代理 → 天眼查官方接口）才强制要求 token。
   *   Anycross 中转模式（`injectUpstreamAuth: false`）没有 token 也要放行 ——
   *   否则用户会被 500「未配置 token」卡住，误以为代理坏了，
   *   而实际上该路径根本不需要凭证。
   */
  if (CFG.injectUpstreamAuth && !CFG.token) {
    sendJson(res, 500, {
      error_code: 300002,
      reason: '代理未配置企业库 token（请在 proxy.config.json 里填 token，或设 MOCK=1 使用模拟数据）',
      result: { total: 0, items: [] },
    });
    logLine(req, 500, 'no token configured');
    return;
  }

  // ---- 转发 ----
  const params = collectUpstreamParams(query, bodyText);
  params.set(CFG.upstreamKeywordParam, String(keyword).trim());
  const targetUrl = `${CFG.upstream}${CFG.upstream.includes('?') ? '&' : '?'}${params.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CFG.timeoutMs);
  try {
    /**
     * 🔴 `Authorization` 只在需要时注入：
     *   天眼查官方接口要它；Anycross 回调地址**不需要**，
     *   多带一个头反而可能让工作流误判（且会把凭证暴露给不该看到的一方）。
     */
    const upstreamHeaders = { Accept: 'application/json' };
    if (CFG.injectUpstreamAuth) {
      // 密钥在这一层注入：插件请求里的 Authorization 是给**代理**的，
      // 这里替换为企业库的凭证，前端永远拿不到它。
      upstreamHeaders.Authorization = CFG.token;
    }
    const upstreamRes = await fetch(targetUrl, {
      method: 'GET',
      headers: upstreamHeaders,
      signal: controller.signal,
      cache: 'no-store',
    });

    const text = await upstreamRes.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      // 上游返回了 HTML 错误页 / 纯文本：如实告知，不要伪装成「空结果」
      sendJson(res, 502, {
        error_code: -1,
        reason: `上游返回的不是合法 JSON（HTTP ${upstreamRes.status}）：${text.slice(0, 300)}`,
        result: { total: 0, items: [] },
      });
      logLine(req, 502, `upstream non-json, http=${upstreamRes.status}`);
      return;
    }

    const n = payload?.result?.items?.length ?? 0;
    sendJson(res, upstreamRes.status, payload);
    logLine(req, upstreamRes.status, `kw=${keyword}, items=${n}, ${Date.now() - startedAt}ms`);
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message)));
    const status = aborted ? 504 : 502;
    sendJson(res, status, {
      error_code: -1,
      reason: aborted
        ? `上游接口超时（超过 ${CFG.timeoutMs}ms）`
        : `请求上游失败：${(e && e.message) || e}`,
      result: { total: 0, items: [] },
    });
    logLine(req, status, aborted ? 'upstream timeout' : `upstream error: ${(e && e.message) || e}`);
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (req, res) => {
  let parsedPath = '/';
  try {
    parsedPath = new URL(req.url, 'http://x').pathname;
  } catch {
    /* 畸形 URL：交给下面的 404 */
  }

  // ---- 预检 ----
  if (req.method === 'OPTIONS') {
    const cors = buildCors(req, true);
    if (cors === null) {
      logLine(req, 403, 'origin not allowed');
      res.writeHead(403).end();
      return;
    }
    res.writeHead(204, cors);
    res.end();
    logLine(req, 204, 'preflight ok');
    return;
  }

  const corsOk = buildCors(req, false);
  if (corsOk === null) {
    sendJson(res, 403, { error_code: -1, reason: '该来源不在允许列表中（allowOrigins）' });
    logLine(req, 403, 'origin not allowed');
    return;
  }
  // 一次性注入：此后本响应所有的 writeHead 都会自动带上精确回填的 CORS 头
  withCors(res, corsOk);

  try {
    if (parsedPath === '/health') {
      sendJson(res, 200, {
        ok: true,
        mock: CFG.mock,
        hasToken: !!CFG.token,
        upstream: CFG.upstream,
        keywordParam: CFG.keywordParam,
        keywordAliases: CFG.keywordAliases || [],
        upstreamKeywordParam: CFG.upstreamKeywordParam,
        injectUpstreamAuth: !!CFG.injectUpstreamAuth,
        allowOrigins: CFG.allowOrigins.length ? CFG.allowOrigins : '(回显请求来源)',
        requireProxyAuth: !!CFG.proxyAuthToken,
        timeoutMs: CFG.timeoutMs,
        time: new Date().toISOString(),
      });
      return;
    }

    if (parsedPath === '/api/company' && (req.method === 'GET' || req.method === 'POST')) {
      // CORS 头由外层 withCors 统一注入（见下方调用点），这里只处理业务
      await handleCompanyLookup(req, res);
      return;
    }

    sendJson(res, 404, {
      error_code: -1,
      reason: `未知路径 ${parsedPath}。可用：GET /health、GET|POST /api/company`,
    });
    logLine(req, 404, 'not found');
  } catch (e) {
    sendJson(res, 500, { error_code: -1, reason: `代理内部错误：${(e && e.message) || e}` });
    logLine(req, 500, `internal error: ${(e && e.message) || e}`);
  }
});

/**
 * 让 `handleCompanyLookup` 内部所有的 sendJson 自动带上 CORS 头。
 *
 * 做法是**包装 `res.writeHead`**，而不是给每个 sendJson 调用加参数、
 * 也不使用模块级变量临时替换（后者在并发请求下会串 CORS 头）。
 */
function withCors(res, corsHeaders) {
  if (!corsHeaders || Object.keys(corsHeaders).length === 0) return;
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = (...args) => {
    // 支持 writeHead(status) / writeHead(status, headers) / writeHead(status, statusMessage, headers)
    if (args.length >= 2 && typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null) {
      const headers = args[args.length - 1];
      args[args.length - 1] = { ...corsHeaders, ...headers };
    } else {
      args.push(corsHeaders);
    }
    return origWriteHead(...args);
  };
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(
      `[proxy] ❌ 端口 ${CFG.port} 已被占用。\n` +
        `        换个端口：在 proxy.config.json 里改 port，或设环境变量 PORT=8900`
    );
  } else {
    console.error('[proxy] ❌ 启动失败：', (e && e.stack) || e);
  }
  process.exit(1);
});

server.listen(CFG.port, CFG.host, () => {
  const base = `http://${CFG.host === '0.0.0.0' ? 'localhost' : CFG.host}:${CFG.port}`;
  console.log('');
  console.log('  客户档案录入 · 自建代理已启动');
  console.log('  ─────────────────────────────────────────');
  console.log(`  健康检查   ${base}/health`);
  console.log(`  查询接口   ${base}/api/company?${CFG.keywordParam}=阿里巴巴`);
  console.log(`  运行模式   ${CFG.mock ? '🧪 mock（返回模拟数据）' : '🌐 真实转发'}`);
  console.log(`  上游地址   ${CFG.upstream}`);
  console.log(
    `  上游鉴权   ${CFG.injectUpstreamAuth ? (CFG.token ? '注入 Authorization（已配置）' : '⚠️ 注入 Authorization（但凭证未配置）') : '不注入（中转模式，适用于 Anycross 回调地址）'}`
  );
  console.log(`  来源白名单 ${CFG.allowOrigins.length ? CFG.allowOrigins.join(', ') : '⚠️ 回显任意来源（仅建议本地联调）'}`);
  console.log(`  代理鉴权   ${CFG.proxyAuthToken ? '已开启' : '未开启'}`);
  console.log('  ─────────────────────────────────────────');
  console.log('  插件侧「接口地址」请填：');
  console.log(`    ${base}/api/company`);
  console.log(`  关键字参数名（两种预设都支持）：`);
  console.log(`    ${keywordNames().join(' / ')}`);
  console.log('');
  if (!CFG.injectUpstreamAuth) {
    console.log('  ℹ️ 当前为**中转模式**：本代理会把请求原样转到上面的「上游地址」，');
    console.log('     并为本响应补上 CORS 头 —— 用于 Anycross 回调地址不发 CORS 头的情形。');
    console.log('     上游调不通时，浏览器看到的将是本代理给出的**可读错误**（而非 Failed to fetch）。');
    console.log('');
  }
  if (CFG.host === '0.0.0.0') {
    console.log('  ⚠️ 已监听 0.0.0.0（局域网可访问）。若部署在公网，请务必配置 allowOrigins 与 proxyAuthToken。');
    console.log('');
  }
});
