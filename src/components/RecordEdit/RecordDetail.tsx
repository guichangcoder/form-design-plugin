import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Typography, Spin, Modal, Tag } from '@douyinfe/semi-ui';
import { IconArrowLeft, IconEdit, IconSave, IconLock } from '@douyinfe/semi-icons';
import { ConditionalState, FormPluginConfig, FormValues } from '../../types';
import { loadRecordDetail, LoadedRecord } from '../../services/recordQuery';
import { updateRecord, UpdateResult } from '../../services/recordUpdateService';
import {
  clearDraft,
  draftMainValues,
  draftSubValues,
  isDraftStorageAvailable,
  loadDraft,
  saveDraft,
} from '../../services/draftService';
import {
  DraftPayload,
  draftHasContent,
  serializeDraftRow,
} from '../../utils/formDraft';
import { loadCurrentUserId } from '../../utils/currentUser';
import { useConditional } from '../../hooks/useConditional';
import { validateForm } from '../../utils/validator';
import { buildFormScope, formHasAnyFormRef } from '../../utils/formFieldRef';
import {
  mergeDraftSubRows,
  SUB_ROW_RECORD_ID_KEY,
  draftDiffersFromOriginal,
  verifyWriteBack,
  describeWriteBackIssues,
} from '../../utils/recordEdit';
import { toast } from '../../utils/toast';
import { MainForm } from '../FormRenderer/MainForm';
import { SubForm } from '../FormRenderer/SubForm';
import { LinkLabelProvider } from '../FormRenderer/LinkLabelContext';
import { ReadonlyFieldRows } from '../FormRenderer/ReadonlyFieldRows';

/**
 * 记录详情（提交后查看 / 修改）。
 *
 * 🔴 交互设计（按需求确定）：**只读优先**。
 * 打开就是只读渲染（秒开、零写入风险），用户主动点「编辑」才进入可改状态。
 *
 * 🔴 权限处理原则：
 * 插件不预判权限。保存时由多维表格原生裁决：
 *   - 被拒 → 自动降级为只读、**保留用户已填内容不清空**、通知父级记住这条记录是只读；
 *   - 其他错误 → 精确报告哪几项已保存、哪几项失败，让用户知道真实状态。
 *
 * 🔴 编辑态草稿（用户第 9 条要求：「字段较多，编辑状态也保留草稿功能」）：
 *   草稿 key 在 base+表单+用户 之后再拼 `recordId`（见 utils/formDraft.ts），
 *   与「新建」草稿彻底隔离 —— 否则新建时填了一半的内容会被灌进某条记录的编辑框。
 *   子表合并按 `__recordId` 对齐而非下标（见 utils/recordEdit.ts::mergeDraftSubRows）。
 */

interface Props {
  config: FormPluginConfig;
  recordId: string;
  onBack: () => void;
  /** 保存被原生拒绝（→ 父级记为会话只读） */
  onPermissionDenied: (recordId: string) => void;
  /** 保存成功（→ 父级记为会话可编辑） */
  onSaved: (recordId: string) => void;
  /** 草稿归属的 baseToken（与新建草稿一致的隔离维度） */
  baseToken?: string;
}

/**
 * ⚠️ 旧的本地 `ReadonlyValue` 已移除（2026-11-05）。
 *
 * 它有两处硬缺陷，正是用户截图里 `recvw0QDZX442f` / `optxxxxxxxx` 的来源：
 *   ① 数组分支 `if (typeof v === 'string') return v;` —— 关联字段的值是 recordId 数组，
 *      于是把 id 原样打到屏幕上；单选/多选的值是 optionId，同样直接显示。
 *   ② 单值分支 `String(value)` —— 选项 id、附件 token 等一律裸奔。
 *
 * 现统一走 `ReadonlyFieldRows`（→ utils/displayText.ts::displayCellValue）：
 *   能解析成文本就显示文本，解析不出来显示「无法显示名称」，
 *   绝不把内部 id 暴露给用户。
 */

export function RecordDetail({
  config,
  recordId,
  onBack,
  onPermissionDenied,
  onSaved,
  baseToken,
}: Props) {
  const [record, setRecord] = useState<LoadedRecord | null>(null);
  const [loading, setLoading] = useState(true);
  /** 是否处于编辑态（默认只读） */
  const [editing, setEditing] = useState(false);
  /** 是否因原生权限被拒而锁定为只读 */
  const [locked, setLocked] = useState(false);
  const [lockReason, setLockReason] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  // 表单值：始终以 record 的当前值为初值；编辑时脱离原值独立变化
  const [mainValues, setMainValues] = useState<FormValues>({});
  const [subValues, setSubValues] = useState<Record<string, FormValues[]>>({});
  const [submitErrors, setSubmitErrors] = useState<ReturnType<typeof validateForm>['fieldErrors']>([]);

  // ===== 草稿相关状态 =====
  const draftAvailable = useMemo(() => isDraftStorageAvailable(), []);
  const draftBase = baseToken || 'nobase';
  const [draftUserId, setDraftUserId] = useState('');
  const [draftIdReady, setDraftIdReady] = useState(false);
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  /** 草稿里存在、且与记录当前值不同的未保存修改（用于提示条） */
  const [draftPending, setDraftPending] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  /** 本次会话已经处理过草稿恢复（避免记录重新载入时把用户当前输入冲掉） */
  const draftHandled = useRef(false);

  /** 当前表单值的 ref（草稿落盘要用最新值，不能依赖闭包里的旧 state） */
  const mainValuesRef = useRef<FormValues>({});
  const subValuesRef = useRef<Record<string, FormValues[]>>({});
  useEffect(() => {
    mainValuesRef.current = mainValues;
  }, [mainValues]);
  useEffect(() => {
    subValuesRef.current = subValues;
  }, [subValues]);

  /** 解析当前用户（草稿隔离维度之一） */
  useEffect(() => {
    if (!draftAvailable) {
      setDraftIdReady(true);
      return;
    }
    let alive = true;
    loadCurrentUserId()
      .then((id) => {
        if (!alive) return;
        setDraftUserId(id || '');
        setDraftIdReady(true);
      })
      .catch(() => {
        if (alive) setDraftIdReady(true);
      });
    return () => {
      alive = false;
    };
  }, [draftAvailable]);

  // 载入记录
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setEditing(false);
    setLocked(false);
    setLockReason('');
    setDraftSavedAt(null);
    setDraftPending(false);
    setDraftDirty(false);
    draftHandled.current = false; // 换了记录 → 重新允许草稿恢复
    loadRecordDetail(config, recordId)
      .then((r) => {
        if (!alive) return;
        setRecord(r);
        setMainValues(r.mainValues);
        setSubValues(r.subValues);
        if (!r.ok) {
          setLockReason(r.error ?? '无法载入该记录');
        }
      })
      .catch((e) => {
        if (!alive) return;
        setRecord(null);
        setLockReason((e as Error)?.message ?? String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [config, recordId]);

  /**
   * ★ 恢复「这条记录的编辑草稿」。
   *
   * 时机：记录载入成功 + 身份就绪之后。三者缺一不可：
   *   - 记录没载入 → 不知道「原值」是什么，无法判断草稿是真改动还是重复；
   *   - 身份没就绪 → 会用 'anonymous' 去读，读到的不是本人的草稿。
   *
   * 恢复后**直接进入编辑态**：用户上次改到一半，最想做的就是继续改，
   * 而不是先看到只读页面再点一次「编辑」。若草稿其实没带来任何改动则不打扰。
   */
  useEffect(() => {
    if (!draftAvailable || draftHandled.current) return;
    if (!draftIdReady) return;
    if (!record?.ok) return;
    draftHandled.current = true;

    const d = loadDraft(draftBase, config.id, draftUserId || 'anonymous', recordId);
    if (!d || !draftHasContent(d.main ?? {}, d.subs ?? {})) return;

    const dMain = draftMainValues(d) as FormValues;
    const dSubsRaw = draftSubValues(d) as Record<string, FormValues[]>;

    // 子表按 __recordId 对齐合并（绝不按下标 —— 见 mergeDraftSubRows 注释）
    const mergedSubs: Record<string, FormValues[]> = {};
    for (const sub of config.subTables) {
      const origRows = record.subValues[sub.tableId] ?? [];
      mergedSubs[sub.tableId] = mergeDraftSubRows(origRows, dSubsRaw[sub.tableId]);
    }

    // 草稿里没有的主表字段 → 保留记录原值（草稿只覆盖它真实存过的 key）
    const mergedMain: FormValues = { ...record.mainValues };
    for (const [k, v] of Object.entries(dMain)) mergedMain[k] = v;

    if (!draftDiffersFromOriginal(record.mainValues, mergedMain, record.subValues, mergedSubs)) {
      // 草稿内容与记录当前值一致（可能是上次保存成功但草稿没清干净）→ 静默丢弃
      clearDraft(draftBase, config.id, draftUserId || 'anonymous', recordId);
      return;
    }

    setMainValues(mergedMain);
    setSubValues(mergedSubs);
    setDraftSavedAt(d.savedAt ?? null);
    setDraftPending(true);
    setEditing(true); // 有待续的修改 → 直接进编辑态
    toast('已恢复你上次未保存的修改，可继续编辑或点「取消修改」放弃', 'info');
  }, [
    draftAvailable,
    draftIdReady,
    record,
    draftBase,
    config.id,
    config.subTables,
    draftUserId,
    recordId,
  ]);

  /** 收集当前值 → 草稿载荷（带 recordId，与新建草稿区分） */
  const buildDraftPayload = useCallback((): DraftPayload => {
    const subs: Record<string, Array<Record<string, unknown>>> = {};
    for (const sub of config.subTables) {
      const rows = subValuesRef.current[sub.tableId] ?? [];
      subs[sub.tableId] = rows.map(serializeDraftRow);
    }
    return {
      formId: config.id,
      recordId, // ★ 归属自证：读取时会校验
      savedAt: Date.now(),
      main: serializeDraftRow(mainValuesRef.current),
      subs,
    };
  }, [config.id, config.subTables, recordId]);

  /** 手动保存草稿 */
  const handleSaveDraft = useCallback(() => {
    if (!draftIdReady) {
      toast('正在确认当前用户身份，请稍候一两秒再保存草稿', 'warning');
      return;
    }
    const payload = buildDraftPayload();
    if (!draftHasContent(payload.main, payload.subs)) {
      toast('当前没有可暂存的内容', 'warning');
      return;
    }
    const ok = saveDraft(draftBase, config.id, draftUserId || 'anonymous', payload, recordId);
    if (ok) {
      setDraftSavedAt(payload.savedAt);
      setDraftDirty(false);
      toast('已暂存到本机，稍后可回来继续编辑', 'success');
    } else {
      toast('暂存失败（可能是本机存储空间不足），请先复制需要的内容', 'error');
    }
  }, [draftIdReady, buildDraftPayload, draftBase, config.id, draftUserId, recordId]);

  /** 放弃草稿（清空本机草稿并回到记录原始值） */
  const handleDiscardDraft = useCallback(() => {
    clearDraft(draftBase, config.id, draftUserId || 'anonymous', recordId);
    setDraftSavedAt(null);
    setDraftPending(false);
    setDraftDirty(false);
    if (record?.ok) {
      setMainValues(record.mainValues);
      setSubValues(record.subValues);
    }
    setEditing(false);
    toast('已放弃暂存的修改', 'info');
  }, [draftBase, config.id, draftUserId, recordId, record]);

  /**
   * 自动暂存：用户改过值后**防抖 1200ms** 落盘。
   * 只在编辑态触发（只读态没有改动可言），且不打扰用户（不弹 toast）。
   */
  useEffect(() => {
    if (!draftAvailable || !draftIdReady) return;
    if (!editing || !draftDirty) return;
    const t = window.setTimeout(() => {
      const payload = buildDraftPayload();
      if (!draftHasContent(payload.main, payload.subs)) {
        clearDraft(draftBase, config.id, draftUserId || 'anonymous', recordId);
        setDraftSavedAt(null);
        setDraftDirty(false);
        return;
      }
      const ok = saveDraft(draftBase, config.id, draftUserId || 'anonymous', payload, recordId);
      if (ok) {
        setDraftSavedAt(payload.savedAt);
        setDraftDirty(false);
      }
    }, 1200);
    return () => window.clearTimeout(t);
  }, [
    draftAvailable,
    draftIdReady,
    editing,
    draftDirty,
    buildDraftPayload,
    draftBase,
    config.id,
    draftUserId,
    recordId,
  ]);

  const cond = useConditional(config, mainValues, subValues);

  /**
   * ★ 只读态「关联字段显示名」批量解析的数据范围（主表 + 所有子表行）。
   *
   * 收集字段与值，交给 Provider 一次性按目标表去重解析 —— 一条记录可能有
   * 5~10 个关联字段 × 多行明细，逐个字段请求会变成 N 次往返。
   *
   * 🔴🔴 **必须放在所有 early return 之前**（2026-11-06 线上缺陷）。
   *
   * 它原来写在 `if (loading) return ...` / `if (!record?.ok) return ...` **之后**，
   * 于是：loading 期渲染走提前 return（这两个 useMemo 不执行）→ 数据到达后走正常
   * 渲染（这两个 useMemo 执行）→ **Hook 数量在两次渲染间变化**，
   * React 直接抛：
   *   `Rendered more hooks than during the previous render.`
   * 整个 RecordEdit 子树被错误边界接住 → 用户看到「编辑态无法正常编辑」，
   * 宿主侧则显示「配置数据发生变更，请重新配置」。
   *
   * 教训：Hooks 的调用**只允许依赖 props/state 的取值**，绝不允许依赖
   * 「当前处于哪个渲染分支」。凡是可能被 early return 跨过的 useMemo/useCallback/
   * useEffect，一律上提到第一个 return 之前。
   */
  const roFields = useMemo(
    () => [
      ...config.mainTable.fields,
      ...config.subTables.flatMap((s) => s.fields),
    ],
    [config.mainTable.fields, config.subTables]
  );
  const roRows = useMemo(
    () => [mainValues, ...config.subTables.flatMap((s) => subValues[s.tableId] ?? [])],
    [mainValues, config.subTables, subValues]
  );

  /** ★ 全表单作用域（仅当有字段配置了 formRef 时才构建，与填写态一致） */
  const needScope = useMemo(
    () =>
      formHasAnyFormRef(
        config.mainTable.fields,
        config.subTables.map((s) => ({ fields: s.fields }))
      ),
    [config]
  );
  const formScope = useMemo(() => {
    if (!needScope) return null;
    return buildFormScope(
      config.mainTable.tableId,
      mainValues,
      subValues,
      config.subTables.map((s) => ({ tableId: s.tableId, fields: s.fields })),
      { mainFields: config.mainTable.fields }
    );
  }, [needScope, config, mainValues, subValues]);

  /** 进入编辑态 */
  const enterEdit = useCallback(() => {
    if (locked) return;
    setEditing(true);
    setSubmitErrors([]);
  }, [locked]);

  /** 放弃修改：回到只读并还原为记录里的原值 */
  const cancelEdit = useCallback(() => {
    // 取消修改 = 用户主动放弃本次编辑 → 草稿也应一并清掉，
    // 否则下次打开又会「恢复」出他刚放弃的内容。
    clearDraft(draftBase, config.id, draftUserId || 'anonymous', recordId);
    setDraftSavedAt(null);
    setDraftPending(false);
    setDraftDirty(false);
    if (!record?.ok) {
      setEditing(false);
      return;
    }
    setMainValues(record.mainValues);
    setSubValues(record.subValues);
    setSubmitErrors([]);
    setEditing(false);
  }, [record, draftBase, config.id, draftUserId, recordId]);

  /** 主表值变更 */
  const handleMainChange = useCallback((next: FormValues) => {
    setMainValues(next);
    setDraftDirty(true);
  }, []);

  /** 子表值变更（按 tableId 分流；行对象上的 __recordId 必须保留） */
  const handleSubChange = useCallback((tableId: string, rows: FormValues[]) => {
    setSubValues((prev) => ({ ...prev, [tableId]: rows }));
    setDraftDirty(true);
  }, []);

  /** 保存 */
  const handleSave = useCallback(async () => {
    if (!record?.ok) {
      toast('记录尚未载入完成，请稍候', 'warning');
      return;
    }
    if (savingRef.current) {
      toast('正在保存，请稍候…', 'info');
      return;
    }
    // 校验：与新建同一套规则（必填 / 日期格式）
    const res = validateForm(config, mainValues, subValues, cond);
    if (!res.valid) {
      setSubmitErrors(res.fieldErrors);
      toast(
        res.errors.length <= 3
          ? res.errors.join('；')
          : `${res.errors.slice(0, 3).join('；')} 等 ${res.errors.length} 项未通过`,
        'error'
      );
      return;
    }
    setSubmitErrors([]);
    setSaving(true);
    savingRef.current = true;

    try {
      // 隐藏字段集合：与新建提交同一语义（隐藏即不提交）
      const hiddenMain = new Set<string>();
      for (const f of config.mainTable.fields) {
        if (cond.hiddenFields[config.mainTable.tableId]?.has(f.fieldId)) hiddenMain.add(f.fieldId);
      }
      const hiddenSubs: Record<string, Array<Set<string>>> = {};
      for (const sub of config.subTables) {
        const rows = subValues[sub.tableId] ?? [];
        hiddenSubs[sub.tableId] = rows.map((_, idx) => {
          const set = new Set<string>();
          for (const f of sub.fields) {
            if (cond.rowHiddenFields[sub.tableId]?.[idx]?.has(f.fieldId)) set.add(f.fieldId);
            if (cond.hiddenFields[sub.tableId]?.has(f.fieldId)) set.add(f.fieldId);
          }
          return set;
        });
      }

      const r: UpdateResult = await updateRecord(
        config,
        recordId,
        mainValues,
        record.mainOriginal,
        subValues,
        record.subOriginal,
        {
          hiddenMainFieldIds: hiddenMain,
          hiddenSubFieldIdsByTable: hiddenSubs,
          expectedModifiedAt: record.modifiedAt,
        }
      );

      if (r.success) {
        // 草稿使命完成 → 清掉，避免下次打开又「恢复」出已保存的内容
        clearDraft(draftBase, config.id, draftUserId || 'anonymous', recordId);
        setDraftSavedAt(null);
        setDraftPending(false);
        setDraftDirty(false);
        onSaved(recordId);

        // 重新载入，拿到最新的原值与修改时间基线（否则再次保存会误判冲突）
        const fresh = await loadRecordDetail(config, recordId);

        /**
         * ★★ 保存后回读防护（用户第 7 条明确要求）。
         *
         * 为什么必须做：`setRecord` 是「局部更新」还是「整条覆盖」SDK 未明确，
         * 「只写差异」只是尽力避免副作用，**不能证明**宿主没做别的事。
         * 唯一可信的验证是写完立刻读回来比对：
         *   - 改了的字段 → 应该变成新值（否则是静默失败，用户以为改了其实没改）；
         *   - 没改的字段 → 应该保持原值（否则说明整条覆盖把我们没碰的字段毁了，
         *     这类损坏用户根本不会发现，必须主动告警）。
         *
         * 🔴 措辞必须如实（2026-11-06 用户反馈）：只有**拿到证据**（回读到的
         *   最后修改人不是自己）才说「已被他人修改」；否则只中性陈述不一致，
         *   绝不无端扣上「意外改动」的帽子。
         */
        let verifyMsg = '';
        if (fresh.ok && r.mainTouchedFieldIds.length > 0) {
          // 期望态 = 记录原值 + 本次提交值（未触碰字段的期望值就是它的原值）
          const expectedFull: FormValues = { ...record.mainOriginal, ...mainValues };
          // 隐藏字段与本就不支持回填的字段不参与校验（它们本就未提交，比对只会假警报）
          const skippedIds = config.mainTable.fields
            .filter((f) => hiddenMain.has(f.fieldId))
            .map((f) => f.fieldId)
            .concat(record.unsupportedMainFieldIds ?? []);
          const report = verifyWriteBack(
            config.mainTable.fields,
            expectedFull,
            fresh.mainValues,
            r.mainTouchedFieldIds,
            skippedIds
          );
          if (!report.ok) {
            /**
             * 并发归因：本次是我提交的，若回读到的最后修改人**不是自己**，
             * 说明这条记录在编辑期间被别人动过 —— 这才是「意外改动」。
             * 取不到修改人（空串）时不下这个结论，宁可措辞保守。
             */
            const me = draftUserId || '';
            const concurrent =
              !!fresh.lastModifiedUserId && !!me && fresh.lastModifiedUserId !== me;
            verifyMsg = describeWriteBackIssues(report, { concurrent });
            console.error('[recordUpdate] 回读校验未通过:', { report, concurrent });
          }
        }

        if (verifyMsg) {
          // 回读发现问题时**不说「已保存」** —— 那样会掩盖真实状态
          toast(verifyMsg, 'error');
        } else {
          toast(
            r.planSummary && r.planSummary !== '没有改动'
              ? `已保存（${r.planSummary}）`
              : '没有检测到改动',
            'success'
          );
        }

        if (fresh.ok) {
          setRecord(fresh);
          setMainValues(fresh.mainValues);
          setSubValues(fresh.subValues);
          setEditing(false);
        } else {
          setEditing(false);
        }
        return;
      }

      // ===== 失败分支：区分「权限被拒」与「部分失败/结果未知」 =====
      if (r.permissionDenied) {
        /**
         * 🔴 原生权限拒绝 → 降级为只读。
         * 关键：**不清空用户已填内容** —— 用户辛苦改的内容必须留在界面上，
         * 让他在有权限时（或复制出来）还能用。只把控件变成不可编辑。
         *
         * 草稿也**不清**：万一管理员后面又把权限放开，他回来还能接着改；
         * 顺便让「被拒前那一版修改」有个本地存档。
         */
        setLocked(true);
        setEditing(false);
        setLockReason(
          r.error ??
            '这条记录已被多维表格的权限规则锁定为只读，你现在只能查看，不能再修改。'
        );
        onPermissionDenied(recordId);
        toast(r.error ?? '没有修改权限，已切换为只读', 'error');
        return;
      }

      if (r.hasAmbiguous) {
        toast(r.error ?? '保存结果未确认，请到数据表核实', 'error');
        return;
      }

      // 部分成功 / 其他错误：精确报告，并**保留用户输入**（不要重置表单）
      if (r.mainWritten || r.subWritten > 0) {
        toast(
          `${r.error ?? '部分改动未能保存'}。已成功保存：${
            [
              r.mainWritten ? '主表字段' : '',
              r.subWritten > 0 ? `子表 ${r.subWritten} 项` : '',
            ]
              .filter(Boolean)
              .join('、') || '无'
          }。页面内容已保留，可修正后再次保存。`,
          'error'
        );
        // 已成功的部分落库 → 刷新基线，避免下次保存重复写同一批改动
        const fresh = await loadRecordDetail(config, recordId);
        if (fresh.ok) {
          setRecord(fresh);
          // ⚠️ 只更新「基线」，不回填表单值 —— 用户未保存的改动不能被冲掉
          setRecord((prev) => (prev ? { ...prev, mainOriginal: fresh.mainValues, subOriginal: fresh.subValues } : prev));
        }
        return;
      }

      toast(r.error ?? '保存失败', 'error');
    } catch (e) {
      toast(`保存出错：${(e as Error)?.message ?? String(e)}`, 'error');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    config,
    record,
    recordId,
    mainValues,
    subValues,
    cond,
    onSaved,
    onPermissionDenied,
    draftBase,
    draftUserId,
  ]);

  /** 未保存改动确认（返回列表 / 取消编辑时） */
  const hasUnsaved = useMemo(() => {
    if (!editing || !record?.ok) return false;
    const norm = (o: Record<string, unknown>) => {
      const keys = Object.keys(o).filter((k) => k !== SUB_ROW_RECORD_ID_KEY).sort();
      return keys.map((k) => `${k}=${JSON.stringify(o[k] ?? null)}`).join('|');
    };
    if (norm(mainValues) !== norm(record.mainValues)) return true;
    for (const sub of config.subTables) {
      const a = (subValues[sub.tableId] ?? []).map(norm).join('||');
      const b = (record.subValues[sub.tableId] ?? []).map(norm).join('||');
      if (a !== b) return true;
    }
    return false;
  }, [editing, record, mainValues, subValues, config.subTables]);

  /**
   * 离开前的未保存提示。
   *
   * ★ 编辑态草稿启用后语义变了：离开**不会真的丢**（草稿已自动暂存），
   *   所以文案要说实话，不能再用「这些修改将丢失」吓唬用户。
   */
  const guardUnsaved = useCallback(
    (action: () => void) => {
      if (!hasUnsaved) {
        action();
        return;
      }
      // 手动点过暂存 / 自动暂存成功过 → 已落盘，可以放心离开
      if (draftAvailable && draftSavedAt) {
        Modal.confirm({
          title: '有未保存的修改',
          content: `这些修改已暂存在本机（${new Date(
            draftSavedAt
          ).toLocaleString()}），返回列表不会丢失，下次打开这条记录还能继续编辑。`,
          okText: '返回列表',
          cancelText: '继续编辑',
          onOk: action,
        });
        return;
      }
      // 草稿不可用（沙箱禁用 localStorage）→ 如实警告
      Modal.confirm({
        title: '有未保存的修改',
        content: draftAvailable
          ? '这些修改还没有暂存（可能刚改完，正在等待自动暂存）。离开后可能需要重新填写，确定要离开吗？'
          : '当前环境不支持本地暂存，离开后这些修改将丢失，确定要离开吗？',
        okText: '离开并丢弃',
        cancelText: '继续编辑',
        onOk: action,
      });
    },
    [hasUnsaved, draftAvailable, draftSavedAt]
  );

  // ===== 渲染 =====

  if (loading) {
    return (
      <div className="record-detail-loading">
        <Spin size="large" />
        <div style={{ marginTop: 12, color: '#6b7280', fontSize: 13 }}>正在载入记录…</div>
      </div>
    );
  }

  if (!record || !record.ok) {
    return (
      <div className="record-detail">
        <div className="rd-head">
          <Button icon={<IconArrowLeft />} theme="borderless" onClick={onBack}>
            返回列表
          </Button>
        </div>
        <div className="record-list-error" style={{ margin: 16 }}>
          <div className="rle-title">⚠️ {lockReason || '无法载入该记录'}</div>
          <div className="rle-action">
            可能是该记录已被删除，或你没有查看权限。若确认应该有权限，请联系多维表格管理员。
          </div>
        </div>
      </div>
    );
  }

  const isReadonlyMode = !editing;
  const allowAddRows = config.recordEdit?.allowAddRows !== false;

  const body = (
    <div className="record-detail">
      <div className="rd-head">
        <Button
          icon={<IconArrowLeft />}
          theme="borderless"
          onClick={() => guardUnsaved(onBack)}
        >
          返回列表
        </Button>
        <div className="rd-head-right">
          {locked && (
            <Tag color="red" size="small" prefixIcon={<IconLock />}>
              只读
            </Tag>
          )}
          {editing ? (
            <>
              {draftAvailable && (
                <Button onClick={handleSaveDraft} disabled={saving} icon={<IconSave />}>
                  暂存
                </Button>
              )}
              <Button onClick={() => guardUnsaved(cancelEdit)} disabled={saving}>
                取消修改
              </Button>
              <Button
                theme="solid"
                type="primary"
                icon={<IconSave />}
                loading={saving}
                onClick={handleSave}
              >
                保存修改
              </Button>
            </>
          ) : (
            <Button
              theme="solid"
              type="primary"
              icon={<IconEdit />}
              onClick={enterEdit}
              disabled={locked}
              title={locked ? '该记录已被权限规则锁定为只读' : undefined}
            >
              {locked ? '只读（无编辑权限）' : '编辑'}
            </Button>
          )}
        </div>
      </div>

      {locked && (
        <div className="rd-lock-banner">
          <div className="rdl-title">🔒 这条记录当前为只读</div>
          <div className="rdl-desc">{lockReason}</div>
        </div>
      )}

      {editing && (
        <div className="rd-edit-banner">
          正在编辑。保存时由多维表格权限规则裁决 —— 若权限已收回，保存会被拒绝并自动切回只读。
          {draftAvailable && '修改会自动暂存在本机，可随时离开再回来继续。'}
        </div>
      )}

      {/* 恢复草稿的显著提示：用户上次没改完就离开了，必须明确告知「现在看到的是上次的版本」 */}
      {editing && draftPending && (
        <div className="rd-draft-restored">
          <span className="rdr-text">
            ⤴️ 已恢复你上次未保存的修改（暂存于{' '}
            {draftSavedAt ? new Date(draftSavedAt).toLocaleString() : '本机'}）。
            当前显示的不是记录里的原始内容，请确认后保存或取消。
          </span>
          <Button size="small" theme="borderless" type="danger" onClick={handleDiscardDraft}>
            放弃并还原
          </Button>
        </div>
      )}

      {/* 草稿状态条：只在编辑态显示（只读态没有「暂存」的意义） */}
      {editing && draftAvailable && draftSavedAt && (
        <div className="draft-bar">
          <span className="draft-bar-text">
            📝 修改已暂存（{new Date(draftSavedAt).toLocaleString()}）
          </span>
          <span className="draft-bar-actions">
            <Button size="small" theme="borderless" icon={<IconSave />} onClick={handleSaveDraft}>
              立即暂存
            </Button>
            <Button size="small" theme="borderless" type="danger" onClick={handleDiscardDraft}>
              放弃草稿
            </Button>
          </span>
        </div>
      )}

      {/* 主表 */}
      <div className="section-card">
        <div className="sec-head">
          <span className="sec-title">
            {config.mainTable.sectionName || config.mainTable.tableName || '主表信息'}
          </span>
        </div>
        <div className="sec-body">
          {isReadonlyMode ? (
            <ReadonlyFieldRows
              fields={config.mainTable.fields}
              values={mainValues}
              /* 附件等表单态承载不了的字段 → 从原始单元格取（否则详情页附件永远为空） */
              rawFields={record.mainRawFields}
              tableId={config.mainTable.tableId}
              columns={config.mainTable.columns}
              cond={cond}
            />
          ) : (
            <MainForm
              config={config}
              values={mainValues}
              onChange={handleMainChange}
              cond={cond}
              errors={submitErrors}
              formScope={formScope || undefined}
              /* 🔴 编辑已有记录：值来自记录本身，禁止「默认选项失效撤回」误清既有值 */
              editMode
            />
          )}
        </div>
      </div>

      {/* 子表 */}
      {config.subTables.map((sub, i) => (
        <div className="section-card" key={sub.tableId}>
          <div className="sec-head">
            <span className="sec-title">{sub.sectionName || sub.tableName || `子表${i + 1}`}</span>
            {isReadonlyMode && (
              <span className="sec-desc">{(subValues[sub.tableId] ?? []).length} 条</span>
            )}
          </div>
          <div className="sec-body">
            {isReadonlyMode ? (
              <ReadonlySubTable
                sub={sub}
                rows={subValues[sub.tableId] ?? []}
                rawRows={record.subRawFields?.[sub.tableId]}
                cond={cond}
              />
            ) : (
              <SubForm
                sub={sub}
                rows={subValues[sub.tableId] ?? [{}]}
                onChange={(rows) => handleSubChange(sub.tableId, rows)}
                cond={cond}
                errors={submitErrors}
                formScope={formScope || undefined}
                /* 🔴 编辑已有记录：值来自记录本身，禁止「默认选项失效撤回」误清既有值 */
                editMode
                /* 🔴 编辑已有记录：允许增行，但绝不允许删行 */
                lockRows
                allowAddRows={allowAddRows}
              />
            )}
          </div>
        </div>
      ))}

      {isReadonlyMode && (
        <div className="rd-foot-note">
          <Typography.Text type="tertiary" size="small">
            只读状态由多维表格原生权限决定。若你应当可以修改，请联系该多维表格的管理员调整权限规则。
          </Typography.Text>
        </div>
      )}
    </div>
  );

  /**
   * 只读态才套 Provider：它负责批量解析关联字段显示名。
   * 编辑态由各 LinkSelector 自行补全（它本来就要拉候选），再包一层只是重复请求。
   */
  if (!isReadonlyMode) return body;

  return (
    <LinkLabelProvider fields={roFields} rows={roRows}>
      {body}
    </LinkLabelProvider>
  );
}

/**
 * 子表的只读表格（纵向卡片，逐条展示；不渲染任何可交互控件）。
 *
 * 🔴 `rawRows` 必须与 `rows` **同序**（recordQuery 保证：两者都由同一批 records map 而来）。
 *   附件这类字段在表单态里是 undefined，只能从原始单元格取 —— 漏传会让明细的附件永远空。
 */
function ReadonlySubTable({
  sub,
  rows,
  rawRows,
  cond,
}: {
  sub: any;
  rows: FormValues[];
  rawRows?: Record<string, unknown>[];
  cond?: ConditionalState;
}) {
  if (rows.length === 0) {
    return <div className="empty-tip">没有关联的明细记录</div>;
  }
  // 关联字段本身是「指向主表」的，展示它等于每条明细都重复一遍主记录名 → 排除
  const fields = (sub.fields ?? []).filter((f: any) => f.fieldId !== sub.linkFieldId);
  return (
    <div>
      {rows.map((row, idx) => (
        <div key={String(row[SUB_ROW_RECORD_ID_KEY] ?? idx)} className="sub-row">
          <div className="sub-row-head">
            <span className="row-num">第 {idx + 1} 条</span>
          </div>
          <ReadonlyFieldRows
            fields={fields}
            values={row}
            rawFields={rawRows?.[idx]}
            tableId={sub.tableId}
            cond={cond}
            /* 子表的条件规则可以按行生效 → 与录入页同一行为 */
            rowIndex={idx}
          />
        </div>
      ))}
    </div>
  );
}