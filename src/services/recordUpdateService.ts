/**
 * 记录编辑保存服务（提交后修改）。
 *
 * 🔴 与「新建提交 submitForm」的根本差异（务必理解后再改动本文件）：
 *
 * | | 新建 submitForm | 编辑 updateRecord（本文件） |
 * |---|---|---|
 * | 一致性 | 可以「删掉重来」：失败时逆序删除已写记录 | **绝不能整体回滚** —— 回滚等于把用户的原值也搞坏 |
 * | 失败策略 | 补偿删除，结果要么全成、要么全无 | **最小写入 + 精确报告**：告诉用户哪几项已改、哪几项失败 |
 * | 写入范围 | 整条新增 | **只写差异字段**（见 utils/recordEdit.ts::buildMainUpdatePlan） |
 *
 * 为什么「只写差异」是结构性的安全保障：
 * 关于 `setRecord` 是「局部更新」还是「整条覆盖」，SDK 文档未明确写明。
 * 只提交真实改动的字段，在两种语义下都是安全的一侧：
 *   - 若是局部更新 → 无副作用；
 *   - 若是整条覆盖 → 也不会把用户没碰的字段（含附件、只读字段、未渲染字段）清空。
 *
 * 🔴 子表禁止删除：用户明确要求「允许增行，不允许删行」。
 * 因此本文件**没有任何 deleteRecords 调用** —— 删行是不可逆操作，
 * 一旦误判就会造成业务数据丢失。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { FormPluginConfig, FormValues, SubTableConfig } from '../types';
import { getBaseStrict, getTableStrict } from './appContext';
import { convertToSdkFormat } from '../utils/valueConverter';
import { getLinkTargetTableId } from './baseService';
import {
  buildMainUpdatePlan,
  buildSubRowPlan,
  describePlan,
  flattenSubTasks,
  isPermissionDeniedError,
  isRecordNotFoundError,
  MainUpdatePlan,
  SubRowPlan,
  SUB_ROW_RECORD_ID_KEY,
  SubWriteTask,
} from '../utils/recordEdit';
import { extractErrorCode, extractErrorMessage, isAmbiguousError, withWriteRetry } from '../utils/writeRetry';
import { isWritableFieldType } from '../utils/fieldMapper';

const BATCH_SIZE = 200;

/** 单步写入的结果（用于精确报告） */
export interface WriteStep {
  /** 人类可读的步骤名，如「主表」「子表「合同明细」第 2 条（新增）」 */
  label: string;
  kind: 'main' | 'sub-add' | 'sub-update';
  ok: boolean;
  /** 失败的原始错误文案（含 code） */
  error?: string;
  /** 该失败是否属于原生权限拒绝（→ UI 应降级为只读） */
  permissionDenied?: boolean;
  /** 结果未知（超时）：可能已写入，需人工核查 */
  ambiguous?: boolean;
  /** 该失败是否属于「记录已不存在」（配置过期/记录被删） */
  notFound?: boolean;
}

export interface UpdateResult {
  success: boolean;
  /**
   * 是否因原生权限被拒而失败。
   * UI 据此把详情页降级为只读，并保留用户已填内容（不清空）。
   */
  permissionDenied: boolean;
  /** 整体错误摘要（给用户看的一句话） */
  error?: string;
  /** 逐步结果（精确报告：哪些成功、哪些失败） */
  steps: WriteStep[];
  /** 本次实际改了什么（保存前算出的计划摘要） */
  planSummary?: string;
  /** 主表是否已成功写入（决定失败后表单是否要标记为「已部分保存」） */
  mainWritten: boolean;
  /** 成功写入的子表任务数 */
  subWritten: number;
  /** 是否存在「结果未知」的步骤 → 必须提示用户去数据表核查 */
  hasAmbiguous: boolean;
  /**
   * 本次**确实写入成功**的主表字段 ID 集合（用于保存后回读校验）。
   * 主表写入失败时为空数组 —— 没写成功的东西不该被「回读没变化」判成失败。
   */
  mainTouchedFieldIds: string[];
}

function describeError(e: unknown): string {
  const msg = extractErrorMessage(e) || '未知错误';
  const code = extractErrorCode(e);
  return code === undefined ? msg : `${msg}（code=${code}）`;
}

async function getTableOrThrow(tableId: string, label: string) {
  const { base, bound } = getBaseStrict();
  if (!bound || !base) {
    throw new Error(
      `未能连接配置所指定的多维表格，${label}无法写入。请刷新页面重试；` +
        `若持续失败，请进入配置模式重新选择数据源并保存（数据不会被写入其它表）。`
    );
  }
  try {
    return await base.getTableById(tableId);
  } catch (e) {
    throw new Error(`${label}不可访问（tableId=${tableId}）：${describeError(e)}`);
  }
}

/**
 * 保存对一条已有记录的修改。
 *
 * 执行顺序（刻意如此）：
 * 1. 先写主表 —— 主表是被用户最关注的改动；
 * 2. 再写子表新增行 —— 新增不依赖已有记录，失败不影响已改内容；
 * 3. 最后写子表更新行。
 *
 * 任一步失败**不中断**后续步骤（除了主表失败时子表仍会尝试）：
 * 因为用户的目标是「尽量把改动落库」，而不是「全成或全不成」。
 * 所有结果都汇总到 steps 里如实报告。
 *
 * @param hiddenMainFieldIds 当前被条件规则隐藏的主表字段（其值不提交，与新建语义一致）
 * @param hiddenSubFieldIdsByTable 子表逐行的隐藏字段集合
 */
export async function updateRecord(
  config: FormPluginConfig,
  recordId: string,
  mainValues: FormValues,
  mainOriginal: FormValues,
  subValues: Record<string, FormValues[]>,
  subOriginal: Record<string, FormValues[]>,
  opts?: {
    hiddenMainFieldIds?: Set<string>;
    hiddenSubFieldIdsByTable?: Record<string, Array<Set<string>>>;
    /** 并发冲突检测基线：载入时记录的修改时间 */
    expectedModifiedAt?: number;
    /** 并发冲突处理：'abort' 直接放弃保存（默认）；'overwrite' 强制覆盖 */
    onConflict?: 'abort' | 'overwrite';
  }
): Promise<UpdateResult> {
  const steps: WriteStep[] = [];
  const mainTableId = config.mainTable.tableId;

  // ===== 1. 计算差异（不写任何东西的前置步骤） =====
  const mainPlan: MainUpdatePlan = buildMainUpdatePlan(
    config.mainTable.fields,
    mainOriginal,
    mainValues,
    opts?.hiddenMainFieldIds
  );
  const subPlans: Record<string, SubRowPlan> = {};
  for (const sub of config.subTables) {
    subPlans[sub.tableId] = buildSubRowPlan(
      sub.fields,
      subOriginal[sub.tableId] ?? [],
      subValues[sub.tableId] ?? [],
      opts?.hiddenSubFieldIdsByTable?.[sub.tableId]
    );
  }
  const tableLabel = (tableId: string) => {
    const sub = config.subTables.find((s) => s.tableId === tableId);
    return sub?.sectionName || sub?.tableName || tableId;
  };
  const planSummary = describePlan(mainPlan, subPlans, tableLabel);

  // ===== 2. 并发冲突检测（读取基线 vs 当前） =====
  /**
   * 只做「有基线才检测」：取不到修改时间就不检测，
   * 避免因为拿不到元信息而把用户挡在门外。
   */
  if (opts?.expectedModifiedAt && opts.onConflict !== 'overwrite') {
    try {
      const t = await getTableStrict(mainTableId);
      const cur = await t.getRecordById(recordId);
      const metas = await t.getFieldMetaList();
      const mm = metas.find((m: any) => m.type === FieldType.ModifiedTime);
      if (mm) {
        const raw = (cur?.fields ?? {})[mm.id];
        const nowMs = typeof raw === 'number' ? raw : new Date(String(raw)).getTime();
        if (Number.isFinite(nowMs) && nowMs > 0 && nowMs !== opts.expectedModifiedAt) {
          return {
            success: false,
            permissionDenied: false,
            error:
              '这条记录在你编辑期间已被他人修改。为避免覆盖别人的改动，本次保存已中止。' +
              '请重新打开该记录确认最新内容后再修改。',
            steps: [],
            planSummary,
            mainWritten: false,
            subWritten: 0,
            hasAmbiguous: false,
            mainTouchedFieldIds: [],
          };
        }
      }
    } catch {
      /* 检测失败不阻断保存：无法判断冲突时按「不冲突」处理，但下方写入仍受原生权限约束 */
    }
  }

  // ===== 3. 无改动直接返回（不发写请求） =====
  const hasAnyChange =
    mainPlan.changedFieldIds.length > 0 ||
    Object.values(subPlans).some((p) => p.updates.length > 0 || p.adds.length > 0);
  if (!hasAnyChange) {
    return {
      success: true,
      permissionDenied: false,
      steps: [],
      planSummary,
      mainWritten: false,
      subWritten: 0,
      hasAmbiguous: false,
      mainTouchedFieldIds: [],
    };
  }

  let mainWritten = false;
  let subWritten = 0;
  let permissionDenied = false;
  let hasAmbiguous = false;
  /** 实际写入成功的主表字段（未写入的字段在回读校验中应保持原值） */
  const mainTouchedFieldIds: string[] = [];

  // ===== 4. 写主表（只写差异字段） =====
  if (mainPlan.changedFieldIds.length > 0) {
    try {
      const mainTable = await getTableOrThrow(mainTableId, '主表');
      // 只把改动字段交给值转换器 → 写负载里只有真正改过的字段
      const changedFields = config.mainTable.fields.filter((f) =>
        mainPlan.changedFieldIds.includes(f.fieldId)
      );
      const changedValues: FormValues = {};
      for (const id of mainPlan.changedFieldIds) changedValues[id] = mainValues[id];

      const payload = await convertToSdkFormat(changedFields, changedValues, mainTableId);

      /**
       * ★ 空值必须显式写入：`convertToSdkFormat` 会跳过空值字段（新建时合理，
       * 编辑时却会把「用户清空了某字段」变成「没改」）。
       * 因此这里对「改动后为空」的字段补上 null，让清空动作真正生效。
       */
      for (const f of changedFields) {
        if (payload[f.fieldId] !== undefined) continue;
        if (isWritableFieldType(f.fieldType)) {
          // 关联字段清空用空 recordIds，其余用 null
          if (f.fieldType === FieldType.SingleLink || f.fieldType === FieldType.DuplexLink) {
            const target = f.linkTableId || (await getLinkTargetTableId(mainTableId, f.fieldId)) || '';
            payload[f.fieldId] = {
              text: '',
              type: 'text',
              recordIds: [],
              tableId: target,
              record_ids: [],
              table_id: target,
            };
          } else {
            payload[f.fieldId] = null;
          }
        }
      }

      if (Object.keys(payload).length === 0) {
        // 改动字段全都不可写（被类型校验跳过）→ 明确告知，不假装成功
        steps.push({
          label: '主表',
          kind: 'main',
          ok: false,
          error: '改动涉及的字段类型不支持通过接口写入（可能已被改成公式/查找引用等）',
        });
      } else {
        const r = await withWriteRetry(() => mainTable.setRecord(recordId, { fields: payload as any }), {
          maxRetries: 3,
          onRetry: ({ attempt, delay, error }) => {
            console.warn(
              `[recordUpdate] 主表更新遇到可重试错误，${delay}ms 后第 ${attempt} 次重试：${describeError(error)}`
            );
          },
        });
        void r;
        mainWritten = true;
        // 只有真正进了 payload 的字段才算「写入过」——被类型校验跳过的字段不算
        for (const id of Object.keys(payload)) {
          if (mainPlan.changedFieldIds.includes(id)) mainTouchedFieldIds.push(id);
        }
        steps.push({ label: '主表', kind: 'main', ok: true });
      }
    } catch (e) {
      const denied = isPermissionDeniedError(e);
      const nf = isRecordNotFoundError(e);
      const amb = isAmbiguousError(e);
      if (denied) permissionDenied = true;
      if (amb) hasAmbiguous = true;
      steps.push({
        label: '主表',
        kind: 'main',
        ok: false,
        error: describeError(e),
        permissionDenied: denied,
        ambiguous: amb,
        notFound: nf,
      });
    }
  }

  // ===== 5. 写子表（新增 → 更新，绝不删除） =====
  const tasks: SubWriteTask[] = flattenSubTasks(config.subTables, subPlans);
  for (const task of tasks) {
    const sub = config.subTables.find((s) => s.tableId === task.tableId);
    if (!sub) continue;
    const subLabel = sub.sectionName || sub.tableName || task.tableId;
    const label =
      task.kind === 'add'
        ? `子表「${subLabel}」新增 1 条`
        : `子表「${subLabel}」修改记录 ${task.recordId?.slice(-6)}`;

    try {
      const table = await getTableOrThrow(task.tableId, `子表「${subLabel}」`);

      if (task.kind === 'add') {
        // 新增：字段全部参与转换（空值跳过是正确语义）+ 注入指向主表的关联
        const payload = await convertToSdkFormat(sub.fields, task.values, task.tableId);
        const linkTarget = await getLinkTargetTableId(task.tableId, sub.linkFieldId);
        if (!linkTarget) {
          throw new Error(`子表「${subLabel}」的关联字段不是关联类型，无法建立与主记录的关联`);
        }
        if (linkTarget !== mainTableId) {
          throw new Error(
            `子表「${subLabel}」的关联字段指向了 ${linkTarget}，而不是主表 ${mainTableId}`
          );
        }
        payload[sub.linkFieldId] = {
          type: 'text',
          recordIds: [recordId],
          text: '',
          tableId: linkTarget,
          record_ids: [recordId],
          table_id: linkTarget,
        };
        try {
          await withWriteRetry(() => table.addRecord({ fields: payload as any }), { maxRetries: 3 });
          subWritten += 1;
          steps.push({ label, kind: 'sub-add', ok: true });
        } catch (e) {
          /**
           * 🔴 新增失败**不补偿删除**（新建 submitForm 才需要补偿）。
           * 编辑场景下，其他已成功的写入是用户要的结果，为了一条新增失败
           * 去删掉整批改动，反而把用户的工作全毁了。
           */
          const denied = isPermissionDeniedError(e);
          const amb = isAmbiguousError(e);
          if (denied) permissionDenied = true;
          if (amb) hasAmbiguous = true;
          steps.push({
            label,
            kind: 'sub-add',
            ok: false,
            error: describeError(e),
            permissionDenied: denied,
            ambiguous: amb,
            notFound: isRecordNotFoundError(e),
          });
        }
        continue;
      }

      // 更新：只提交改动字段；被清空的字段显式写 null
      const changedIds = task.changedFieldIds ?? [];
      const changedFieldCfgs = sub.fields.filter((f) => changedIds.includes(f.fieldId));
      const changedValues: FormValues = {};
      for (const id of changedIds) changedValues[id] = task.values[id];
      const payload = await convertToSdkFormat(changedFieldCfgs, changedValues, task.tableId);
      for (const f of changedFieldCfgs) {
        if (payload[f.fieldId] !== undefined) continue;
        if (!isWritableFieldType(f.fieldType)) continue;
        if (f.fieldType === FieldType.SingleLink || f.fieldType === FieldType.DuplexLink) {
          // 子表里指向主表的关联字段绝不能被清空（会切断与主记录的关系）
          if (f.fieldId === sub.linkFieldId) continue;
          const target = f.linkTableId || (await getLinkTargetTableId(task.tableId, f.fieldId)) || '';
          payload[f.fieldId] = {
            text: '',
            type: 'text',
            recordIds: [],
            tableId: target,
            record_ids: [],
            table_id: target,
          };
        } else {
          payload[f.fieldId] = null;
        }
      }

      if (Object.keys(payload).length === 0) {
        steps.push({
          label,
          kind: 'sub-update',
          ok: false,
          error: '改动涉及的字段类型不支持通过接口写入，已跳过',
        });
        continue;
      }

      try {
        await withWriteRetry(() => table.setRecord(task.recordId!, { fields: payload as any }), {
          maxRetries: 3,
        });
        subWritten += 1;
        steps.push({ label, kind: 'sub-update', ok: true });
      } catch (e) {
        const denied = isPermissionDeniedError(e);
        const amb = isAmbiguousError(e);
        if (denied) permissionDenied = true;
        if (amb) hasAmbiguous = true;
        steps.push({
          label,
          kind: 'sub-update',
          ok: false,
          error: describeError(e),
          permissionDenied: denied,
          ambiguous: amb,
          notFound: isRecordNotFoundError(e),
        });
      }
    } catch (e) {
      // 取表 / 关联校验失败（配置问题）→ 记录为本步失败
      const denied = isPermissionDeniedError(e);
      if (denied) permissionDenied = true;
      steps.push({
        label,
        kind: task.kind === 'add' ? 'sub-add' : 'sub-update',
        ok: false,
        error: (e as Error)?.message ?? String(e),
        permissionDenied: denied,
      });
    }
  }

  // ===== 6. 汇总 =====
  const failed = steps.filter((s) => !s.ok);
  /**
   * 「成功」的判定：所有变更步骤都成功。
   * 若主表没改动、子表也全成功 → 成功。
   * 若主表改动失败但子表成功 → 明确报告「部分成功」，不能叫成功。
   */
  const success = failed.length === 0;

  let error: string | undefined;
  if (!success) {
    const failedLabels = failed.map((s) => s.label).join('、');
    const firstErr = failed[0]?.error;
    if (permissionDenied) {
      error =
        `没有修改权限：多维表格的权限规则已收回这条记录的编辑权（${failedLabels}）。` +
        `这条记录现在只能查看，不能再修改。`;
    } else if (hasAmbiguous) {
      error =
        `保存结果未确认（${failedLabels}）：请求超时，改动可能已经生效。` +
        `请先到数据表确认，不要立刻重复保存。`;
    } else {
      error = `以下改动未能保存：${failedLabels}。${firstErr ? `原因：${firstErr}` : ''}`;
    }
  }

  return {
    success,
    permissionDenied,
    error,
    steps,
    planSummary,
    mainWritten,
    subWritten,
    hasAmbiguous,
    mainTouchedFieldIds,
  };
}