/**
 * 关联字段「recordId → 显示文本」的**批量解析服务**（进程内缓存）。
 *
 * 🔴 要解决的线上问题（用户截图反馈）：
 *   编辑 / 查看记录时，关联字段显示成一串 `recvw0QDZX442f`。
 *
 * 根因：`cellToFormValue` 把关联单元格 `{text, recordIds}` 转成 `recordIds: string[]`
 * （因为表单控件 LinkSelector 认的是 recordId 数组），到渲染时手上只有 id。
 *
 * 三条硬约束（为什么不是「每个控件自己去捞」）：
 *   ① **批量**：一条记录的关联字段可能有 5~10 个，逐字段请求 = N 次往返；
 *      按表批量 + 去重后通常只需 1~2 次。
 *   ② **缓存**：同一目标表的记录在主表字段、子表多行里反复出现（如「客户」「产品」），
 *      缓存后整屏只解析一次；切换记录时命中缓存直接出文本，不闪 id。
 *   ③ **不缓存失败**：解析失败（无权限 / 网络）绝不写缓存 —— 否则一次抖动会
 *      固化成「这个记录永远没有名字」，刷新前都不再重试（本项目已多次踩这个坑）。
 *
 * 与 utils/linkLabel.ts 的分工：
 *   - 纯逻辑（该解析哪些 id、如何拼缓存键）在 utils/linkLabel.ts，Node 可测；
 *   - 真正取数（getRecordsByIds + 主字段定位 + 缓存写入）在本文件。
 */
import { getTableStrict } from './appContext';
import { stringifyCellValue } from '../utils/cellText';
import { linkLabelKey } from '../utils/linkLabel';

/**
 * 单次 `getRecordsByIds` 的批量大小。
 * SDK 文档写「单次上限 1000」，这里刻意取 200（与项目其它读路径一致）：
 * 单批越小，一批失败时丢失的标签越少，可重试粒度越细。
 */
export const LINK_LABEL_BATCH = 200;

/** recordId → 主字段文本（键 = linkLabelKey(tableId, recordId)） */
const labelCache = new Map<string, string>();
/** 表 → 主字段 ID（Promise 缓存；读不到不缓存，允许重试） */
const primaryFieldCache = new Map<string, Promise<string>>();

/**
 * 同步读取已缓存的标签。
 * 渲染函数里只能同步读 —— 这也是「批量解析一次、渲染 N 次零成本」的前提。
 */
export function getCachedLinkLabel(tableId: string, recordId: string): string | undefined {
  if (!tableId || !recordId) return undefined;
  return labelCache.get(linkLabelKey(tableId, recordId));
}

/**
 * 写入已确定的标签（供 LinkSelector 把下拉候选里的文本回填缓存）。
 * 只接受非空文本 —— 空串不是「文本」，不该占用缓存位。
 */
export function primeLinkLabels(
  tableId: string,
  entries: ReadonlyArray<{ recordId: string; text: string }>
): void {
  if (!tableId) return;
  for (const e of entries) {
    if (!e?.recordId || !e.text) continue;
    labelCache.set(linkLabelKey(tableId, e.recordId), e.text);
  }
}

/** 清空缓存（切换 base / 记录被改写后调用，避免显示旧名字） */
export function clearLinkLabelCache(tableId?: string): void {
  if (!tableId) {
    labelCache.clear();
    primaryFieldCache.clear();
    return;
  }
  const sep = '\u0000';
  for (const k of [...labelCache.keys()]) {
    if (k.startsWith(`${tableId}${sep}`)) labelCache.delete(k);
  }
  primaryFieldCache.delete(tableId);
}

/** 取目标表的主字段（索引列）ID；读不到时返回空串且**不缓存** */
function getPrimaryFieldId(tableId: string): Promise<string> {
  let p = primaryFieldCache.get(tableId);
  if (p) return p;
  p = (async () => {
    try {
      const table = await getTableStrict(tableId);
      const metas: any[] = await table.getFieldMetaList();
      const primary = metas.find((m) => m?.isPrimary) ?? metas[0];
      const id = (primary?.id as string) ?? '';
      if (!id) primaryFieldCache.delete(tableId); // 拿不到 → 允许下次重试
      return id;
    } catch (e) {
      primaryFieldCache.delete(tableId);
      console.warn(
        `[linkLabel] 读取目标表主字段失败：表=${tableId} 错误=${(e as Error)?.message ?? String(e)}`
      );
      return '';
    }
  })();
  primaryFieldCache.set(tableId, p);
  return p;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * 批量解析「关联 recordId → 目标表主字段文本」。
 *
 * @param tableId 关联的目标表 ID（必须来自字段配置的 `linkTableId`）
 * @param recordIds 待解析的记录 ID（内部去重，已缓存的不会再请求）
 * @returns recordId → 文本；**解析不到的 id 不出现在 Map 里**（由调用方决定占位方式）
 *
 * ⚠️ 不抛异常：任何失败都降级为「少几个标签」，绝不因为关联表读不到而让整条记录打不开。
 */
export async function resolveLinkLabels(
  tableId: string,
  recordIds: readonly string[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!tableId || !recordIds?.length) return out;

  const uniq = [...new Set(recordIds.filter((x): x is string => typeof x === 'string' && !!x))];

  // 已缓存的先填（同步路径，命中率高）
  const need: string[] = [];
  for (const id of uniq) {
    const hit = labelCache.get(linkLabelKey(tableId, id));
    if (hit) out.set(id, hit);
    else need.push(id);
  }
  if (need.length === 0) return out;

  const primaryFieldId = await getPrimaryFieldId(tableId);
  /**
   * 主字段取不到 → **不去猜**（例如退回用第一个字段）。
   * 猜错字段会把「金额」「日期」当成记录名显示，比显示 id 更误导。
   */
  if (!primaryFieldId) return out;

  let table: any;
  try {
    table = await getTableStrict(tableId);
  } catch (e) {
    console.warn(
      `[linkLabel] 目标表不可访问，本次跳过标签解析：表=${tableId} 错误=${(e as Error)?.message ?? String(e)}`
    );
    return out;
  }
  if (typeof table.getRecordsByIds !== 'function') {
    console.warn(`[linkLabel] 宿主不支持 getRecordsByIds，关联字段将无法显示文本：表=${tableId}`);
    return out;
  }

  for (const batch of chunk(need, LINK_LABEL_BATCH)) {
    try {
      const recs: any[] = await table.getRecordsByIds(batch);
      for (const r of recs ?? []) {
        const rid = String(r?.recordId ?? r?.id ?? '');
        if (!rid) continue;
        const text = stringifyCellValue((r?.fields ?? {})[primaryFieldId]);
        /**
         * 文本为空（主字段是空文本 / 主字段本身是关联字段）→ 不写缓存。
         * 写空串会让「本来能显示」的记录被永久认定为「没有名字」。
         */
        if (!text) continue;
        labelCache.set(linkLabelKey(tableId, rid), text);
        out.set(rid, text);
      }
    } catch (e) {
      // ★ 失败不缓存（下次展开 / 下次进入记录时还能重试）
      console.warn(
        `[linkLabel] 批量解析失败（${batch.length} 条）：表=${tableId} 错误=${(e as Error)?.message ?? String(e)}`
      );
    }
  }
  return out;
}