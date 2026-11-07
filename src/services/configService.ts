import { dashboard, DashboardState } from '@lark-base-open/js-sdk';
import { CONFIG_STORAGE_KEY, FormPluginConfig, PluginData } from '../types';
import {
  serializeConfig,
  hydrateConfig,
  estimateConfigBytes,
  judgeConfigSize,
  describeSizeOverflow,
} from './configSize';
import {
  getBaseStrict,
  getBridge,
  getDashboard,
  getBaseToken,
  getBaseName,
  isWorkspaceAvailable,
  selectBase,
} from './appContext';
import { buildDataConditions, collectDeclaredTableIds } from '../utils/dataConditions';
import { sameContent } from '../utils/stableJson';

/** dev 模式下宿主 widget 配置可能在 F5 后丢失；用飞书 base 做一份持久化备份，
 *  刷新后即使宿主读不到配置，也能从 base 捞回并重新写回宿主。base 不受页面刷新影响。 */
const BACKUP_KEY = 'form_design_plugin_backup_v1';

/**
 * 宿主上下文探测：
 * - 'dashboard'：运行在应用模式的「仪表盘页面」宿主里（即飞书里那些"像其他插件一样"的页面组件）。
 *   此时用 dashboard 模块（`state` / `getConfig` / `saveConfig` / `setRendered`）。
 * - 'bridge'：运行在普通多维表格侧边栏/扩展脚本里，用 bitable.bridge 存储。
 *
 * 说明：dashboard 模块是 SDK 始终导出的对象，但只有身处仪表盘页面宿主时，
 * 其 `state` 才是合法的 DashboardState 值；否则为 undefined。据此区分两种宿主。
 */
export type HostContext = 'dashboard' | 'bridge';

/**
 * dashboard 宿主下 state 的合法枚举值（不区分大小写匹配）。
 * 仅当 dashboard.state 是这些合法值之一时，才判定为 dashboard 宿主，
 * 避免纯浏览器（state=undefined）或其他非页面宿主被误判，导致逻辑错乱。
 */
const DASHBOARD_STATES = ['create', 'config', 'view', 'fullscreen'];

/** 将 SDK/宿主可能返回的大小写不同的 state 统一成 SDK 枚举值。 */
export function normalizeDashboardState(value: unknown): DashboardState | undefined {
  const state = String(value ?? '').trim().toLowerCase();
  switch (state) {
    case 'create':
      return DashboardState.Create;
    case 'config':
      return DashboardState.Config;
    case 'view':
      return DashboardState.View;
    case 'fullscreen':
      return DashboardState.FullScreen;
    default:
      return undefined;
  }
}

/**
 * 是否为仪表盘页面宿主（运行在飞书应用模式仪表盘里）。
 * 必须同时满足：dashboard 模块存在且 saveConfig/getConfig 可用，且 state 为合法枚举。
 * 注意：dev 本地（localhost）下 dashboard.state 会返回 'view'（URL 无 isCreate/isConfig），
 * 因此也会被判定为 dashboard —— 这是预期的，saveConfig 分支会按 dev 降级到本地存储。
 */
export function isDashboardHost(): boolean {
  try {
    const d = dashboard as any;
    if (
      d &&
      typeof d.saveConfig === 'function' &&
      typeof d.getConfig === 'function'
    ) {
      const s = d.state;
      return typeof s === 'string' && DASHBOARD_STATES.includes(s.toLowerCase());
    }
  } catch {
    /* 非 dashboard 宿主，忽略 */
  }
  return false;
}

export function getHostContext(): HostContext {
  return isDashboardHost() ? 'dashboard' : 'bridge';
}

/**
 * 插件当前是否处于「配置态」（Create / Config）。
 *
 * 对齐官方 Count-Down 插件的双保险做法：
 *   const isConfig = dashboard.state === DashboardState.Config
 *     || !!url.searchParams.get('isConfig');
 *
 * 原因（SDK 源码实证）：dashboard.state 的参数解析函数只取
 * `new URL(href).hash.slice(hash.indexOf("?"))` —— 即**仅解析 hash 里 ? 之后的参数**。
 * 若宿主把 isConfig / isCreate 放在查询串（search）而非 hash 中，state 会错误地回落为 View，
 * 插件就会渲染成「填写态」而不是「配置面板」，用户看不到配置 UI。
 * 因此这里在 state 之外，再兜底检查一次 URL searchParams。
 */
export function isHostConfigState(): boolean {
  try {
    const s = normalizeDashboardState((dashboard as any).state);
    if (s === DashboardState.Config || s === DashboardState.Create) return true;
  } catch {
    /* 非 dashboard 宿主，继续走 URL 兜底 */
  }
  try {
    const q = new URL(window.location.href).searchParams;
    if (q.get('isConfig') === '1' || q.get('isCreate') === '1') return true;
  } catch {
    /* URL 解析失败则忽略 */
  }
  return false;
}

/** 宿主诊断信息：用于在飞书内加载后快速定位"为什么不进画布" */
export function diagnoseHost(): Record<string, unknown> {
  try {
    const d = dashboard as any;
    const hasDash = !!d;
    const state = hasDash ? d.state : 'n/a';
    return {
      hasDashboardObj: hasDash,
      hasGetConfig: hasDash && typeof d.getConfig === 'function',
      hasSaveConfig: hasDash && typeof d.saveConfig === 'function',
      hasSetRendered: hasDash && typeof d.setRendered === 'function',
      state,
      resolvedContext: getHostContext(),
    };
  } catch (e) {
    return { diagnoseError: String(e) };
  }
}

/** 单份表单配置形态校验 */
function isValidConfig(d: unknown): d is FormPluginConfig {
  if (!d || typeof d !== 'object') return false;
  const c = d as Record<string, unknown>;
  return (
    !!c.mainTable &&
    typeof c.mainTable === 'object' &&
    Array.isArray(c.subTables) &&
    Array.isArray(c.conditionalRules)
  );
}

/** 多表单数据形态校验 */
function isValidData(d: unknown): d is PluginData {
  if (!d || typeof d !== 'object') return false;
  const c = d as Record<string, unknown>;
  return Array.isArray(c.forms) && (c.forms as unknown[]).every((f) => isValidConfig(f));
}

/**
 * 把宿主读回的 customConfig 解析成「可与写入内容比对」的对象。
 *
 * ⚠️ 这里**不做形态校验**：自校验要发现的问题恰恰是「宿主存了但存坏了」，
 * 若先用 isValidConfig 过滤，坏数据会被判成 null，与「读回为空」混为一谈。
 * 只要能被 JSON 解析就返回原对象，交给 sameContent 做结构比对。
 * 返回 null 表示「彻底读不出」（空串 / 无法解析）—— 这本身就是不一致。
 */
function parseCustomConfig(cc: unknown): unknown {
  if (cc == null) return null;
  let v: unknown = cc;
  for (let i = 0; i < 2 && typeof v === 'string'; i += 1) {
    if (!v) return null;
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v ?? null;
}

/**
 * 是否为「插件主动判定的失败」（体积超限 / 宿主未接受本次写入）。
 *
 * 🔴 这些失败**绝不能**走「降级到 bridge/localStorage」的兜底分支 ——
 * 那会造成最糟的形态：真实宿主里配置已被丢弃，插件却默默存了一份到本地并报成功，
 * 用户以为已生效、刷新后却发现还是旧配置（正是本轮要根治的现象）。
 * 用 message 前缀识别，因为跨函数抛错只能靠这个携带意图（不引入自定义错误类，
 * 避免与宿主 iframe 之间的结构化克隆出问题）。
 */
const DECLARED_FAILURE_PREFIXES = ['保存未被宿主接受：', '配置体积'];
function isDeclaredFailure(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? e ?? '');
  return DECLARED_FAILURE_PREFIXES.some((p) => msg.includes(p));
}

/**
 * 解析存储值为 PluginData；兼容宿主把 customConfig 返回为 JSON 字符串，
 * 以及旧版单份配置（自动包成 forms[0]）。
 */
function asData(value: unknown): PluginData | null {
  let d = value;
  // dashboard.getConfig 在不同宿主版本中可能返回对象或 JSON 字符串。
  // 最多解析两层，兼容历史上被重复 JSON.stringify 的配置，同时避免无限递归。
  for (let i = 0; i < 2 && typeof d === 'string'; i += 1) {
    try {
      d = JSON.parse(d);
    } catch {
      return null;
    }
  }
  if (isValidData(d)) return d as PluginData;
  if (isValidConfig(d)) return { forms: [d as FormPluginConfig] };
  return null;
}

/** localStorage 是否可用（部分 webview 沙箱可能禁用） */
function lsAvailable(): boolean {
  try {
    localStorage.setItem('__cfg_probe__', '1');
    localStorage.removeItem('__cfg_probe__');
    return true;
  } catch {
    return false;
  }
}
const LS_OK = lsAvailable();

/**
 * 当前多维表格的**稳定标识**（结果缓存）。
 *
 * 用途：给配置打上「所属 base」标记。同一插件被部署到多个多维表格时，
 * localStorage 是跨 base 共享的（云端部署下所有 base 的 widget 加载同一 origin），
 * 不隔离会互相串配置 → 新 widget 预填别的表的配置、dataConditions 指向别的 base 的表
 * → 宿主校验失败「配置数据发生变更」。
 *
 * 🔴🔴 2026-11-06 重写：原来调用 `getBase().getBaseId()` —— **SDK 里根本没有这个方法**
 * （`type IBase = IBaseMessageModule & IBaseApplicationModule`，两者都没有 getBaseId）。
 * 于是此函数**恒返回空串**，所有依赖它的隔离判断全部「恒放行」：
 *   · `isForeignConfig()` 恒 false → 跨 base 脏配置永不丢弃；
 *   · `loadSavedPayload()` 的 `foreign()` 恒 false（该函数已随 dev 重放一并删除）。
 *
 * 现在的取法（按可靠性从高到低，逐级回退，全部失败才返回空串）：
 *   ① `Workspace` 绑定的当前 baseToken（appContext 已记录，运行时最可信）；
 *   ② `bridge.getBaseToken()` / `getPersonalBaseToken()`（部分宿主提供）；
 *   ③ 仍取不到 → 返回空串。**空串的语义是「无从判断」而非「属于所有 base」**，
 *      调用方必须按「无标记 → 放行兼容」处理（见 isForeignConfig 注释），
 *      而不能把空串当成「匹配任何值」——原实现的缺陷正在于此。
 *
 * ⚠️ 不要再写回 `b.getBaseId()`：那是个不存在的方法，看着能用实则永远返回 ''，
 *   是最典型的「代码写了、看着对、实际零作用」陷阱（本项目已因此踩坑两轮）。
 */
let baseIdCache: Promise<string> | null = null;
export function getBaseId(): Promise<string> {
  if (!baseIdCache) {
    baseIdCache = (async () => {
      // ① 配置声明的数据源 baseToken（应用模式最权威的标识）
      try {
        const tok = getBaseToken();
        if (tok) return tok;
      } catch {
        /* ignore */
      }
      // ② 宿主可能提供的 base 标识接口（不同宿主版本能力不同，逐个探测）
      try {
        const br = getBridge() as any;
        for (const fn of ['getBaseToken', 'getPersonalBaseToken']) {
          if (br && typeof br[fn] === 'function') {
            const v = await br[fn]();
            if (typeof v === 'string' && v) return v;
          }
        }
      } catch {
        /* 接口不存在或调用失败：继续往下 */
      }
      // ③ 无从判断
      return '';
    })();
  }
  return baseIdCache;
}

/** base 切换后 baseId 缓存必须失效（否则会沿用上一个 base 的标记） */
export function resetBaseIdCache(): void {
  baseIdCache = null;
}

/** 是否本地开发环境（localhost）。所有「备份恢复 / 配置重放」只允许在 dev 生效。 */
function isLocalDevHost(): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  } catch {
    return false;
  }
}

/**
 * 判断「配置加载是否允许回退到 bridge / localStorage」—— 纯函数，供回归测试真实调用。
 *
 * 🔴 生产环境的 dashboard 宿主，配置的**唯一权威来源**是 dashboard.getConfig()
 *   （存在宿主 KV，按应用实例隔离，持久可靠）。getConfig 返回空 = 这是一个全新
 *   应用、尚未配置 —— 必须让调用方 `return null`，让用户从头配置，**绝不能回退
 *   bridge/localStorage**。
 *
 *   为什么：localStorage 按插件 origin 共享、跨所有多维表格不隔离。一旦回退，
 *   会把「同一台电脑上、其他多维表格」之前保存的配置串进这个新应用 → 预填旧表 →
 *   保存时跨 base 校验报「以下数据表不属于已选择的多维表格」。
 *   这正是「别的电脑正常、某台电脑报错」的根因 —— 报错那台电脑 localStorage
 *   里残留了旧多维表格的配置，而 baseId 隔离又因 SDK 无 getBaseId 方法而整体失效，
 *   防不住（见 getBaseId 上方注释）。
 *
 * 允许回退的两种情况：
 *   · 侧边栏 / 扩展（bridge 宿主）：配置本就靠 bridge/localStorage 存，必须回退；
 *   · dev 本地（localhost）：宿主 widget 配置可能在 F5 后丢失，允许回退以便调试。
 */
export function canUseSharedStorageFallback(
  hostContext: HostContext,
  isLocalDev: boolean
): boolean {
  return hostContext !== 'dashboard' || isLocalDev;
}

/**
 * 校验配置是否属于另一个多维表格（跨 base 脏配置）。
 * 规则：配置没写 baseId（旧版）→ 放行兼容；当前环境拿不到 baseId → 放行；
 * 否则 baseId 不一致即视为脏配置，调用方应丢弃（返回 null），绝不写回宿主。
 */
async function isForeignConfig(parsed: PluginData | null): Promise<boolean> {
  if (!parsed) return false;
  const stored = (parsed as any).baseId as string | undefined;
  if (!stored) return false;
  const current = await getBaseId();
  return !!current && stored !== current;
}

/** 保存结果：标识实际写入位置（用于 UI 提示） */
export interface SaveResult {
  storage: 'dashboard' | 'bridge' | 'local';
  warning?: string;
}

/**
 * 配置里带 baseToken 时，通过 Workspace 绑定到对应的多维表格实例（P0-1）。
 * 之后所有 base/bridge/dashboard 读写都走该实例，与配置声明的数据源严格一致。
 * 旧配置无 baseToken 时跳过（回退全局默认 base，保持向后兼容）。
 *
 * @returns 是否已绑定到配置声明的数据源 base。
 *   无 baseToken → false（无从绑定，调用方需按当前环境 base 判断归属）；
 *   token 与当前一致 → true（已是目标 base）；
 *   切换成功 → true；切换失败 → false（回退全局默认 base）。
 */
async function ensureBaseBound(parsed: PluginData | null): Promise<boolean> {
  const token = parsed?.baseToken;
  if (!token) return false;
  if (getBaseToken() === token) return true;
  if (!isWorkspaceAvailable()) {
    // 侧边栏/旧宿主没有 Workspace，只能退全局 base（语义正确，不是缺陷）
    console.warn('[config] Workspace 不可用，使用全局默认 base');
    return false;
  }
  // 🔴 selectBase 内部已包含「先等数据源就绪（getBitableReady 轮询）+ 取实例有界重试」。
  //   这一步是 2026-10-30 第五轮的真根因修复：SDK 的 workspace.getBitable 在数据
  //   未拉完时**直接返回 null 且不等待**，导致刷新后绑不上、静默回退错 base。
  const ok = await selectBase(token);
  if (ok) {
    resetBaseIdCache();
    console.log('[config] 已通过 Workspace 绑定配置所属 base');
    return true;
  }
  console.warn(
    '[config] 绑定配置所属 base 失败（数据源未就绪或未授权），' +
      '后续读表将如实报错而不是静默使用错误的 base'
  );
  return false;
}

/**
 * 读取插件数据（多表单）。
 * 优先级：dashboard（若在仪表盘页面宿主）→ bridge → localStorage。
 * 兼容旧版单份配置自动升级。
 * 读到的数据会经过 hydrateConfig：用 base 元信息补回字段的 fieldName/fieldType/options/linkTableId
 * （持久化层已剥离这些冗余元数据以避免触发飞书 widget addonConfig 10240 字节上限）。
 */
export async function loadConfig(): Promise<PluginData | null> {
  const startedAt = performance.now();
  let source: 'dashboard' | 'bridge' | 'local' | null = null;
  if (getHostContext() === 'dashboard') {
    try {
      const cfg = await (getDashboard() as any).getConfig();
      const data = cfg && cfg.customConfig;
      const parsed = asData(data);
      if (parsed) {
        // 🔴 顺序铁律：**先绑定「配置自己声明的数据源 base」，再做归属校验**。
        //
        // 这是一个曾导致「再次打开配置模式后配置消失、需要重新配置」的真实缺陷：
        // isForeignConfig 用 baseId 判别归属，而应用模式**允许数据源 ≠ 宿主所在的多维表格**
        // （用户可在「00 数据源」里选另一个 base，这正是应用插件 1:N 的设计）。
        // 若在校验前未绑定，getBaseId() 拿到的是「宿主默认 base」的 ID，
        // 与配置里记录的「数据源 base」ID 当然不等
        //   → 合法配置被判为「外来配置」→ 静默 return null
        //   → 界面表现为配置凭空消失（字段/子表/条件/字段级配置全丢）。
        const bound = await ensureBaseBound(parsed);
        const hasOwnBase = !!parsed.baseToken;
        // 归属校验只用于「配置无法自证归属」的情形：
        //   · 旧配置无 baseToken（只能靠当前环境 base 判断，保持原有跨 base 防污染能力）；
        //   · 声明了 baseToken 但这个 base 本次绑定不上（读不到就只能按环境 base 判断）。
        // 带 baseToken 且绑定成功的配置是「自描述」的，绑定后 baseId 必然一致，
        // 绝不能因「宿主 base ≠ 数据源 base」这一合法情形而被丢弃。
        if ((!hasOwnBase || !bound) && (await isForeignConfig(parsed))) {
          console.warn(
            '[config] getConfig 的配置无法自证归属（baseId 不匹配且无可用数据源标记），已丢弃'
          );
          return null;
        }
        source = 'dashboard';
        const result = await hydrateConfig(parsed);
        console.log(`[config] loadConfig 完成（${source}），耗时 ${Math.round(performance.now() - startedAt)}ms`);
        return result;
      }
      // ★ getConfig 返回空。生产环境 = 全新应用尚未配置 → 直接 return null，
      //   绝不回退 bridge/localStorage（见 canUseSharedStorageFallback 注释）。
      //   dev 环境才允许从 base 备份恢复（tryRestoreFromBaseBackup 内部也再次校验 dev）。
      if (!canUseSharedStorageFallback('dashboard', isLocalDevHost())) {
        console.warn('[config] dashboard.getConfig 返回空（全新应用），生产环境不回退 bridge/localStorage');
        return null;
      }
      // ★ dev 模式宿主配置可能在 F5 后丢失（getConfig 返回空）。从 base 备份捞回并写回宿主，
      //   否则宿主会一直弹「配置数据发生变更，请重新配置」。
      console.warn('[config] dashboard.getConfig 返回空，尝试从 base 备份恢复');
      const restored = await tryRestoreFromBaseBackup();
      if (restored) {
        source = 'dashboard';
        console.log(`[config] loadConfig 完成（${source}·base备份恢复），耗时 ${Math.round(performance.now() - startedAt)}ms`);
        return restored;
      }
    } catch (e) {
      console.warn('[config] dashboard.getConfig 失败:', e);
      // ★ 生产环境下 getConfig 失败也不回退 bridge/localStorage：拿不到权威配置就
      //   如实当作「未配置」处理，避免把别的多维表格的残留配置串进来。
      if (!canUseSharedStorageFallback('dashboard', isLocalDevHost())) {
        return null;
      }
      const restored = await tryRestoreFromBaseBackup();
      if (restored) {
        source = 'dashboard';
        return restored;
      }
    }
  }

  try {
    let data: unknown = await getBridge().getData(CONFIG_STORAGE_KEY);
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        data = undefined;
      }
    }
    const parsed = asData(data);
    if (parsed) {
      // 同样「先绑定、后校验」：带 baseToken 的配置是自描述的，
      // 绑定成功后 baseId 必然一致，不会因「数据源 ≠ 宿主 base」被误判丢弃。
      const bound = await ensureBaseBound(parsed);
      if ((!parsed.baseToken || !bound) && (await isForeignConfig(parsed))) {
        console.warn('[config] bridge 存的配置无法自证归属（baseId 不匹配），已忽略');
      } else {
        source = 'bridge';
        const result = await hydrateConfig(parsed);
        console.log(`[config] loadConfig 完成（${source}），耗时 ${Math.round(performance.now() - startedAt)}ms`);
        return result;
      }
    }
  } catch (e) {
    console.warn('[config] bridge.getData 失败，将回退到本地存储:', e);
  }

  if (LS_OK) {
    try {
      const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
      if (raw) {
        const parsed = asData(JSON.parse(raw));
        if (parsed) {
          // 与上面两路一致：先绑定数据源 base，再判断归属（顺序不可反）。
          const bound = await ensureBaseBound(parsed);
          if ((!parsed.baseToken || !bound) && (await isForeignConfig(parsed))) {
            console.warn('[config] localStorage 存的配置无法自证归属（baseId 不匹配），已忽略');
          } else {
            source = 'local';
            const result = await hydrateConfig(parsed);
            console.log(`[config] loadConfig 完成（${source}），耗时 ${Math.round(performance.now() - startedAt)}ms`);
            return result;
          }
        }
      }
    } catch (e) {
      console.warn('[config] localStorage 读取失败:', e);
    }
  }
  return null;
}

/**
 * 保存插件数据（多表单）。
 * - 仪表盘/应用模式宿主：dashboard.saveConfig({ dataConditions, customConfig })。
 *   这是通知飞书宿主「配置已保存」的唯一方式 —— 宿主收到后会：① 关闭配置弹窗
 *   ② 将插件以 View 状态插入画布。saveConfig 必须 resolve，弹窗才会关闭；
 *   若抛错则弹窗不关闭，因此真实宿主下必须向上抛出错误，绝不能静默回退到 bridge/localStorage。
 * - 否则（侧边栏扩展 / dev 本地）：优先 bridge，失败回退 localStorage。
 *
 * dataConditions 契约（App 插件 SDK 指南 修订222，飞书官方诊断 P0-1）：
 *   ① 当前版本仅支持一组条件 → 只声明主表一条；
 *   ② 非空时必须带 baseToken（配置所属多维表格）。
 *   子表的数据读写不依赖 dataConditions 声明，而是通过
 *   Workspace.getBitable(baseToken) 拿到的 base 实例直接访问
 *   （应用已获得该 base 的读写授权）；主表/子表跨 Base 不允许，保存前强校验。
 *
 * 保存策略（诊断 P2-13）：单次保存 + 有界重试（仅当 saveConfig 显式返回 false
 * 或抛可重试错误时，最多 3 次尝试、间隔 500ms）。不再做「800ms 后补存 /
 * 状态切换后补存」这类无条件重复提交外部状态变更的历史补丁。
 */
export async function saveConfig(data: PluginData): Promise<SaveResult> {
  // 估算"完整"形态字节数，用于诊断条展示压缩效果
  const fullBytes = estimateConfigBytes(data);
  if (isDashboardHost()) {
    // ⚠️ 飞书仪表盘 widget 的 addonConfig 字段总上限 10240 字节；
    // 完整 PluginData 经常超（fields.name/type/options 是大头），会触发
    //   [page-service] create widget failed: addonConfig exceeded maximum length limit [10240]
    // 把运行时可重取的元数据（fieldName/fieldType/options/linkTableId/tableName/linkFieldName）
    // 全部剥离，只保存用户的"决策字段"（visible/required/label/placeholder/defaultValue/readonly）。
    const thinBase: any = serializeConfig(data);
    // ★ 配置打上「所属 base」标记：读取侧（loadConfig）据此识别并丢弃
    //   其他多维表格串进来的配置（跨 base 污染防线，见 isForeignConfig）。
    try {
      const baseId = await getBaseId();
      if (baseId) thinBase.baseId = baseId;
    } catch {
      /* 拿不到 baseId 则不写标记（读取侧对无标记配置放行兼容） */
    }
    // ★ baseToken（应用模式契约必填）：优先用配置面板选择并存入 data 的，
    //   其次用 appContext 当前已绑定的。
    const baseToken = data.baseToken || getBaseToken() || undefined;
    if (baseToken) thinBase.baseToken = baseToken;
    const thin = thinBase;
    const thinBytes = estimateConfigBytes(thin) || -1;
    /**
     * 🔴🔴 10240 字节硬上限**必须显式拦下**（2026-11-06 整改 P0）。
     *
     * 原实现只把字节数打进诊断条，从不参与成败判断。宿主持不下这份 payload 时
     * 直接丢弃，而插件侧因为 saveConfig 没有抛错，依然弹出「✅ 保存成功」——
     * 用户看到的就是「保存了、也提示成功了，可刷新回去还是旧配置」。
     *
     * 这里改为**在写入之前**判定：超限立即抛错，让 UI 如实显示失败原因，
     * 而不是把一份注定被丢弃的配置交给宿主。
     */
    const sizeVerdict = judgeConfigSize(thinBytes);
    if (sizeVerdict.over) {
      const msg = describeSizeOverflow(sizeVerdict, data?.forms?.length ?? 0);
      console.error('[config] 配置体积超过宿主上限，拒绝保存:', sizeVerdict);
      throw new Error(msg);
    }
    if (sizeVerdict.near) {
      console.warn(
        `[config] 配置体积已接近宿主上限 10240 B（${sizeVerdict.bytes} B，${sizeVerdict.percent}%），再增加子表/规则很可能超限`
      );
    }
    try {
      const firstForm = data?.forms?.find((f) => f?.mainTable?.tableId);
      const mainTableId = firstForm?.mainTable?.tableId;

      // ★ 跨 Base 强校验：配置中引用的**所有**表都必须存在于当前绑定的 base 内。
      //   配置 UI 的表列表本来就来自绑定 base 的实例，这里是保存前的最后防线。
      //   ⚠️ 必须覆盖全部表单 —— dataConditions 现在声明的是全表单引用集，
      //   若校验只看第一份表单，多表单场景会把 base 里不存在的表也声明出去，
      //   宿主侧表现可能是「配置数据发生变更」或直接拒绝保存。
      if (baseToken) {
        const allIds = collectDeclaredTableIds(data?.forms ?? []);
        // ★ 选项引用的源表同样必须在本 base 内：插件以「打开者」的身份读源表记录，
        //   跨 base 或不属于本多维表格的源表在发布后必然读不到（选项为空/报错）。
        if (allIds.length > 0) {
          try {
            // 🔴 必须用严格绑定：若拿宿主默认 base 来校验，配置里合法的表会被
            //    判成「不属于已选择的多维表格」→ 保存被无理由拦下。
            //    未绑定时无法判定，跳过校验（容错），而不是用错 base 下结论。
            const { base: cb, bound: cbound } = getBaseStrict();
            if (!cbound || !cb) throw new Error('__base_unbound__');
            const metas = await cb.getTableMetaList();
            const inBase = new Set(metas.map((t) => t.id));
            const outsiders = allIds.filter((id) => !inBase.has(id));
            if (outsiders.length > 0) {
              const baseName = getBaseName();
              throw new Error(
                `以下数据表不属于当前数据源多维表格${baseName ? `「${baseName}」` : ''}（${outsiders.join('、')}）。` +
                  `这些表很可能属于另一个多维表格 —— 如果你刚切换了数据源，请重新选择主表/子表；` +
                  `否则请重新选择正确的数据源后再配置`
              );
            }
          } catch (ve) {
            if (ve instanceof Error && ve.message.includes('不属于已选择的多维表格')) throw ve;
            console.warn('[config] 表归属校验时 base 不可达，跳过校验:', ve);
          }
        }
      }

      // ★ dataConditions = 「主表一条 + baseToken」（应用插件授权契约）。
      //
      // 🔴 应用插件官方契约（《App 插件开发指南》）：
      //   「应用模式会根据插件保存的「多维表格」和「数据表」授权当前应用读取该表格数据」
      //   「dataConditions ... 当前版本仅支持一组条件」
      //   即：dataConditions 只放主表一条（tableId + baseToken）授权「读这一张表的数据」。
      //   子表靠主表的关联字段（link）连带授权；引用选项源表若需直读，也必须以 link
      //   关联主表（飞书原生「引用选项」正是 link + lookup 的模型）。
      //   之前把 dataConditions 当「多表声明」，塞主表+子表+源表多条，宿主只留主表一条
      //   （线上诊断「宿主持有 1 张表」），源表未授权 → 刷新进 View 态读源表 permission denied。
      const dataConditions = buildDataConditions(
        data?.forms ?? [],
        mainTableId,
        baseToken
      );

      let saveState = 'unknown';
      try {
        saveState = String((getDashboard() as any).state ?? 'unknown');
      } catch {
        /* ignore */
      }
      console.log(
        '[config] 保存 dashboard.state =', saveState,
        '｜ baseToken =', baseToken ? `...${baseToken.slice(-6)}` : '(无)',
        '｜ thin字节数:', thinBytes, '（完整形态原本:', fullBytes, 'B）'
      );

      const fullPayload: Record<string, unknown> = {
        customConfig: thin,
        dataConditions,
      };
      // 把本次保存 payload 写到 localStorage：配置态若保存成功但 View 态失败，
      // 用户刷新回配置态后仍能看到上一次保存的真实参数，便于排查。
      try {
        const payloadBaseId = await getBaseId();
        localStorage.setItem(
          '__plugin_last_save_payload__',
          JSON.stringify({
            schemaVersion: 1,
            time: new Date().toISOString(),
            payload: {
              customConfigLength: JSON.stringify(thin).length,
              dataConditions,
            },
            customConfig: thin,
            fullBytes,
            thinBytes,
            mainTableId,
            formId: firstForm?.id ?? null,
            // ★ base 隔离：localStorage 按插件域名存储、跨所有多维表格共享，
            //   重放前必须校验 baseId，防止把别的 base 的配置重放到当前 base。
            baseId: payloadBaseId || undefined,
          })
        );
      } catch {
        /* ignore */
      }

      // —— 单次保存 + 有界重试（最多 3 次，仅显式失败时重试）——
      const MAX_ATTEMPTS = 3;
      let saved = false;
      let attempts = 0;
      let lastErr = '';
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        attempts = attempt;
        try {
          const r = await (getDashboard() as any).saveConfig(fullPayload);
          console.log(`[config] 第${attempt}次 saveConfig 返回:`, r);
          if (r === false) {
            lastErr = 'dashboard.saveConfig 返回 false';
          } else {
            saved = true;
            break;
          }
        } catch (e) {
          lastErr = String((e as Error)?.message ?? e);
          console.warn(`[config] 第${attempt}次 saveConfig 异常:`, e);
        }
        if (attempt < MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (!saved) {
        throw new Error(`保存失败（已尝试 ${MAX_ATTEMPTS} 次）：${lastErr || '未知错误'}`);
      }

      // ★ base 持久化备份：dev 模式下宿主 widget 配置不保证跨 F5 持久化，
      //   把 thin + dataConditions 备份到飞书 base（setData 按 base 维度持久化，
      //   不受页面刷新影响）。刷新后 loadConfig 会自动从这里捞回并写回宿主。
      //   备份同样带 baseId —— bridge 数据按 base 隔离，但多打一层标记双保险。
      try {
        const backupBaseId = await getBaseId();
        await getBridge().setData(
          BACKUP_KEY,
          JSON.stringify({
            time: new Date().toISOString(),
            baseId: backupBaseId || undefined,
            baseToken: baseToken || undefined,
            customConfig: thin,
            dataConditions,
          })
        );
        console.log('[config] base 备份写入成功');
      } catch (be) {
        console.warn('[config] base 备份写入失败（可忽略，非致命）:', be);
      }

      /**
       * 🔴🔴 保存后自校验：**写入 = 读回**才允许报成功（2026-11-06 整改 P0）。
       *
       * 原实现把读回结果只写进 localStorage 供人查看，**不做比较、不抛错、
       * 不影响返回值**。于是「宿主丢弃了这次写入」与「保存成功」在界面上完全同形，
       * 这是「保存了、也提示成功了，可刷新回去还是旧配置」能长期存在的根本原因。
       *
       * 现在：把宿主读回的 customConfig 与刚写入的做**归一化结构比对**
       * （stableStringify，键顺序无关 —— 宿主会重新序列化对象，直接比字符串会误报）。
       *   · 一致        → 真成功，正常返回；
       *   · 不一致/读回失败 → 抛错，让 UI 显示「宿主未接受本次配置」。
       *
       * ⚠️ 给宿主留出消化时间：saveConfig 是异步落库，读完立刻读可能拿到旧快照。
       *   先等一小段，再比对；仍不一致才判定失败（避免把时序抖动误判成失败）。
       */
      let finalReadback: { ok: boolean; ccLen: number; dataConditions: unknown; err?: string } = {
        ok: false,
        ccLen: 0,
        dataConditions: null,
      };
      let verified = false;
      /** 读回并比对一次；返回是否一致 */
      const readbackMatches = async (): Promise<{ matched: boolean; err?: string }> => {
        try {
          const cfg: any = await (getDashboard() as any).getConfig();
          const cc = cfg?.customConfig;
          const dc: any[] = cfg?.dataConditions ?? [];
          finalReadback = {
            ok: true,
            ccLen: typeof cc === 'string' ? cc.length : cc ? JSON.stringify(cc).length : 0,
            dataConditions: dc,
          };
          const parsed = parseCustomConfig(cc);
          const matched = parsed != null && sameContent(parsed, thin);
          console.log('[config] 保存后校验：宿主读回', finalReadback, '｜结构一致 =', matched);
          return { matched };
        } catch (e) {
          const msg = String((e as Error)?.message ?? e);
          finalReadback = { ok: false, ccLen: 0, dataConditions: null, err: msg };
          console.log('[config] 保存后校验：读回 getConfig 失败:', msg);
          return { matched: false, err: msg };
        }
      };
      // 第一次：立刻读（多数宿主此时已落库，省掉无谓等待）
      let check = await readbackMatches();
      verified = check.matched;
      // 第二次：留消化时间再读，只在第一次不一致时做，避免每次保存都白等
      if (!verified) {
        await new Promise((res) => setTimeout(res, 600));
        check = await readbackMatches();
        verified = check.matched;
      }

      let finalState = saveState;
      try {
        finalState = String((getDashboard() as any).state ?? saveState);
      } catch {
        /* ignore */
      }
      try {
        localStorage.setItem(
          '__plugin_last_save_readback__',
          JSON.stringify({
            time: new Date().toISOString(),
            readback: finalReadback,
            verified,
            reSaved: attempts - 1,
            phaseInfo: attempts > 1 ? `重试${attempts - 1}次后成功` : '单次保存成功',
            saveState,
            finalState,
            expectedTables: dataConditions.length,
            thinBytes,
          })
        );
      } catch {
        /* ignore */
      }

      /**
       * 自校验失败 → 明确报错。措辞要能直接指向下一步动作，
       * 不要只说「保存失败」（用户无法判断该改什么）。
       */
      if (!verified) {
        const why = check.err
          ? `宿主读回配置时出错：${check.err}`
          : finalReadback.ccLen === 0
            ? '宿主读回的 customConfig 为空（配置可能被丢弃）'
            : `宿主读回的 customConfig 与本次写入不一致（写入 ${thinBytes} B，读回 ${finalReadback.ccLen} B）`;
        throw new Error(
          `保存未被宿主接受：${why}。` +
            `插件已如实报告，不会假装成功。请重试一次；若持续出现，请留意是否配置体积接近 10240 B 上限（本次 ${thinBytes} B）。`
        );
      }

      const parts: string[] = [];
      if (thinBytes >= 0) parts.push(`序列化后 ${thinBytes} B`);
      if (attempts > 1) parts.push(`重试${attempts - 1}次后成功`);
      parts.push(`state:${saveState}→${finalState}`);
      parts.push('已读回校验');
      return { storage: 'dashboard', warning: parts.join(' · ') };
    } catch (e) {
      const errMsg = (e as Error)?.message ?? String(e);
      console.error('[config] dashboard.saveConfig 失败，完整错误:', e);
      /**
       * ★ 自校验失败、体积超限这两类是我们**主动判定**的失败，必须原样上抛，
       *   绝不能被下面「宿主 API 不可用 → 降级 bridge/localStorage」的分支吞掉。
       *   否则会出现最糟的形态：真实宿主里配置被丢弃，插件却默默存到 localStorage
       *   并报「保存成功」，用户以为已发布、实际宿主里还是旧配置。
       */
      if (isDeclaredFailure(e)) throw e;
      // 不根据 import.meta.env.DEV 静默回退 —— 用户可能通过 dev server 地址
      // 加载到真实仪表盘宿主中（此时 DEV=true 但确实有真实宿主）。
      // 统一抛出错误，由 UI 层展示给用户；仅在明确无宿主 API 时才降级。
      const isNoHostError =
        errMsg.includes('not available') ||
        errMsg.includes('not a function') ||
        errMsg.includes('undefined');
      if (isNoHostError) {
        console.warn('[config] 宿主 API 不可用（非真实仪表盘环境），降级到 bridge/localStorage');
      } else {
        // 真实宿主但 saveConfig 调用失败（参数错/权限/网络等），必须向上抛出
        throw new Error(`dashboard.saveConfig 失败：${errMsg}`);
      }
    }
  }

  try {
    // bridge 没有 10240 字节限制，但为保持持久化层一致，也用瘦身形态写入
    const thinBridge: any = serializeConfig(data);
    try {
      const baseId = await getBaseId();
      if (baseId) thinBridge.baseId = baseId;
    } catch {
      /* ignore */
    }
    await getBridge().setData(CONFIG_STORAGE_KEY, JSON.stringify(thinBridge));
    return { storage: 'bridge' };
  } catch (e) {
    console.warn('[config] bridge.setData 失败，回退到本地存储:', e);
  }

  if (LS_OK) {
    try {
      // localStorage 直接存完整 data（dev 调试用，不考虑大小），方便人肉 inspect
      let dataWithBase: PluginData = data;
      try {
        const baseId = await getBaseId();
        if (baseId) dataWithBase = { ...data, baseId };
      } catch {
        /* ignore */
      }
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(dataWithBase));
      return {
        storage: 'local',
        warning: '开发模式：bridge.setData 不可用，已保存到本地存储（iframe localStorage）。正式发布后会自动使用云端存储。',
      };
    } catch (e) {
      console.error('[config] localStorage 写入失败:', e);
      throw new Error(`保存失败：bridge 与本地存储均不可用 (${(e as Error)?.message ?? String(e)})`);
    }
  }
  throw new Error('保存失败：bridge 不可用且当前环境不支持 localStorage');
}

/**
 * ⛔ 已删除：`repairDashboardConfigFromLastSave()` / `loadSavedPayload()`
 *    （2026-11-06 配置持久化整改，用户明确同意删除）
 *
 * 它们原本是 dev 专用补丁：F5 后宿主 widget 配置「可能」丢失时，
 * 把 localStorage 里的 `__plugin_last_save_payload__` **原样重放**回宿主。
 *
 * 为什么必须删（它反而是「刷新后配置退回旧版」的嫌疑人）：
 *   ① 触发条件极宽 —— 只要 localhost + dashboard + View 态就无条件重放，
 *      **不比对宿主当前配置是否真的丢失**。于是「第二次保存成功、宿主里是新配置」
 *      也会被这份快照覆盖回旧版，表现为「改了配置、刷新后又回到第一次的配置」。
 *   ② 它自称有 baseId 隔离防跨表污染，但 `getBaseId()` 依赖 SDK 的
 *      `IBase.getBaseId()` —— 该接口在 SDK 里**不存在**，恒返回空串，
 *      所有 `foreign()` 判定恒为「放行」，隔离形同虚设。
 *   ③ 生产环境本来就不走它（`isLocalDevHost()` 为 false），删除对线上零影响，
 *      只消除 dev 环境里「本地测试行为与线上不一致」这个最大干扰项。
 *
 * 现在保存的正确性由**保存后自校验**保证（写入 ≡ 读回才报成功），
 * 宿主真丢配置时会如实报错，不再需要「猜着重放」。
 */

/** dev 模式宿主配置丢失时，从 base 备份捞回并写回宿主。
 *  ★ 仅限本地开发环境：生产环境宿主 KV 持久可靠，getConfig 为空就意味着
 *  「新 widget 尚未配置」——此时从备份恢复会把旧 widget / 其他表单的配置注入进来，
 *  正是「云端部署后每次进配置都保留上次配置」和「跨多维表格串配置」的根源。 */
async function tryRestoreFromBaseBackup(): Promise<PluginData | null> {
  if (!isLocalDevHost()) return null;
  try {
    const b = await getBridge().getData(BACKUP_KEY);
    if (!b) return null;
    const obj = typeof b === 'string' ? JSON.parse(b) : b;
    if (!obj?.customConfig) return null;
    // base 隔离双保险（bridge 数据本身按 base 隔离，这里防异常共享场景）
    try {
      const current = await getBaseId();
      if (obj.baseId && current && obj.baseId !== current) {
        console.warn('[config] base 备份属于其他多维表格（baseId 不匹配），跳过恢复');
        return null;
      }
    } catch {
      /* ignore */
    }
    const reparsed = asData(obj.customConfig);
    if (!reparsed) return null;
    // 写回宿主，触发宿主重新校验（这次配置是从上次成功保存完整保留的）
    try {
      await (getDashboard() as any).saveConfig({
        dataConditions: obj.dataConditions,
        customConfig: obj.customConfig,
      });
    } catch (e) {
      console.warn('[config] 从 base 恢复时写回宿主失败（继续尝试返回数据）:', e);
    }
    return await hydrateConfig(reparsed);
  } catch {
    return null;
  }
}

/** 清空配置（dashboard + bridge + localStorage 都清） */
export async function clearConfig(): Promise<void> {
  if (isDashboardHost()) {
    try {
      // 同样只传 customConfig，dataConditions 交给 SDK 兜底
      await (getDashboard() as any).saveConfig({ dataConditions: [], customConfig: { forms: [] } });
    } catch {
      /* ignore */
    }
  }
  try {
    await getBridge().setData(CONFIG_STORAGE_KEY, null);
  } catch {
    /* ignore */
  }
  if (LS_OK) {
    try {
      localStorage.removeItem(CONFIG_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
}
