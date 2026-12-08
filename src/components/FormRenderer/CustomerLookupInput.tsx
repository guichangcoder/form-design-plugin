import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Select, Typography } from '@douyinfe/semi-ui';
import { FormValues, FieldConfig } from '../../types';
import {
  hasCustomerLookup,
  resolveCustomerApi,
  resolveMinChars,
  shouldLookup,
  judgeLookupValue,
  buildLookupFooterText,
  buildLookupEmptyContent,
  buildUnconfirmedHint,
  dupApiIdOf,
  DUP_PICK_ADVICE,
  type CompanyCandidate,
  type LookupErrorInfo,
} from '../../utils/customerLookup';
import { evalFormula, resolveFormulaMode, judgeFormulaUsable } from '../../utils/keywordFormula';
import { lookupForField, clearLookupCache, checkCustomerDup } from '../../services/customerApi';
import { useCustomerApis, apisFingerprint } from './CustomerLookupContext';

interface Props {
  field: FieldConfig;
  value: unknown;
  onChange: (v: unknown) => void;
  disabled?: boolean;
  /** 失焦回调（唯一性校验在此时触发，必须与普通文本输入行为一致） */
  onBlur?: () => void;
  /** 配置态实时预览：**零请求** */
  preview?: boolean;
  /** 横向表格模式：紧凑布局（不显示额外的常驻说明文字） */
  compact?: boolean;
  /**
   * ★ 当前区块（主表 / 子表当前行）的**全部已录入值**：供「关键字公式」解析 `{{fieldId}}` 引用。
   *
   * 🔴 为什么必须由外部传入而不是自己从 Context 读：
   *   子表有 N 行，每行的值都不同；「当前行」这个概念只有渲染侧（MainForm / SubForm /
   *   SubFormTable）知道。Context 是**表单级**的，放进去会把「哪一行」这件事抹掉，
   *   导致第 3 行的公式读到第 1 行的值 —— 那种错误在界面上几乎无法察觉。
   *
   * 缺省 `undefined` 时按 `{}` 兜底：公式里若引用了字段则全部判为「未解析」，
   * 但**空公式（存量配置）依然走「用本字段输入值」的旧语义**，不会失效。
   */
  formValues?: FormValues;
}

/** 防抖间隔（毫秒）。企业库按次计费，必须避免逐字打接口。 */
const DEBOUNCE_MS = 350;

/**
 * ★ 「选中即查」的三态结论（2026-12-07 新增）。
 *
 * 🔴 只把**需要显示提示**的态落进 state：
 *   - `dup`     → 命中重复：保留值 + 标红 + 提示「已存在」与处置建议；
 *   - `unknown` → 无法判定（接口挂 / 契约残缺）：保留值 + 警告，允许先存草稿；
 *   - `checking`→ 请求在途（避免「查完没有下文」的错觉）。
 *   `clear`（不重复）**不落 state**（置 null）—— 它没有任何东西要显示，
 *   落一个空对象只会带来一次无意义的重渲染。
 */
type PickDupState =
  | { verdict: 'checking' }
  | { verdict: 'dup'; message: string }
  | { verdict: 'unknown'; reason: string };

const dupCheckingStyle: React.CSSProperties = {
  marginTop: 4,
  fontSize: 12,
  color: '#86909c',
};

const dupHitBoxStyle: React.CSSProperties = {
  marginTop: 6,
  padding: '6px 10px',
  border: '1px solid #fca5a5',
  background: '#fef2f2',
  borderRadius: 6,
  fontSize: 12,
  lineHeight: 1.7,
  color: '#b91c1c',
};

const dupUnknownBoxStyle: React.CSSProperties = {
  marginTop: 6,
  padding: '6px 10px',
  border: '1px solid #fdba74',
  background: '#fff7ed',
  borderRadius: 6,
  fontSize: 12,
  lineHeight: 1.7,
  color: '#9a3412',
};

const errorBoxStyle: React.CSSProperties = {
  padding: '8px 10px',
  border: '1px solid #fdba74',
  background: '#fff7ed',
  borderRadius: 6,
  fontSize: 12,
  lineHeight: 1.7,
  color: '#9a3412',
};

const previewInputStyle: React.CSSProperties = {
  width: '100%',
  height: 32,
  padding: '0 10px',
  borderRadius: 6,
  border: '1px solid #e5e6eb',
  background: '#f7f8fa',
  color: '#86909c',
};

/**
 * 「客户档案录入」输入器。
 *
 * 交互：输入关键字 →（防抖）查询自建代理 → 下拉列出**规范公司全称** → 用户点击选定 → 回填。
 *
 * 🔴 防脏数据的两道闸（这是本功能的**存在理由**，不能省）：
 *   ① **选择才落值**：点击候选时把规范名连同「已确认」快照一起写入（`confirmedRef`），
 *      而不是让用户手打的内容直接进 form values；
 *   ② **未确认即清空**（`allowFreeText !== true` 时）：失焦后若当前值不等于已确认快照
 *      → 清空并提示「请从候选列表中选择」。
 *      判定走 `judgeLookupValue`（纯函数），**刻意不依赖候选列表是否还在内存里**
 *      —— 候选会因下拉收起 / 重新搜索而清空，「值 ∈ candidates」的判法会把合法值误杀
 *      （那比放脏数据更糟：用户会以为系统在吃数据）。
 *
 * 🔴 唯一性校验**必须继续生效**：本控件在失焦时照常调用 `onBlur`，
 *   与普通文本框走完全同一条 `checkOneValue` 链路（值就是那段规范文本）。
 *   因此「客户名必须唯一」与「客户名必须规范化」两个约束可叠加。
 *
 * 🔴 失败必须如实说（本项目铁律）：查询失败显示**错误框 + 处置建议**，
 *   与「查到了但没有匹配」在文案上彻底区分（后者只是灰字「未找到匹配」）。
 *   绝不能把失败渲染成空候选列表 —— 那等于告诉用户「这家公司不存在」。
 *
 * 🔴 所有 Hook 都在任何 return 之前（本项目铁律 B1）。早退分支集中在文件下半部。
 */
export function CustomerLookupInput({
  field,
  value,
  onChange,
  disabled,
  onBlur,
  preview,
  compact,
  formValues,
}: Props) {
  const { apis, version } = useCustomerApis();
  const cfg = field.customerLookup;

  const minChars = resolveMinChars(cfg?.minChars);
  const allowFreeText = cfg?.allowFreeText === true;
  const apiResolution = useMemo(() => resolveCustomerApi(apis, cfg?.apiId), [apis, cfg?.apiId]);
  /** 本字段生效接口的指纹：配置变了必须清缓存重查（否则改完地址还在用旧结果） */
  const apiKey = useMemo(() => apisFingerprint(apis, cfg?.apiId), [apis, cfg?.apiId]);

  const valueText = typeof value === 'string' ? value : '';

  /**
   * ★ 关键字来源（2026-12-04 新增，对齐飞书原生「发送 HTTP 请求」的参数值配置）
   *
   * - `typing`：关键字 = 用户在**本输入框**里敲的字（未配公式，或公式里引用了本字段）。
   * - `formula`：关键字 = 公式求出来的值（引用别的字段，或一段常量）。
   *
   * 🔴 两种模式必须显式区分，而不是「有公式就用公式」：
   *   存量配置没有 `keywordFormula`，它们的语义就是「拿本字段输入做关键字」。
   *   若一律按公式求值，`evalFormula('' , …)` 会取「本字段**已保存的**值」——
   *   那是上一次的答案，不是用户正在敲的字 → 表现为「怎么敲都查不到新公司」。
   */
  const formulaRaw = typeof cfg?.keywordFormula === 'string' ? cfg.keywordFormula : '';
  const formulaMode = useMemo(
    () => resolveFormulaMode(formulaRaw, field.fieldId),
    [formulaRaw, field.fieldId]
  );
  /** 公式求值结果（含无法解析的引用）。仅在 `formula` 模式下参与查询。 */
  const formulaEval = useMemo(
    () => evalFormula(formulaRaw, formValues ?? {}, { selfFieldId: field.fieldId }),
    [formulaRaw, formValues, field.fieldId]
  );
  const formulaJudge = useMemo(() => judgeFormulaUsable(formulaEval), [formulaEval]);

  /** 输入框里正在编辑的文本（允许「打了字但还没选定」的中间态，与 form value 分离） */
  const [keyword, setKeyword] = useState(valueText);
  /**
   * 公式模式下的**临时手动覆盖**（用户不想用公式那一下，自己敲个关键字搜）。
   * `null` = 未覆盖，用公式值。公式值一变就重置为 null（否则会一直盖着旧关键字）。
   */
  const [overrideKw, setOverrideKw] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<CompanyCandidate[]>([]);
  const [rawCount, setRawCount] = useState(0);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<LookupErrorInfo | null>(null);
  const [queried, setQueried] = useState(false);
  const [opened, setOpened] = useState(false);
  const [unconfirmedNotice, setUnconfirmedNotice] = useState(false);
  /**
   * ★ 选中后**档案库判重**的即时结论（2026-12-07 新增，用户需求）。
   *
   * 用户原话：「这个重复性校验功能，需要在用户选中了客户档案名称（CustomerName）后，
   *   进行查询，并立刻返回是否重复」，且命中时「保留并标红」。
   * 这个 state 就是「标红 + 提示」的依据。`null` = 无提示（含未开启判重、或结论为「不重复」）。
   */
  const [pickDup, setPickDup] = useState<PickDupState | null>(null);

  /**
   * ★ 已确认的规范名快照 —— 防脏数据判定的**唯一依据**。
   * 用 ref 而非 state：它只在失焦/取值时读取，改动不需要触发重渲染，
   * 且必须**同步**更新（setState 异步，点选后立刻失焦会读到旧值）。
   */
  const confirmedRef = useRef<string>(valueText);
  /** 我们通过 onChange 写出去的最后一次值：用于区分「外部改了值」与「我们自己写的」 */
  const lastEmittedRef = useRef<string>(valueText);
  /** 请求代际：只有最新一次响应可写入状态（防旧响应覆盖新结果） */
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  /**
   * ★ 判重请求的**独立代际与取消**（2026-12-07 新增）。
   *
   * 🔴 为什么不与查询共用 `seqRef` / `abortRef`：
   *   两者生命周期完全无关 —— 打字会频繁取消**查询**（每次按键都重来），
   *   但已经「选中」确定的判重结论不该被下一次按键连带作废（那会闪掉标红）。
   *   共用一个 ref 会互相 abort，表现为「刚标红的重复提示莫名消失了」。
   */
  const dupSeqRef = useRef(0);
  const dupAbortRef = useRef<AbortController | null>(null);
  /**
   * ★ 上一次**已经查过**的值（2026-12-07 新增）。
   *
   * 🔴 作用：防同一值被查两次。
   *   「选中即查」与「失焦兜底查」会在**同一次交互**里连续发生
   *   （点选候选 → 下拉收起 → 输入框失焦），若两处都无条件发请求，
   *   每选中一次就打两次档案库接口 —— 按次计费的接口白烧一倍配额。
   *   此处记下「这个值查过了」，失焦时值没变就跳过。
   */
  const dupCheckedRef = useRef<string>('');

  /** 统一出口：写 form value 并记录「这是我们写的」 */
  const emit = useCallback(
    (v: string) => {
      lastEmittedRef.current = v;
      onChange(v);
    },
    [onChange]
  );

  /**
   * 外部 value 变化（切换记录 / 草稿回填 / 清空表单）时，把输入框与确认快照同步过来。
   * 🔴 判据是「valueText ≠ 我们上次写出去的值」，而不是「valueText ≠ keyword」——
   *   后者无法区分「外部改了值」与「用户正在打字」，会导致打字打到一半被外部值打断。
   */
  useEffect(() => {
    if (valueText !== lastEmittedRef.current) {
      lastEmittedRef.current = valueText;
      confirmedRef.current = valueText;
      setKeyword(valueText);
      setUnconfirmedNotice(false);
    }
  }, [valueText]);

  /** 卸载时清掉定时器与在途请求（避免回调写进已卸载组件） */
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      abortRef.current?.abort();
      dupAbortRef.current?.abort();
    };
  }, []);

  /**
   * ★ 外部 value 变化（切记录 / 草稿回填 / 清空）时，**清掉上一次的判重提示**。
   *
   * 🔴 不清会留下「张冠李戴」的红框：换了记录还显示着上一条记录的「此客户已存在」。
   *   判重提示只对「刚刚选中的那个值」有意义。
   */
  useEffect(() => {
    if (valueText !== lastEmittedRef.current) {
      dupSeqRef.current += 1; // 作废在途判重
      dupAbortRef.current?.abort();
      setPickDup(null);
    }
  }, [valueText]);

  /** 配置/接口变化 → 清缓存，保证改完配置立刻生效（不给用户「改了没反应」的错觉） */
  useEffect(() => {
    clearLookupCache();
  }, [apiKey, version]);

  const runQuery = useCallback(
    (kw: string) => {
      const seq = ++seqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setSearching(true);
      setError(null);
      lookupForField({ apis, apiId: cfg?.apiId, keyword: kw, signal: controller.signal })
        .then((r) => {
          /**
           * 🔴 两道丢弃条件，缺一不可：
           *   ① `seq` 已过期 → 这是旧关键字的响应（用户已经改了输入）；
           *   ② `r.canceled` → 请求被我们主动取消（外部取消），不是「查完没结果」。
           *   若把 ② 当成空结果处理，用户每敲一个字都会闪一下「未找到匹配的企业」。
           */
          if (seq !== seqRef.current || r.canceled) return;
          setSearching(false);
          setQueried(true);
          if (r.error) {
            setError(r.error);
            setCandidates([]);
            setRawCount(0);
            return;
          }
          setCandidates(r.candidates);
          setRawCount(r.rawCount);
        })
        .catch((e: unknown) => {
          if (seq !== seqRef.current) return;
          setSearching(false);
          setQueried(true);
          setError({
            kind: 'unknown',
            title: '查询客户库失败',
            action: (e as Error)?.message ?? String(e),
          });
        });
    },
    [apis, cfg?.apiId]
  );

  /** 关键字变化：防抖查询；未达下限则清空结果并作废在途请求 */
  const handleKeyword = useCallback(
    (kw: string) => {
      setKeyword(kw);
      /**
       * 自由录入模式下同步写入 form value：
       * 让值随输入实时生效，避免「手打后没失焦就提交」导致值丢失
       * （普通模式**绝不**这么做 —— 那正是脏数据的来源）。
       */
      if (allowFreeText) emit(kw);
      /**
       * ★ 公式模式下打字 = **临时覆盖**公式给出的关键字。
       * 必须记下来：否则下一次公式值抖动会把用户手敲的字冲掉，
       * 表现为「我刚打的字自己变了」。
       */
      if (formulaMode === 'formula') setOverrideKw(kw);
      if (timerRef.current) clearTimeout(timerRef.current);
      if (!shouldLookup(kw, cfg?.minChars)) {
        seqRef.current += 1; // 作废在途请求
        abortRef.current?.abort();
        setSearching(false);
        setCandidates([]);
        setRawCount(0);
        setError(null);
        setQueried(false);
        return;
      }
      timerRef.current = setTimeout(() => runQuery(kw.trim()), DEBOUNCE_MS);
    },
    [cfg?.minChars, runQuery, allowFreeText, emit, formulaMode]
  );

  /**
   * ★ 公式模式下的**自动查询**（2026-12-04 新增）。
   *
   * 语义：关键字由公式算出（如取「公司简称」字段），用户填完那个字段，
   *       本字段就应当自动按该值去查 —— 与飞书原生工作流「参数值 = 字段引用」一致。
   *
   * 🔴 三个必须踩住的点：
   *   ① **用户手动覆盖优先**：一旦用户在本框里打了字（overrideKw ≠ null），
   *      就不再自动查询 —— 否则会打断他正在做的事。
   *   ② **在输入框里回填的是查询用的字，不是结果**：公式给出的关键字要显示出来，
   *      用户才知道「系统在拿什么去搜」；否则会以为字段自己冒出了内容。
   *   ③ **引用解析失败要如实提示**（下面早退分支里用 `formulaJudge` 渲染色块），
   *      不能静默变成「查不到」—— 那会让用户去改接口地址，而真正的问题在公式。
   */
  useEffect(() => {
    if (formulaMode !== 'formula') return;
    if (overrideKw !== null) return;
    const kw = formulaEval.value.trim();
    // 把公式值同步到输入框显示（不动 form value：form value 是「用户选定后的结果」）
    setKeyword(kw);
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!formulaJudge.usable || !shouldLookup(kw, cfg?.minChars)) {
      seqRef.current += 1;
      abortRef.current?.abort();
      setSearching(false);
      setCandidates([]);
      setRawCount(0);
      // 🔴 引用解析失败时**不清 error**：那是配置问题，不该被「没查到」覆盖掉
      setError(null);
      setQueried(false);
      return;
    }
    timerRef.current = setTimeout(() => runQuery(kw), DEBOUNCE_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formulaMode, overrideKw, formulaEval.value, formulaJudge.usable, cfg?.minChars, runQuery]);

  /**
   * 公式值变了 → 撤销手动覆盖，回到公式驱动。
   * 🔴 必须单独一个 effect（不能并在上面）：上面那个 effect 依赖 `overrideKw`，
   *   若在里面 setOverrideKw(null) 会与自己形成回环（每次覆盖都被立即撤销，
   *   用户打字完全没反应）。这里只依赖「公式值本身」，是单向的。
   */
  const lastFormulaValueRef = useRef(formulaEval.value);
  useEffect(() => {
    if (lastFormulaValueRef.current === formulaEval.value) return;
    lastFormulaValueRef.current = formulaEval.value;
    setOverrideKw(null);
  }, [formulaEval.value]);

  /**
   * ★ 本字段「是否要在选中后立刻查档案库」+「用哪个接口查」。
   *
   * 🔴 开关就取既有的 `checkDupInLibrary`（**不新增第二个字段级开关**）。
   *   理由：用户明确要求「这个重复性校验功能…也可以独立开启或关闭，要与天眼查
   *   第一个接口功能区分开」，同时又要求它与**既有**的档案库判重「相互独立」于
   *   表内唯一性校验。若再新增一个开关，表单上会同时存在
   *   「提交时校验档案库」与「选中时校验档案库」两个语义重叠的键 ——
   *   用户此前正是抱怨「两个入口产生歧义」才要求合并的（D17），不能反过来造两个开关。
   *   ⇒ 一个开关，两处生效：**选中时即时查 + 提交时兜底查**（后者防绕过）。
   *
   * 🔴 `checkDupInLibrary !== true`（含旧配置无此键）→ **完全查都不查**，
   *   一个请求都不发。这是「关闭时则不保留」的字面落实，也是零破坏（存量不发新请求）。
   */
  const dupOn = cfg?.checkDupInLibrary === true;
  /**
   * 判重接口 id：与提交链路**同一个取值口径**（`dupApiIdOf` 为唯一定义源）。
   * 🔴 此处若与提交链路算得不一样，会出现「选中时说没重复、提交时又说有重复」的怪象。
   */
  const dupApiId = useMemo(() => dupApiIdOf(cfg), [cfg]);
  const dupResolution = useMemo(
    () => resolveCustomerApi(apis, dupApiId),
    [apis, dupApiId]
  );

  /**
   * ★★ 用户**选定候选后立刻查档案库**（2026-12-07 新增，本次需求的核心）。
   *
   * 用户原话：「需要在用户选中了客户档案名称（CustomerName）后，进行查询，
   *   并立刻返回是否重复，如果重复，则不允许继续录入客户档案。」
   *
   * 三态处置（用户已确认的口径）：
   *   - `dup`     → **保留值 + 标红 + 提示**，不阻断输入（建议直接查看/补充已有资料）；
   *   - `unknown` → **保留值 + 警告**（可先存草稿、稍后再试），不阻断；
   *   - `clear`   → 无提示（清除上一次的红框）。
   *
   * 🔴 为什么命中重复也**不清空、不阻断**：用户明确选了「保留并标红」而非「清空并拦下」。
   *   业务上确有可能正当理由是「本表要给这个已有客户补一条记录」——
   *   本表与档案库本就不是同一张表。硬拦会把这批正常业务一起拦死。
   *   真正的**硬闸门**在提交时的兜底判重（`FormRenderer.handleSubmit`），
   *   而提交闸门是否生效同样取决于这个开关 —— 与「开启时保留、关闭时不保留」一致。
   *
   * 🔴 为什么必须带 `signal` + 代际校验：用户可能连点几个候选，多请求并发，
   *   最后返回的不一定是最新选的 → 旧结论会盖掉新的（显示「我选的这家说已存在，
   *   那是上一家的结论」）。`dupSeqRef` 是本次判重的代际，旧代际一律丢弃。
   */
  const runPickDup = useCallback(
    (name: string, opts?: { force?: boolean }) => {
      if (!dupOn) return; // 开关关闭 → 一个请求都不发
      const v = typeof name === 'string' ? name.trim() : '';
      if (!v) {
        setPickDup(null);
        return;
      }
      /**
       * 🔴 同一值已查过 → 跳过（除非 force）。
       *   场景：点选候选（此处查一次）→ 输入框失焦（`handleBlur` 也会兜一次）。
       *   两处都无条件发请求 = 每选中一次打两次接口，白烧一倍配额。
       */
      if (!opts?.force && dupCheckedRef.current === v) return;
      dupCheckedRef.current = v;
      const seq = ++dupSeqRef.current;
      dupAbortRef.current?.abort();
      const controller = new AbortController();
      dupAbortRef.current = controller;
      setPickDup({ verdict: 'checking' });
      /**
       * 🔴 接口解析不出来（`dupResolution.api` 为空）时**不发请求**，但仍要给出
       *   「无法判定」的结论 —— 静默什么都不显示，用户会以为「查过了、没问题」。
       *   这与运行时铁律 C6 同源：失败 ≠ 空结果。
       */
      const api = dupResolution.api;
      const p: Promise<{ verdict: 'dup' | 'clear' | 'unknown'; message: string; reason?: string }> =
        api
          ? checkCustomerDup(api, v, { signal: controller.signal }).then((r) => ({
              verdict: r.verdict,
              message: r.message,
              reason: r.reason,
            }))
          : Promise.resolve({
              verdict: 'unknown' as const,
              message: '',
              reason: dupResolution.message,
            });
      p.then((r) => {
        // 代际已过期 → 用户又选了别的候选，本次结论作废
        if (seq !== dupSeqRef.current) return;
        if (r.verdict === 'dup') {
          setPickDup({ verdict: 'dup', message: r.message || '此客户已存在' });
        } else if (r.verdict === 'unknown') {
          setPickDup({ verdict: 'unknown', reason: r.reason || '无法判定客户是否已存在' });
        } else {
          setPickDup(null); // clear：无需提示
        }
      });
    },
    [dupOn, dupResolution]
  );

  /** 点击候选：写入规范名 + 记录已确认快照 + **立刻查档案库** */
  const handlePick = useCallback(
    (name: string) => {
      confirmedRef.current = name;
      setKeyword(name);
      setUnconfirmedNotice(false);
      emit(name);
      /**
       * ★ 与 2026-12-04 的旧实现不同：**选定后立刻做档案库判重**。
       *   旧注释写的是「此刻用户仍在候选下拉的交互流程里，真正的校验发生在失焦/提交时」
       *   —— 那是**提交时**方案（用户已经明确要求前移，本轮改掉）。
       */
      runPickDup(name);
    },
    [emit, runPickDup]
  );

  /**
   * 失焦：① 定值（含未确认即清空）；② 触发唯一性校验。
   * 🔴 顺序必须「先定值、再 onBlur」—— 否则唯一性校验会拿旧值去查重。
   */
  const handleBlur = useCallback(() => {
    const judge = judgeLookupValue({
      value: keyword,
      confirmed: confirmedRef.current,
      allowFreeText,
    });
    if (!judge.accepted) {
      confirmedRef.current = '';
      setKeyword('');
      emit('');
      setUnconfirmedNotice(true);
      /** ★ 值被清空 → 上一次的判重提示也不再适用（红框必须跟着消失） */
      dupCheckedRef.current = '';
      setPickDup(null);
    } else if (judge.reason === 'confirmed') {
      setUnconfirmedNotice(false);
      // 防御：确保 form value 与确认名一致（例如外部回填过其它值）
      if (valueText !== confirmedRef.current) emit(confirmedRef.current);
      /**
       * ★ 兜底：**不是经由 `handlePick` 落下的已确认值**，也要查一次档案库。
       *   （如外部回填、草稿恢复、切换记录带来的值 —— 这些路径不经过「选中」）。
       *   已查过的值会被 `runPickDup` 内部的去重短路掉，不会重复打接口。
       */
      runPickDup(confirmedRef.current);
    } else if (judge.reason === 'free-allowed') {
      const v = keyword.trim();
      confirmedRef.current = v;
      setUnconfirmedNotice(false);
      if (valueText !== v) emit(v);
      /**
       * ★ 自由录入模式下**没有「选中候选」这个动作**，只有失焦。
       *   因此这里就是该模式唯一的即时判重时机（否则该模式永远看不到判重提示）。
       */
      runPickDup(v);
    } else {
      // empty
      setUnconfirmedNotice(false);
      if (valueText !== '') emit('');
      dupCheckedRef.current = '';
      setPickDup(null);
    }
    onBlur?.();
  }, [keyword, allowFreeText, valueText, emit, onBlur, runPickDup]);

  // —————————————— 早退分支（全部 Hook 已在上方声明完毕） ——————————————

  if (!hasCustomerLookup(field)) return null; // 调用方只在开启时渲染，此处仅作防御

  /**
   * ★ 配置损坏（指定的 apiId 在注册表里找不到）→ **必须报错，绝不静默退回普通文本框**。
   *   静默退回会让「配置者删了接口」表现为「功能莫名没了」，而放开的手打录入
   *   会立刻开始积累脏数据 —— 正是本功能要防的事。
   */
  if (apiResolution.broken) {
    return (
      <div style={errorBoxStyle}>
        <div>⚠️ {apiResolution.message}</div>
      </div>
    );
  }

  /**
   * ★ 注册表为空（`no-apis`，即配置者还没登记任何接口）→ 同样**不能**渲染一个
   *   「点了也查不到任何东西」的空下拉。
   *
   * 🔴 为什么这条分支是必需的（不是可选优化）：
   *   `no-apis` 在 `resolveCustomerApi` 的语义里属于「未配置完」而非「配置坏了」
   *   （broken=false），所以不会命中上面那条。但**从填表人的视角**，
   *   一个永远查不到结果、也不说明原因的下拉，与「坏了」毫无区别 ——
   *   他会以为系统有问题，却看不到任何可操作的提示，甚至可能因此反复重试。
   *   因此这里给出与 broken 同样醒目的提示，并明确「该找谁」。
   *
   * ⚠️ 顺序说明：必须放在 `preview` 之前 —— 配置态预览时更该看到「还没登记接口」
   *   这个事实，而不是被一句「预览模式不加载数据」掩盖过去。
   */
  if (apiResolution.reason === 'no-apis') {
    return (
      <div style={errorBoxStyle}>
        <div>⚠️ {apiResolution.message}</div>
      </div>
    );
  }

  /** 预览态：零请求（与其他数据驱动控件一致） */
  if (preview) {
    return <input disabled placeholder="预览模式不加载数据" style={previewInputStyle} />;
  }

  const typedLen = keyword.trim().length;
  const confirmed = !!keyword.trim() && confirmedRef.current === keyword.trim();

  /**
   * ★ 命中重复 → 控件**标红**（Semi 的 `validateStatus='error'`）。
   *   🔴 只标红、**不清空**（用户明确选择「保留并标红」）：值是用户刚选定的规范名，
   *   清空会让他重来一遍；而重复本身可能正当（本表要给已有客户补一条记录）。
   */
  const dupHit = pickDup?.verdict === 'dup';
  const dupUnknown = pickDup?.verdict === 'unknown';
  const dupChecking = pickDup?.verdict === 'checking';
  /** 取「已窄化」的文案（避免在 JSX 里再写一次判空三元，读起来也更直白） */
  const dupMsg = pickDup?.verdict === 'dup' ? pickDup.message : '';
  const dupReason = pickDup?.verdict === 'unknown' ? pickDup.reason : '';

  const optionList = candidates.map((c) => ({
    /** 值 = 规范全称（写入字段的就是它）；label 附信用代码，便于区分近似名 */
    value: c.name,
    label: c.code ? `${c.name}（${c.code}）` : c.name,
  }));

  /**
   * ★ 公式模式下的界面说明（避免「我的输入被吞了」的错觉）。
   *
   * - 有未解析引用 → **红色**：这是配置问题，必须让填表人看到具体哪个占位符坏了，
   *   否则他会反复重试、甚至以为接口挂了。
   * - 引用都解析了但值为空 → 灰字：正常的「上游字段还没填」，静默等待即可。
   * - 一切正常 → 灰字：告诉他「关键字来自公式」，并说明手敲可临时改。
   *
   * ⚠️ 这里**刻意不渲染字段名**：运行时的本组件只拿到本字段配置与一份值快照，
   *   拿不到被引用字段的 label。硬编一个 resolver 只会退化成打印 32 位 fieldId
   *   （比不写更糟）。字段名只在配置面板（那里才有完整字段清单）显示。
   */
  const formulaNotice = (() => {
    if (formulaMode !== 'formula') return null;
    if (formulaJudge.reason === 'unresolved') {
      return {
        type: 'danger' as const,
        text: `关键字公式有引用无法解析：${formulaEval.problems.join('；')}。请联系表单配置者修正。`,
      };
    }
    if (formulaJudge.reason === 'empty') {
      return {
        type: 'tertiary' as const,
        text: '关键字由公式决定，当前算出来为空（被引用的字段还没填）。填上后会自动查询。',
      };
    }
    return {
      type: 'tertiary' as const,
      text: '关键字自动取自配置好的公式。你也可以在输入框里手动改关键字临时搜索（公式值再次变化时会自动回到公式）。',
    };
  })();

  const footerText = buildLookupFooterText({
    searching,
    hasError: !!error,
    minChars,
    typedLength: typedLen,
    queried,
    candidateCount: candidates.length,
    rawCount,
    confirmed,
    allowFreeText,
  });

  return (
    <div style={{ width: '100%' }}>
      <Select
        style={{ width: '100%' }}
        /**
         * 🔴 `filter` 必须为真值：Semi 以 `filterable = Boolean(filter)` 决定是否渲染
         *   搜索输入框。写 `filter={undefined}` 会被判「不可搜索」→ 输入框根本不渲染 →
         *   onSearch 永不触发（本项目 RefOptionSelect 已踩过同一个坑）。
         *   同时传 `remote` 跳过 Semi 的本地过滤 —— 候选来自远端，
         *   本地过滤会把「还没查到的」也当成「没有」。
         */
        filter
        remote
        autoClearSearchValue={false}
        value={valueText || undefined}
        /**
         * 🔴 命中重复 → 整框标红（`validateStatus='error'` 是 Semi 的标准错误态）。
         *   只标红、不清空：用户点名要「保留并标红」。
         */
        validateStatus={dupHit ? 'error' : 'default'}
        placeholder={
          field.placeholder || `输入至少 ${minChars} 个字，搜索规范公司名称（如「阿里巴巴」）`
        }
        disabled={disabled}
        loading={searching}
        optionList={optionList}
        onSearch={handleKeyword}
        onDropdownVisibleChange={(v: boolean) => setOpened(v)}
        emptyContent={buildLookupEmptyContent({
          searching,
          hasError: !!error,
          typedLength: typedLen,
          minChars,
          queried,
          allowFreeText,
        })}
        onChange={(v: any) => {
          const name = typeof v === 'string' ? v : String(v ?? '');
          if (!name) {
            confirmedRef.current = '';
            setKeyword('');
            setUnconfirmedNotice(false);
            emit('');
            return;
          }
          // 优先用候选里的规范名（防止 Semi 回传 label 而不是 value）
          const hit = candidates.find((c) => c.name === name);
          handlePick(hit ? hit.name : name);
        }}
        onBlur={handleBlur}
        virtualize={{ itemSize: 32 }}
        outerBottomSlot={
          opened ? (
            <div style={{ padding: '6px 12px', fontSize: 12, color: '#86909c' }}>{footerText}</div>
          ) : undefined
        }
      />

      {/* 查询失败：红色错误框（与「未找到匹配」彻底区分） */}
      {error && (
        <div style={{ ...errorBoxStyle, marginTop: 6 }}>
          <div>⚠️ {error.title}</div>
          {error.action && <div style={{ marginTop: 2 }}>{error.action}</div>}
        </div>
      )}

      {/* ★ 选中即查：命中重复 → 红框 + 处置建议（保留值，不阻断录入） */}
      {dupHit && !error && (
        <div style={dupHitBoxStyle}>
          <div>⚠️ {dupMsg}</div>
          <div style={{ marginTop: 2 }}>{DUP_PICK_ADVICE}</div>
        </div>
      )}

      {/* ★ 选中即查：无法判定 → 橙框提示（可先存草稿、稍后再试，不阻断录入） */}
      {dupUnknown && !error && (
        <div style={dupUnknownBoxStyle}>
          <div>⚠️ 无法校验该客户在档案库中是否已存在：{dupReason}</div>
          <div style={{ marginTop: 2 }}>
            你可以先保存草稿、稍后重试；提交时还会再校验一次（届时若仍无法判定会拦下提交）。
          </div>
        </div>
      )}

      {/* ★ 选中即查：请求在途（避免「查完没有下文」的错觉） */}
      {dupChecking && !error && (
        <div style={dupCheckingStyle}>正在校验该客户在档案库中是否已存在…</div>
      )}

      {/* 未确认被清空的提示 */}
      {unconfirmedNotice && !error && (
        <Typography.Text type="warning" size="small" style={{ display: 'block', marginTop: 4 }}>
          {buildUnconfirmedHint(cfg?.noMatchHint)}
        </Typography.Text>
      )}

      {/* 公式模式说明：关键字来自哪里 / 引用坏了 / 上游字段还没填（三态必须分开说） */}
      {formulaNotice && !error && !compact && (
        <Typography.Text
          type={formulaNotice.type}
          size="small"
          style={{ display: 'block', marginTop: 4, lineHeight: 1.6 }}
        >
          {formulaNotice.text}
        </Typography.Text>
      )}

      {/* 允许自由录入时的常驻说明（避免用户以为必须选候选） */}
      {allowFreeText && !error && !compact && (
        <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginTop: 4 }}>
          该字段已允许自由录入：可不从候选选择，直接输入自定义名称。
        </Typography.Text>
      )}
    </div>
  );
}
