/**
 * 表单草稿的持久化服务（localStorage）。
 *
 * 设计取舍：
 * - **纯本地**，不写服务端、不进数据表 —— 草稿是「未提交的临时内容」，
 *   写服务端会污染业务数据，也不符合「只有提交才正式写入」的需求。
 * - **按 base + 表单 + 用户三重隔离**（见 utils/formDraft.ts::draftStorageKey）；
 *   「编辑已有记录」的草稿再追加 **recordId**，与新建草稿彻底分开。
 * - **静默容错**：localStorage 可能被沙箱禁用 / 配额耗尽（QuotaExceededError）→
 *   读写失败一律不影响表单主流程（草稿是增强功能，绝不能因此让表单不能用）。
 */
import { DraftPayload, draftStorageKey, deserializeDraftRow } from '../utils/formDraft';

/** localStorage 是否可用（部分 webview 沙箱会禁用，或隐私模式抛错） */
export function isDraftStorageAvailable(): boolean {
  try {
    const k = '__draft_probe__';
    localStorage.setItem(k, '1');
    localStorage.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取草稿；不存在 / 解析失败 / 结构不符 / 归属记录不符 → 返回 null（按「无草稿」处理）。
 *
 * @param recordId 传了表示读「该条记录的编辑草稿」；不传表示读「新建草稿」。
 *   ★ 两者互不串位：带 recordId 读时，草稿里的 recordId 必须一致；不带时，草稿必须是新建草稿。
 */
export function loadDraft(
  baseToken: string,
  formId: string,
  userId: string,
  recordId?: string
): DraftPayload | null {
  try {
    const raw = localStorage.getItem(draftStorageKey(baseToken, formId, userId, recordId));
    if (!raw) return null;
    const o = JSON.parse(raw) as DraftPayload;
    if (!o || typeof o !== 'object') return null;
    if (o.formId !== formId) return null; // 防止 key 被手工改串
    /**
     * 🔴 归属自证：key 对了不代表内容归属对。
     *  - 要读「这条记录的草稿」，草稿必须自证它属于这条记录；
     *  - 要读「新建草稿」，草稿绝不能是某条记录的编辑草稿。
     * 缺这一步的话，记录被删/被换后残留的旧草稿会被当成新建内容填进空表单。
     */
    const dRec = o.recordId || '';
    if (recordId) {
      if (dRec !== recordId) return null;
    } else if (dRec) {
      return null;
    }
    return o;
  } catch (e) {
    console.warn('[draft] 读取草稿失败，按无草稿处理:', e);
    return null;
  }
}

/**
 * 保存草稿。
 * @param recordId 传了表示存「该条记录的编辑草稿」，不传表示存「新建草稿」。
 * @returns true=已写入；false=未写入（配额不足 / 存储不可用）。**不抛错**，由调用方决定是否提示。
 */
export function saveDraft(
  baseToken: string,
  formId: string,
  userId: string,
  payload: DraftPayload,
  recordId?: string
): boolean {
  try {
    /**
     * 载荷里的 recordId 必须与 key 的 recordId 一致 —— 否则读取时的归属自证会把这份草稿判废，
     * 表现为「提示已暂存，回来看却没有」。这里强制对齐，不依赖调用方每次都传对。
     */
    const body: DraftPayload = recordId ? { ...payload, recordId } : { ...payload };
    if (!recordId) delete body.recordId;
    localStorage.setItem(
      draftStorageKey(baseToken, formId, userId, recordId),
      JSON.stringify(body)
    );
    return true;
  } catch (e) {
    // QuotaExceededError 等：草稿体积失控（超大文本 / 极多子表行）
    console.warn('[draft] 保存草稿失败（可能超出存储配额）:', e);
    return false;
  }
}

/**
 * 删除草稿（提交/保存成功后调用：草稿使命完成）。
 * @param recordId 传了表示删「该条记录的编辑草稿」，不传表示删「新建草稿」。
 */
export function clearDraft(
  baseToken: string,
  formId: string,
  userId: string,
  recordId?: string
): void {
  try {
    localStorage.removeItem(draftStorageKey(baseToken, formId, userId, recordId));
  } catch (e) {
    console.warn('[draft] 清除草稿失败:', e);
  }
}

/** 草稿 → 主表值（还原 Date 实例等） */
export function draftMainValues(draft: DraftPayload): Record<string, unknown> {
  return deserializeDraftRow(draft.main ?? {});
}

/** 草稿 → 子表值（逐行还原） */
export function draftSubValues(draft: DraftPayload): Record<string, Array<Record<string, unknown>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const [tid, rows] of Object.entries(draft.subs ?? {})) {
    out[tid] = (rows ?? []).map(deserializeDraftRow);
  }
  return out;
}