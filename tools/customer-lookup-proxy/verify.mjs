#!/usr/bin/env node
/**
 * 自建代理的**端到端验收脚本**（不依赖企业库账号，用 mock 模式跑通全链路）。
 *
 * 用法：
 *   node tools/customer-lookup-proxy/verify.mjs
 *
 * 它会：① 拉起 proxy.mjs 子进程 → ② 逐项验证 → ③ 关掉子进程 → ④ 打印结论。
 * 覆盖的正是「插件侧会踩的坑」：CORS 精确回填、OPTIONS 预检、
 * 缺关键字如实报错、无结果返回 300000（而非报错）、未知路径 404。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8931;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0;
let fail = 0;
function ck(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name}${extra !== undefined ? ' | ' + JSON.stringify(extra) : ''}`);
  }
}

const child = spawn(process.execPath, [path.join(__dirname, 'proxy.mjs')], {
  env: { ...process.env, MOCK: '1', PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => (serverLog += d.toString()));
child.stderr.on('data', (d) => (serverLog += d.toString()));

/** 等到 /health 可用（有界等待，最长 8 秒） */
async function waitReady() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((s) => setTimeout(s, 200));
  }
  return false;
}

async function main() {
  const ready = await waitReady();
  if (!ready) {
    console.log('代理未能启动。子进程输出：\n' + serverLog);
    child.kill();
    process.exit(1);
  }

  // ---------- ① 健康检查 ----------
  const health = await (await fetch(`${BASE}/health`)).json();
  ck('健康检查返回 ok 且标记 mock 模式', health.ok === true && health.mock === true, health);
  ck('健康检查**不泄露** token 本身（只报是否有）',
    health.hasToken === false && !JSON.stringify(health).includes('token":'), Object.keys(health));
  /**
   * ★ 中转模式相关配置必须回显（2026-07-12 新增）。
   * 🔴 理由：用户排查「为什么连不上」时第一件事就是看 /health；
   *   若 `injectUpstreamAuth` 不回显，用户无法判断自己配的中转模式是否生效 ——
   *   只能去翻源码，那等于把排查成本推给了最不该承担它的人。
   */
  ck('健康检查回显 injectUpstreamAuth（排查中转模式是否生效的唯一入口）',
    typeof health.injectUpstreamAuth === 'boolean', health.injectUpstreamAuth);
  ck('健康检查回显 upstreamKeywordParam（Anycross 必须为 CustomerName，否则静默「经查无结果」）',
    typeof health.upstreamKeywordParam === 'string' && health.upstreamKeywordParam.length > 0,
    health.upstreamKeywordParam);

  // ---------- ② 查询成功 + CORS 精确回填 ----------
  const res = await fetch(`${BASE}/api/company?keyword=${encodeURIComponent('阿里')}`, {
    headers: { Origin: 'https://base.feishu.cn' },
  });
  const cors = res.headers.get('access-control-allow-origin');
  ck('CORS 按请求来源**精确回填**（绝不能是 *）',
    cors === 'https://base.feishu.cn', cors);
  ck('带 Vary: Origin（防止中间缓存串来源）',
    (res.headers.get('vary') || '').includes('Origin'), res.headers.get('vary'));
  const body = await res.json();
  ck('返回天眼查兼容结构（error_code / result.items）',
    body.error_code === 0 && Array.isArray(body.result.items) && body.result.items.length === 3, body.result?.items?.length);
  ck('候选项含 name 与 creditCode（插件侧可直接抽取）',
    body.result.items.every((it) => typeof it.name === 'string' && it.creditCode !== undefined), null);

  // ---------- ③ 另一个来源也精确回填（不串） ----------
  const res2 = await fetch(`${BASE}/api/company?keyword=${encodeURIComponent('腾讯')}`, {
    headers: { Origin: 'https://example.com' },
  });
  ck('不同来源各自精确回填（不串用上一个来源的值）',
    res2.headers.get('access-control-allow-origin') === 'https://example.com',
    res2.headers.get('access-control-allow-origin'));

  // ---------- ④ OPTIONS 预检 ----------
  const pre = await fetch(`${BASE}/api/company`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://base.feishu.cn',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,authorization',
    },
  });
  ck('OPTIONS 预检返回 204', pre.status === 204, pre.status);
  ck('预检回显允许的方法与请求头（含 authorization）',
    /GET/.test(pre.headers.get('access-control-allow-methods') || '') &&
      /authorization/i.test(pre.headers.get('access-control-allow-headers') || ''),
    { m: pre.headers.get('access-control-allow-methods'), h: pre.headers.get('access-control-allow-headers') });
  ck('预检带 Max-Age（减少重复预检开销）',
    !!pre.headers.get('access-control-max-age'), pre.headers.get('access-control-max-age'));

  // ---------- ⑤ POST 也能用（关键字在 body 里） ----------
  const post = await fetch(`${BASE}/api/company`, {
    method: 'POST',
    headers: { Origin: 'https://base.feishu.cn', 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: '字节' }),
  });
  const postBody = await post.json();
  ck('POST 从 JSON body 读关键字', postBody.result.items.length === 1 && /字节/.test(postBody.result.items[0].name), postBody.result?.items);

  // ---------- ⑥ 无匹配 → 300000（是「没查到」，不是故障） ----------
  const none = await (await fetch(`${BASE}/api/company?keyword=${encodeURIComponent('不存在的公司xyz')}`, {
    headers: { Origin: 'https://base.feishu.cn' },
  })).json();
  ck('无匹配返回 error_code=300000（插件侧据此显示「未找到匹配」而非红框）',
    String(none.error_code) === '300000' && none.result.items.length === 0, none.error_code);

  // ---------- ⑥b 判重结论 IsNULL（外部查重，2026-12-04） ----------
  //   🔴 本地必须能验证「测试判重」按钮，否则用户没法把判重方向钉死。
  //   语义：IsNULL=true = 库里查无此企业（不存在）；false = 已存在。
  ck('无匹配时 IsNULL=true（库里查无此企业 → 判重「不存在」）',
    none.result.IsNULL === true, none.result?.IsNULL);
  const hitDup = await (await fetch(`${BASE}/api/company?keyword=${encodeURIComponent('腾讯')}`, {
    headers: { Origin: 'https://base.feishu.cn' },
  })).json();
  ck('有匹配时 IsNULL=false（该客户已存在 → 判重命中）',
    hitDup.error_code === 0 && hitDup.result.IsNULL === false, hitDup.result?.IsNULL);
  ck('IsNULL 与 items 非空性**方向自洽**（两者不可互相矛盾）',
    [none, hitDup].every((p) => (p.result.items.length === 0) === (p.result.IsNULL === true)),
    [{ items: none.result.items.length, null: none.result.IsNULL }, { items: hitDup.result.items.length, null: hitDup.result.IsNULL }]);

  // ---------- ⑦ 缺关键字 → 如实报错 ----------
  const noKw = await fetch(`${BASE}/api/company`, { headers: { Origin: 'https://base.feishu.cn' } });
  const noKwBody = await noKw.json();
  ck('缺关键字 → 400 且说明缺了哪个参数（不静默返回空）',
    noKw.status === 400 && /keyword/.test(noKwBody.reason), { status: noKw.status, reason: noKwBody.reason });

  // ---------- ⑧ 未知路径 → 404 且列出可用路径 ----------
  const nf = await fetch(`${BASE}/nope`, { headers: { Origin: 'https://base.feishu.cn' } });
  const nfBody = await nf.json();
  ck('未知路径 → 404 且告知可用路径',
    nf.status === 404 && /\/health/.test(nfBody.reason), { status: nf.status, reason: nfBody.reason });

  // ---------- ⑨ 非浏览器请求（无 Origin）不应崩 ----------
  const noOrigin = await fetch(`${BASE}/health`);
  ck('无 Origin 的请求（curl 等）正常响应', noOrigin.ok === true, noOrigin.status);

  // ---------- ⑩ ★ 中转模式：无 token 也要放行 + 真的转发上游 + 补 CORS（2026-07-12 新增） ----------
  /**
   * 🔴 为什么必须**另起一个子进程**验收，而不能在本进程上顺手测：
   *   `injectUpstreamAuth` 是**启动期**配置（DEFAULT_CONFIG ← 环境变量），
   *   跑起来的进程改不了。而这条链路正是本轮排查的核心结论
   *   （Anycross 不发 CORS 头 → 用代理中转），必须有自动化回归盯住，
   *   否则下次有人「顺手」把 `injectUpstreamAuth` 删掉，用户又会卡在 500「未配置 token」。
   *
   * 做法：起一台**假上游**（返回带 result.items 的 JSON），把代理的 upstream 指向它，
   *   然后从代理取数据，验证「转发 + 参数改名 + CORS 头」三件事。
   */
  const fakeUpstream = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local');
    // 假上游只认 CustomerName —— 代理若没改名，这里会拿不到关键字
    const kw = u.searchParams.get('CustomerName') || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error_code: 0,
      reason: 'ok',
      result: { total: 1, items: [{ name: `假上游收到:${kw}`, creditCode: 'X1' }] },
    }));
  });
  await new Promise((r) => fakeUpstream.listen(0, '127.0.0.1', r));
  const fakePort = fakeUpstream.address().port;

  const relayPort = PORT + 1;
  const relay = spawn(process.execPath, [path.join(__dirname, 'proxy.mjs')], {
    env: {
      ...process.env,
      MOCK: '0', // 关掉 mock，才会真的去转发
      PORT: String(relayPort),
      HOST: '127.0.0.1',
      UPSTREAM: `http://127.0.0.1:${fakePort}/anycross/trigger/callback/FAKE`,
      UPSTREAM_KEYWORD_PARAM: 'CustomerName',
      INJECT_UPSTREAM_AUTH: '0', // ← 中转模式的关键开关
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let relayLog = '';
  relay.stdout.on('data', (d) => (relayLog += d.toString()));
  relay.stderr.on('data', (d) => (relayLog += d.toString()));

  const relayBase = `http://127.0.0.1:${relayPort}`;
  let relayReady = false;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${relayBase}/health`)).ok) { relayReady = true; break; }
    } catch { /* 还没起来 */ }
    await new Promise((s) => setTimeout(s, 200));
  }
  ck('中转模式代理能启动', relayReady, relayReady ? 'ok' : relayLog);

  if (relayReady) {
    const rh = await (await fetch(`${relayBase}/health`)).json();
    ck('中转模式下 injectUpstreamAuth 回显为 false',
      rh.injectUpstreamAuth === false, rh.injectUpstreamAuth);

    /**
     * 🔴 最关键一条：**没有配置 token** 也必须能查到数据。
     *   回归的是「Anycross 不需要鉴权」这个事实 —— 若误判为需要 token，
     *   用户会看到 500「代理未配置企业库 token」，从而以为代理坏了。
     */
    const rr = await fetch(`${relayBase}/api/company?CustomerName=${encodeURIComponent('阿里巴巴')}`, {
      headers: { Origin: 'http://127.0.0.1:8848' },
    });
    const rb = await rr.json();
    ck('中转模式**无 token 也能查询成功**（Anycross 不需要鉴权，不该被 500 拦下）',
      rr.status === 200 && rb.error_code === 0, { status: rr.status, error_code: rb.error_code, reason: rb.reason });
    ck('中转模式**真的转发到了上游**（数据来自假上游，不是 mock）',
      Array.isArray(rb.result?.items) && /假上游收到/.test(rb.result.items[0]?.name || ''),
      rb.result?.items?.[0]?.name);
    ck('中转模式按 upstreamKeywordParam 改名（假上游只认 CustomerName，没改名就拿不到关键字）',
      /假上游收到:阿里巴巴/.test(rb.result?.items?.[0]?.name || ''), rb.result?.items?.[0]?.name);
    ck('中转模式的响应**必须带 CORS 头**（这正是整条链路存在的理由）',
      rr.headers.get('access-control-allow-origin') === 'http://127.0.0.1:8848',
      rr.headers.get('access-control-allow-origin'));
  }
  relay.kill();
  fakeUpstream.close();

  console.log(`\n=== 代理验收 ${pass}/${pass + fail} 通过 ===`);
  child.kill();
  if (fail) process.exit(1);
}

main()
  .catch((e) => {
    console.log('验收脚本异常：' + ((e && e.stack) || e));
    console.log('代理子进程输出：\n' + serverLog);
    child.kill();
    process.exit(1);
  })
  .finally(() => {
    setTimeout(() => child.kill('SIGKILL'), 300);
  });
