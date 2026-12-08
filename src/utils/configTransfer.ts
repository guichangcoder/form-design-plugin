/**
 * 配置的「导出 / 导入」—— 纯逻辑层（Node 可直接 import，不依赖任何 SDK）。
 *
 * 🔴 为什么要有导出/导入：
 *   配置只存在飞书 dashboard 的 customConfig 里，一次性、不可携带：
 *     · 迁移：把调好的配置搬到另一个 Base / 另一个仪表盘 → 只能逐项重配；
 *     · 备份：配置被误改后**无法回滚**（宿主侧没有历史版本）；
 *     · 复用：相似业务的表单无法「套模板」。
 *
 * 本模块负责两件事，都是纯函数，便于回归直接调用：
 *   ① `buildExportPayload`  —— 把当前配置整理成可下载的导出对象
 *   ② `parseImportPayload`  —— 把用户选的文件内容解析 + 校验成可导入的配置
 *
 * 导入校验的三条红线（缺一条就会「成功导入一份用不了的配置」）：
 *   ① 必须是本插件导出的结构（magic + version 双校验，避免用户选错文件）；
 *   ② 结构必须可解析（forms 是非空数组，主表 tableId 存在）；
 *   ③ **表必须存在**：引用的表若不在当前 Base 里，导入后必然读不到数据
 *      （保存时也会被跨 Base 强校验拦下）。这一条只在拿得到 Base 元信息时生效，
 *      拿不到时**跳过并如实说明**，绝不误拦（与 saveConfig 的容错口径一致）。
 */
import { FormPluginConfig, PluginData } from '../types';
import { MAX_LIST_DETAIL_FIELDS } from '../utils/recordListDisplay';

/** 导出文件的格式标识（写入 json 的 `$schema`，导入时据此确认「这是我们导出的文件」） */
export const EXPORT_SCHEMA = 'feishu-form-plugin-config';
/** 导出文件格式版本（与 CONFIG_VERSION 解耦：前者是「文件格式」，后者是「配置结构」） */
export const EXPORT_FILE_VERSION = 1;

/** 导出的文件名前缀（时间戳在下载时拼） */
export const EXPORT_FILE_PREFIX = '表单插件配置';

/** 导出对象：一个带自描述头的瘦身配置 */
export interface ConfigExportPayload {
  /** 固定标识，导入时用于确认文件来源 */
  $schema: string;
  /** 文件格式版本 */
  $fileVersion: number;
  /** 导出时间（ISO 字符串，仅供人看） */
  $exportedAt: string;
  /** 插件配置结构版本（= 导出时 CONFIG_VERSION） */
  $configVersion: string;
  /** 数据源 baseToken（导入时用于提示「是否同一个多维表格」） */
  $baseToken?: string;
  /** 瘦身后的配置本体（与写入宿主 customConfig 的形态一致） */
  config: unknown;
}

/**
 * 构造导出对象。
 *
 * ⚠️ 传入的 `thin` 必须是 **serializeConfig() 的结果**（瘦身形态）：
 *   ① 它是写入宿主的真实形态，字节数才有参考意义；
 *   ② 完整形态里的 options 等元数据在导入时会由 hydrateConfig 从 Base 重新补齐，
 *      导出它们纯属膨胀文件体积、并在跨 Base 导入时产生误导。
 *
 * @param thin       已经过 serializeConfig 的配置（瘦身形态）
 * @param opts.configVersion  当前配置结构版本（CONFIG_VERSION）
 * @param opts.baseToken      数据源标识（可选，仅用于导入时的提示）
 * @param opts.now           注入当前时间（便于测试固定输出）
 */
export function buildExportPayload(
  thin: unknown,
  opts: { configVersion: string; baseToken?: string; now?: Date }
): ConfigExportPayload {
  return {
    $schema: EXPORT_SCHEMA,
    $fileVersion: EXPORT_FILE_VERSION,
    $exportedAt: (opts.now ?? new Date()).toISOString(),
    $configVersion: opts.configVersion,
    ...(opts.baseToken ? { $baseToken: opts.baseToken } : {}),
    config: thin,
  };
}

/** 导出文件名（含时间戳，便于同一目录下多次导出不互相覆盖） */
export function buildExportFileName(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${EXPORT_FILE_PREFIX}_${stamp}.json`;
}

/** 导入解析结果 */
export interface ParseImportResult {
  /** 解析成功时的配置（瘦身形态，待 hydrate + 保存） */
  config?: PluginData;
  /** 失败原因（成功时为空） */
  error?: string;
  /** 非致命警告（例如「表可能不属于当前多维表格」），成功时也可能有 */
  warnings: string[];
  /** 导出信息（用于「这份文件是什么时候、从哪个表导出的」提示） */
  meta?: { exportedAt?: string; configVersion?: string; baseToken?: string };
}

/**
 * 解析并校验导入文件的内容。
 *
 * @param raw     文件文本内容
 * @param opts.tableIdsInBase  当前 Base 里存在的表 ID 集合；
 *                             传 `null` 表示**无从获知**（base 未绑定/不可达）→ 跳过表存在性校验。
 *
 * 设计取舍：宁可「少拦」也不「误拦」。拿不到 Base 元信息时不阻断导入 ——
 * 因为「导入的配置里引用的表不属于当前 Base」这件事，保存时还有一道跨 Base 强校验兜底，
 * 而误拦会让「离线看配置」「先导入再选数据源」这类正常操作直接做不了。
 */
export function parseImportPayload(
  raw: string,
  opts: { tableIdsInBase: Set<string> | null }
): ParseImportResult {
  const warnings: string[] = [];

  // ---- ① 文本解析 ----
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    return { error: `文件不是合法的 JSON：${(e as Error)?.message ?? String(e)}`, warnings };
  }
  if (!obj || typeof obj !== 'object') {
    return { error: '文件内容不是一个对象，无法识别为配置导出文件', warnings };
  }

  // ---- ② 来源与格式校验 ----
  // 兼容两种输入：
  //   A. 本插件导出的带 $schema 头的文件（标准路径）
  //   B. 直接是把 customConfig 原样存下来的裸配置（用户从宿主里拷出来的情况）
  let config: any;
  let meta: ParseImportResult['meta'];
  if (obj.$schema !== undefined || obj.$fileVersion !== undefined) {
    if (obj.$schema !== EXPORT_SCHEMA) {
      return {
        error:
          `这个文件不是本插件导出的配置（标识为「${String(obj.$schema)}」，应为「${EXPORT_SCHEMA}」）。` +
          `请确认你选择的是「导出配置」下载的 .json 文件。`,
        warnings,
      };
    }
    const fv = Number(obj.$fileVersion);
    if (!Number.isFinite(fv) || fv > EXPORT_FILE_VERSION) {
      return {
        error:
          `这个文件的格式版本为 ${String(obj.$fileVersion)}，高于当前插件支持的 ${EXPORT_FILE_VERSION}。` +
          `请升级插件后再导入。`,
        warnings,
      };
    }
    config = obj.config;
    meta = {
      exportedAt: typeof obj.$exportedAt === 'string' ? obj.$exportedAt : undefined,
      configVersion: typeof obj.$configVersion === 'string' ? obj.$configVersion : undefined,
      baseToken: typeof obj.$baseToken === 'string' ? obj.$baseToken : undefined,
    };
  } else if (obj.forms !== undefined) {
    // 裸配置：给一条提示，但仍允许导入（很多用户是从宿主里直接拷出来的）
    config = obj;
    warnings.push('这个文件没有导出头（可能是直接拷贝的配置），已按裸配置解析。');
  } else {
    return {
      error: '无法识别这个文件：既没有导出标识（$schema），也没有配置主体（forms）。',
      warnings,
    };
  }

  // ---- ③ 结构校验 ----
  if (!config || typeof config !== 'object' || !Array.isArray(config.forms)) {
    return { error: '配置主体缺少 forms 数组，无法导入。', warnings, meta };
  }
  if (config.forms.length === 0) {
    return { error: '配置里一份表单都没有，导入它没有意义。', warnings, meta };
  }
  // 逐份表单必须是对象；非对象项直接剔除（防止手改坏的文件把 undefined 灌进表单列表）。
  const forms: FormPluginConfig[] = (config.forms as any[]).filter(
    (f) => f && typeof f === 'object'
  );
  if (forms.length === 0) {
    return { error: '配置里的 forms 没有一项是合法表单对象，无法导入。', warnings, meta };
  }
  // 没有主表的表单导入后不可用（saveConfig 也会拒绝），但**不阻断整个导入**：
  // 用户可能只需其中几份表单，其余稍后补配。给警告即可。
  const noMain = forms.filter((f) => !f?.mainTable?.tableId);
  if (noMain.length === forms.length) {
    return {
      error: `配置里 ${forms.length} 份表单都没有主表（tableId 为空），导入后无法使用。`,
      warnings,
      meta,
    };
  }
  if (noMain.length > 0) {
    warnings.push(`有 ${noMain.length} 份表单缺主表，导入后需要重新选择主表。`);
  }

  const imported: PluginData = {
    forms,
    defaultFormId:
      typeof config.defaultFormId === 'string' && config.defaultFormId
        ? config.defaultFormId
        : undefined,
    /**
     * 🔴🔴 表单级「客户档案录入接口」注册表必须**原样带回**（2026-12-07 缺陷修复）。
     *
     * 它在数据模型上属**整份配置的顶层**（`PluginData.customerApis`），不在任何一份
     * `FormPluginConfig` 里。构造 `imported` 时若漏掉这一步，会形成一条闭合的丢数据链：
     *   导出（含接口）→ 导入解析时丢弃 → 保存（整份覆盖）→ 接口配置彻底消失。
     *   用户看到的是「导出/导入成功，但导入进来的部署里所有客户档案录入字段报接口不可用」。
     *
     * 兜底：早期形态可能把注册表挂在某份表单上（`FormPluginConfig.customerApis`），
     *   一并兼容取回，避免老导出文件导入后接口丢失。
     */
    ...(config.customerApis !== undefined || forms.some((f) => f?.customerApis)
      ? {
          customerApis:
            config.customerApis ?? forms.find((f) => f?.customerApis)?.customerApis,
        }
      : {}),
  };

  // ---- ④ 表存在性校验（仅在拿得到 Base 元信息时） ----
  if (opts.tableIdsInBase) {
    const ids = collectConfigTableIds(imported);
    const outsiders = ids.filter((id) => !opts.tableIdsInBase!.has(id));
    if (outsiders.length > 0) {
      // 不直接判失败：用户可能是「先导入、再切换数据源」，或这份文件本就来自另一个表。
      // 用一个明确警告让用户自己决定，保存时的跨 Base 强校验会做最终兜底。
      warnings.push(
        `配置引用了 ${outsiders.length} 张当前多维表格里不存在的表（${outsiders
          .slice(0, 3)
          .join('、')}${outsiders.length > 3 ? ' 等' : ''}）。` +
          `如果你导入的配置来自另一个多维表格，请先切换数据源，导入后再重新选择主表/子表。`
      );
    }
  } else {
    warnings.push('当前未能读取多维表格的表清单，已跳过「表是否存在」校验（保存时仍会强校验）。');
  }

  return { config: imported, warnings, meta };
}

/**
 * 收集一份配置里引用的**全部**表 ID（主表 + 子表 + 选项引用源表 + 人员名册源表）。
 *
 * 与 utils/dataConditions.ts::collectDeclaredTableIds 的取表口径**必须一致** ——
 * 那边是「保存时向宿主声明的授权集」，这边是「导入时的存在性校验集」，
 * 两处口径若不同，就会出现「导入时说表都在、保存时却报不属于本表」。
 * 之所以不直接 import 那个函数：它的入参是更宽的结构类型且带业务注释，
 * 这里独立实现一遍（很短）以保证本模块零依赖、可被 Node 直接 import。
 *
 * 🔴 2026-12-03 修正：**补齐了 `personRef.tableId`**。
 *   此前这里只收集 `optionRef.tableId`，而 dataConditions.ts 那边早已把
 *   `personRef` 一并收集 —— 两处口径不一致，会导致「名册表跨了 Base 时导入
 *   不报警告、保存时才被拦」的割裂体验。本次统一。
 *
 * ⚠️ `customerLookup` **不在本口径内**：它引用的是外部 HTTP 接口（自建代理），
 *   不是多维表格里的表，因此没有任何 tableId 可收集。
 */
export function collectConfigTableIds(data: PluginData | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id?: string | null) => {
    const v = typeof id === 'string' ? id.trim() : '';
    if (!v || seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  /** 字段上的只读引用表（optionRef / personRef）—— 与 dataConditions 同口径 */
  const pushFieldRefs = (fields: unknown[] | null | undefined) => {
    for (const f of fields ?? []) {
      const ff = f as { optionRef?: { tableId?: string }; personRef?: { tableId?: string } } | null;
      push(ff?.optionRef?.tableId);
      push(ff?.personRef?.tableId);
    }
  };
  for (const form of data?.forms ?? []) {
    if (!form) continue;
    push(form.mainTable?.tableId);
    pushFieldRefs(form.mainTable?.fields);
    for (const sub of form.subTables ?? []) {
      push(sub?.tableId);
      pushFieldRefs(sub?.fields);
    }
  }
  return out;
}

/**
 * 导入前的「摘要」：让用户在二次确认弹窗里能看清
 * 「这份文件里有几份表单、几张表、什么版本、什么时候导出的」。
 */
export interface ImportSummary {
  formCount: number;
  tableCount: number;
  fieldCount: number;
  subTableCount: number;
  configVersion?: string;
  exportedAt?: string;
  /** 与当前配置相比，将覆盖掉几份表单 */
  replacedFormCount: number;
}

export function summarizeImport(
  imported: PluginData,
  current: PluginData | null | undefined,
  meta?: ParseImportResult['meta']
): ImportSummary {
  const forms = imported.forms ?? [];
  let fieldCount = 0;
  let subTableCount = 0;
  for (const f of forms) {
    fieldCount += f?.mainTable?.fields?.length ?? 0;
    for (const s of f?.subTables ?? []) {
      subTableCount += 1;
      fieldCount += s?.fields?.length ?? 0;
    }
  }
  return {
    formCount: forms.length,
    tableCount: collectConfigTableIds(imported).length,
    fieldCount,
    subTableCount,
    configVersion: meta?.configVersion,
    exportedAt: meta?.exportedAt,
    replacedFormCount: current?.forms?.length ?? 0,
  };
}

/** 供 UI 复用：把 MAX_LIST_DETAIL_FIELDS 透出（导入后截断口径与全局一致，避免「导入后第 3 个字段消失」） */
export { MAX_LIST_DETAIL_FIELDS };
