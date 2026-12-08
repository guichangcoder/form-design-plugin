import React, { useEffect, useRef, useState } from 'react';
import { Modal, Select, Switch, Typography, InputNumber, Input, Button } from '@douyinfe/semi-ui';
import { CustomerLookupConfig, CustomerApiConfig, FieldConfig } from '../../types';
import {
  listApiOptions,
  resolveMinChars,
  DEFAULT_MIN_CHARS,
  isDupContractReady,
} from '../../utils/customerLookup';
import type { CustomerApiLike } from '../../utils/customerLookup';
import {
  dupModeOf,
  applyDupMode,
  type DupMode,
} from '../../utils/configEntry';
import {
  describeFormula,
  makeFieldRefToken,
  normalizeFormulaRefs,
  unresolvedFormulaRefs,
  resolveFormulaMode,
  hasFieldRef,
  type FormulaFieldCandidate,
} from '../../utils/keywordFormula';

interface Props {
  visible: boolean;
  /** 正在编辑的字段（文本字段） */
  field: FieldConfig;
  /** 表单级接口注册表（供选择用哪个接口） */
  apis: CustomerApiLike[];
  onCancel: () => void;
  /**
   * undefined 表示关闭「客户档案录入」。
   *
   * ★ `patch`（2026-12-08 新增）：**同时**要回写的其它字段级配置补丁。
   *   存在的唯一理由：本弹窗的 ③ 区块是「查重方式二选一」，选中「唯一性校验」时
   *   必须把**另一个界面**（字段列表）上的 `field.unique.enabled` 打开、并把
   *   `checkDupInLibrary` 关掉 —— 两个键分属不同配置对象，无法塞进 `CustomerLookupConfig`。
   *   🔴 互斥的写入侧由 `applyDupMode()` 单点产出，这里只负责把它交还调用方合并。
   */
  onSave: (cfg: CustomerLookupConfig | undefined, patch?: Partial<FieldConfig>) => void;
  /**
   * ★ 本字段所在区块的**全部字段**（含自己）：供「关键字公式」点选插入字段引用。
   *
   * 🔴 为什么用 `siblingFields` 而不是复用 `otherBlocks`：
   *   关键字公式读的是**同一次填写的值**，跨区块读别人的值语义上就说不清
   *   （子表有 N 行，跨区块引用到底读哪一行？）。因此这里**只给本区块字段**，
   *   从形态上就杜绝了「跨区块引用」这种无法解释的配置。
   *
   * 缺省（不传）时公式编辑区**不显示** —— 保持旧调用方行为完全不变。
   */
  siblingFields?: FieldConfig[];
}

/**
 * 字段级「客户档案录入」编辑器。
 *
 * 🔴🔴 **唯一入口原则（2026-12-07 合并）**：
 *   本弹窗**只负责「用哪个接口」**（字段级开关与策略），
 *   **接口本身的登记（地址 / 鉴权 / 关键字参数 / 结果路径 / 判重契约）只在一处** ——
 *   配置面板的「05 客户档案录入接口」区块（`CustomerApiEditor`）。
 *
 *   此前本弹窗内还内联了一整套「新建 / 编辑接口」表单（含三个预设按钮、测试连接等），
 *   与 05 区块**功能重复**，导致同一个注册表有两个入口 —— 用户的原话是
 *   「字段处配置『启用客户档案录入』和配置页下方『客户档案录入接口』处有何区别？能否只保留一处？避免产生歧义。」
 *   两个入口都能改同一份数据时，用户永远无法确认「到底改的是哪个」，
 *   而且两处都可能有过期副本 → 后保存的一方**静默覆盖**另一方。
 *
 *   因此这里收敛为：**选接口 + 选判重接口 + 指引去 05 区块登记**。
 *
 * 三块内容：
 *   ① 开关；
 *   ② **选用哪个接口**（只选不改）+ 指向 05 区块的指引；
 *   ③ 两个策略参数（阈值 / 是否允许手打）与提示文案，关键字公式，提交时判重开关。
 *
 * ⚠️ 与「唯一性校验」的关系：**二选一**（2026-12-08 定稿，见 ③ 区块）。
 *   本弹窗底部说明已同步这一口径 —— 旧的「互不冲突、可同时开启」已作废。
 */
export function CustomerLookupEditor({
  visible,
  field,
  apis,
  onCancel,
  onSave,
  siblingFields,
}: Props) {
  const [enabled, setEnabled] = useState(false);
  const [apiId, setApiId] = useState('');
  /**
   * ★ **判重接口**（2026-12-07 新增）。
   *
   * 留空 = 跟随上面选的搜索接口（旧行为）；有值 = 判重改走另一条地址。
   *
   * 🔴 为什么必须能分开：用户的两条工作流本就不同 ——
   *   搜索走「天眼查企业搜索」（返回候选列表，判重方向 falsy），
   *   判重走「自建客户档案库」（返回「重复/不重复」，方向 truthy）。
   *   此前只能用一个接口硬凑，等于要求企业搜索接口顺便把档案库判重也做了。
   */
  const [dupApiId, setDupApiId] = useState('');
  const [minChars, setMinChars] = useState<number>(DEFAULT_MIN_CHARS);
  const [allowFreeText, setAllowFreeText] = useState(false);
  const [noMatchHint, setNoMatchHint] = useState('');
  const [saveError, setSaveError] = useState('');
  /** 关键字公式（原生工作流式的「参数值 = 字段引用」） */
  const [keywordFormula, setKeywordFormula] = useState('');
  /**
   * ★ 是否开启「向客户档案库判重」（外部判重）。
   *
   * 🔴🔴 2026-12-08 起与「表内唯一性校验」是**二选一**（用户明确要求）：
   *   用户原话：「其次可以选择配置是否开启唯一性校验，还是客户档案库查重功能。」
   *   此前注释写的「两者都要过 / 叠加」已作废 —— 现在选择由 ③ 区块的三选一单选决定，
   *   互斥写入由 `applyDupMode()` 单点保证（本组件不手写「顺手关掉对方」的逻辑）。
   *
   * 该开关同时管两处（选中即查 + 提交兜底），语义不变。
   */
  const [checkDupInLibrary, setCheckDupInLibrary] = useState(false);
  /**
   * ★ 本字段**表内唯一性校验**的开启态（2026-12-08 新增）。
   *   它其实活在 `field.unique.enabled`（字段列表那个开关），本弹窗原本只管 customerLookup。
   *   三选一单选需要**同时**读写它，故在此镜像一份；保存时通过 `applyDupMode` 回写。
   */
  const [checkTableUnique, setCheckTableUnique] = useState(false);
  /** 公式输入框的 wrapper ref：点选字段时要知道把占位符插到**光标处** */
  const formulaWrapRef = useRef<HTMLDivElement | null>(null);

  /** 接口注册表只读快照（**本弹窗不再修改它**，登记入口在配置面板 05 区块） */
  const apisLocal: CustomerApiConfig[] = (apis ?? []).filter(
    (a): a is CustomerApiLike => !!a && typeof a === 'object'
  ) as CustomerApiConfig[];

  // 打开时用字段已有配置初始化
  useEffect(() => {
    if (!visible) return;
    const c = field.customerLookup;
    setEnabled(c?.enabled === true);
    setApiId(typeof c?.apiId === 'string' ? c.apiId : '');
    setDupApiId(typeof c?.dupApiId === 'string' ? c.dupApiId : '');
    setMinChars(resolveMinChars(c?.minChars));
    setAllowFreeText(c?.allowFreeText === true);
    setNoMatchHint(typeof c?.noMatchHint === 'string' ? c.noMatchHint : '');
    setKeywordFormula(typeof c?.keywordFormula === 'string' ? c.keywordFormula : '');
    setCheckDupInLibrary(c?.checkDupInLibrary === true);
    setCheckTableUnique(field.unique?.enabled === true);
    setSaveError('');
  }, [visible, field, apis]);

  /**
   * ★ 搜索接口下拉：**不过滤用途**（列出全部接口）。
   *
   * 🔴 为什么这里刻意不按用途过滤，而下面判重下拉要过滤 —— 风险不对称：
   *   · 过滤搜索下拉的代价 = 存量配置里「本来能选的接口**凭空消失**」
   *     （以及运行时 `resolveCustomerApi` 的「缺省回落第一个」用的是**全量**列表，
   *      下拉过滤后所选项与运行时实际用的接口会对不上，属静默错配）；
   *   · 过滤判重下拉的代价 = 几乎为零（判重接口本就该独立，且预设会显式标 purpose）。
   *   ⇒ 只在「选错的后果最严重」的那一侧过滤（见 `dupOptions`）。
   */
  const apiOptions = listApiOptions(apisLocal);
  /**
   * ★ 判重接口下拉：**只列判重接口**（2026-12-08）。
   *   🔴 从下拉层面就不给「选错搜索接口」的机会 —— 比事后弹警告可靠
   *     （用户不会读警告，但会看下拉里有什么）。
   *   ⚠️ 兜底：若字段当前的 `dupApiId` 指向的接口不在判重列表里（例如老配置里该接口
   *     没有 `purpose`、也没启用判重契约，被推断成 search），仍把它**保留在选项里**，
   *     避免「已配置的判重接口从下拉里消失」——那是本项目反复强调的体验灾难。
   */
  const dupOptions = (() => {
    const base = listApiOptions(apisLocal, 'dup');
    const sel = dupApiId.trim();
    if (sel && !base.some((o) => o.value === sel)) {
      const hit = apisLocal.find((a) => String(a.id ?? '').trim() === sel);
      if (hit) {
        base.push({ value: sel, label: `${hit.name?.trim() || '(未命名接口)'}（当前所选，用途未标为判重）` });
      }
    }
    return base;
  })();

  /**
   * ★ 当前「查重方式」口径（三选一）。
   *   🔴 由纯函数 `dupModeOf` 统一裁决（唯一定义源）——本组件不自己拼判断，
   *     否则「界面显示(table) 而运行时按(library) 跑」这类错配迟早发生。
   *   判 `'library'` 优先：用户刚在本弹窗点了「档案库判重」时，`checkDupInLibrary`
   *   已是 true，即便 `checkTableUnique` 还残留 true，也应显示为判重档（与运行时一致）。
   */
  const dupChoice: DupMode =
    checkDupInLibrary ? 'library' : checkTableUnique ? 'table' : 'none';

  /** 选中「表内唯一性校验」：开表内、关档案库判重（互斥） */
  const chooseTableUnique = () => {
    setCheckTableUnique(true);
    setCheckDupInLibrary(false);
  };
  /** 选中「客户档案库判重」：开档案库、关表内（互斥） */
  const chooseLibraryDup = () => {
    setCheckDupInLibrary(true);
    setCheckTableUnique(false);
  };
  /** 选中「不做查重」：两者都关 */
  const chooseNoDup = () => {
    setCheckDupInLibrary(false);
    setCheckTableUnique(false);
  };

  /**
   * ★ 公式可引用的字段候选（本区块全部字段）。
   * 文案优先用 `label`（配置者起的显示名），没有才用 `fieldName`（表里的真实列名）。
   */
  const formulaCandidates: FormulaFieldCandidate[] = (siblingFields ?? []).map((f) => ({
    fieldId: f.fieldId,
    label: f.label,
    fieldName: f.fieldName,
  }));
  const formulaFieldOptions = formulaCandidates.map((c) => ({
    value: c.fieldId,
    label: `${c.label || c.fieldName || c.fieldId}`,
  }));
  /** 公式预览：把 {{id}} 渲染成 [字段名]，让配置者一眼确认「到底取的是哪个字段」 */
  const formulaPreview = describeFormula(keywordFormula, (expr) => {
    const f = (siblingFields ?? []).find((x) => x.fieldId === expr);
    if (f) return f.label || f.fieldName || expr;
    // 也允许按字段名写：名字命中时回显名字本身（用户看到的就是自己写的那个词）
    const byName = (siblingFields ?? []).find(
      (x) => (x.label || '').trim() === expr.trim() || (x.fieldName || '').trim() === expr.trim()
    );
    return byName ? byName.label || byName.fieldName || expr : undefined;
  });
  /** 引用了不存在的字段 → 保存前必须点名警告（否则填表时只会看到「查不到」） */
  const formulaUnresolved = unresolvedFormulaRefs(keywordFormula, formulaCandidates);
  /** 公式是否引用了「本字段自己」→ 是则等于打字模式（语义上无需额外说明） */
  const formulaSelfReferenced =
    hasFieldRef(keywordFormula) && resolveFormulaMode(keywordFormula, field.fieldId) === 'typing';

  /** 当前选中的接口（用于渲染「当前生效接口」提示） */
  const selectedId = apiId.trim();
  const selectedApi =
    apisLocal.find((a) => String(a.id) === selectedId) ??
    (selectedId ? undefined : apisLocal[0]);

  /**
   * ★ **判重实际会用的那个接口**（2026-12-07 新增）。
   *
   * 取值规则必须与运行时**完全同源**（`uniqueCheck.collectLibraryDupTargets`）：
   *   `dupApiId ?? apiId`，两者都空 → 回落第一个接口。
   *
   * 🔴 这里若与运行时算得不一样，会出现最坏的一类问题：
   *   配置弹窗显示「✅ 判重契约已配全」，填表人提交时却按另一条接口去判 →
   *   报「无法校验」，而配置者对着界面怎么查都查不出原因。
   */
  const effDupId = dupApiId.trim() || selectedId;
  const effDupApi =
    apisLocal.find((a) => String(a.id) === effDupId) ??
    (effDupId ? undefined : apisLocal[0]);

  /**
   * ★ 点选字段 → 把 `{{fieldId}}` 插入公式的**光标处**（而不是无脑追加到末尾）。
   *
   * 用户的原话是「以公式形式写入，可编辑」——「可编辑」意味着他要能在
   * `{{简称}}香港` 中间插引用。固定追加到末尾会让他每插一次都得手动剪切粘贴，
   * 那就不叫可编辑了。
   *
   * ⚠️ 拿不到选区时（受控 Input 未暴露 selectionStart）退回「追加到末尾 + 一个空格」，
   *   这比什么也不做安全：用户至少能看到自己点的那一下有反馈。
   */
  const insertFieldRef = (fieldId: string) => {
    const token = makeFieldRefToken(fieldId);
    if (!token) return;
    /**
     * ⚠️ 为什么从 wrapper 里 `querySelector('input')` 而不是给 Semi Input 挂 data 属性：
     *   Semi 的 `InputProps` 继承自 `React.InputHTMLAttributes` 但**没有索引签名**，
     *   传任意 `data-*` 会直接是 TS 报错；就算绕过类型，也依赖它把属性透传到内层 input
     *   （Semi 内部还套了一层 wrapper div，不保证透传）。定位由我们自己控制更可靠。
     */
    const el = formulaWrapRef.current?.querySelector('input') ?? null;
    if (el && typeof el.selectionStart === 'number') {
      const start = el.selectionStart;
      const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
      const next = keywordFormula.slice(0, start) + token + keywordFormula.slice(end);
      setKeywordFormula(next);
      // 光标落到插入片段之后
      requestAnimationFrame(() => {
        try {
          el.focus();
          const pos = start + token.length;
          el.setSelectionRange(pos, pos);
        } catch {
          /* 少数环境不支持 setSelectionRange：不影响值本身，忽略 */
        }
      });
      return;
    }
    setKeywordFormula(
      keywordFormula.trim() ? `${keywordFormula.trim()} ${token}` : token
    );
  };

  const handleSave = () => {
    if (!enabled) {
      /**
       * 🔴 关闭「客户档案录入」≠ 关闭「唯一性校验」：后者是本字段的**独立配置**
       *   （它活在 `field.unique`，不依赖任何外部接口）。若这里一并把它关掉，
       *   用户会看到「只是关了个录入开关，表内查重也被顺带关了」——典型的静默改配置。
       *   故只清 `customerLookup`，`unique` 按用户在 ③ 区块的选择原样保留。
       *   （`'library'` 档需要 customerLookup.enabled 才成立，此时录入已关闭 ⇒ 降级为 `'none'`。）
       */
      onSave(undefined, applyDupMode(field, checkTableUnique ? 'table' : 'none'));
      return;
    }
    if (apisLocal.length === 0) {
      setSaveError(
        '尚未登记任何外部接口。请先到配置面板的「05 客户档案录入接口」区块登记一个接口（含地址与凭证），再回来选择它。'
      );
      return;
    }
    const trimmedApi = apiId.trim();
    // 指定了 apiId 就必须真实存在（不回落到第一个，避免查到别的企业库）
    if (trimmedApi && !apisLocal.some((a) => String(a?.id ?? '').trim() === trimmedApi)) {
      setSaveError('所选的接口已不存在，请重新选择。');
      return;
    }
    /**
     * ★ 判重接口的**存在性校验**（2026-12-07 新增）。
     *
     * 🔴 与 `apiId` 同一条红线：显式指定了就绝不能静默回落。
     *   接口被删/改 id 后若悄悄改用搜索接口去判重，等于**拿企业的候选列表当档案库**——
     *   方向、路径、语义全都不对，却不会报错，只会给出错误的判重结论。
     */
    const trimmedDupApi = dupApiId.trim();
    if (trimmedDupApi && !apisLocal.some((a) => String(a?.id ?? '').trim() === trimmedDupApi)) {
      setSaveError('所选的判重接口已不存在，请重新选择（或清空以跟随搜索接口）。');
      return;
    }
    const hint = noMatchHint.trim();
    /**
     * ★ 关键字公式的**保存期归一化**（`{{客户名称}}` → `{{fldXXX}}`）。
     *
     * 🔴 为什么必须在保存时做、而不是运行时按名字解析：
     *   公式是**长期存储**的配置，而字段名随时可能被改。存名字等于把配置绑在一次重命名上。
     *   保存这一刻字段清单就在手边 —— 这是唯一能可靠替换的时机。
     *   替换不了（重名 / 名字写错）则**原样保留**，由下面 `formulaUnresolved` 当场警告。
     */
    const normalizedFormula = normalizeFormulaRefs(keywordFormula, formulaCandidates);
    /**
     * ★ 空公式**不落盘**：缺省语义就是「用本字段输入做关键字」，
     *   写个 `keywordFormula: ''` 进去纯属浪费体积（customConfig 只有 10240 B）。
     */
    const formulaOut = normalizedFormula.trim();
    /**
     * ★ 开启了「也校验档案库」就必须真的能查。
     *
     * 🔴 为什么在这里拦、而不是等填表人提交时才报错：
     *   判重靠的是接口上的「判重契约」（结论字段路径 + 哪种取值代表已存在）。
     *   契约没配全 → 运行时只能返回 `unknown`。而 `unknown` 按设计**必须拦下提交**
     *   （宁可拦住也不能放重复数据进来）。那就等于**所有人都提交不了**，
     *   而配置者此刻还以为是接口挂了 —— 这个锅必须在配置期就摘掉。
     *   代价不对称：现在多花 10 秒配全契约，远小于上线后全员卡在提交按钮上。
     *
     * 🔴 校验对象是**判重接口**（`effDupApi`），不是搜索接口（2026-12-07 修正）：
     *   两者分开配置后，搜索接口多半**没有**判重契约（它返回的是候选数组、没有结论字段）。
     *   若仍拿搜索接口去校验，就会出现「配好了判重接口、却因搜索接口没契约而存不下」的
     *   无解死锁 —— 用户只能被迫在搜索接口上伪造一份没用的判重契约才能保存。
     */
    if (checkDupInLibrary) {
      if (!effDupApi) {
        setSaveError(
          '选择了「客户档案库判重」，但判重接口解析不出来（接口可能已被删除）。请重新选择，或清空「判重接口」以跟随搜索接口。'
        );
        return;
      }
      if (!isDupContractReady(effDupApi as CustomerApiLike)) {
        setSaveError(
          `选择了「客户档案库判重」，但判重所用的接口「${effDupApi.name?.trim() || '(未命名接口)'}」` +
            '还没配好判重契约。请到配置面板的「05 客户档案录入接口」区块的「② 客户档案库判重接口」' +
            '找到它，打开「启用『客户是否已存在』判重」，填上「判重结论字段路径」并选定' +
            '「哪种取值代表已存在」（可用「测试判重」当场确认）。'
        );
        return;
      }
    }
    /**
     * ★ 互斥补丁（2026-12-08）：把「查重方式」这一档**互斥地**落到字段上。
     *   🔴 由 `applyDupMode` 单点产出，本组件不手写「顺手关掉对方」——
     *     两处 UI（本弹窗 / 字段列表）各写一套必然漂移，导致「幽灵配置」
     *     （界面勾着、运行时不生效）。
     */
    const dupPatch = applyDupMode(
      { ...field, unique: { ...(field.unique ?? { enabled: false }), enabled: checkTableUnique } },
      dupChoice
    );
    onSave(
      {
        enabled: true,
        ...(trimmedApi ? { apiId: trimmedApi } : {}),
        /**
         * 🔴 判重接口**只在真的指定了才落盘**。
         *   留空（跟随搜索接口）时不写键 —— 与 `apiId`、`minChars` 等同一套「偏离才落盘」口径，
         *   省体积（customConfig 仅 10240 B），且语义上「没有这个键」= 旧配置 = 行为不变。
         */
        ...(trimmedDupApi ? { dupApiId: trimmedDupApi } : {}),
        ...(minChars !== DEFAULT_MIN_CHARS ? { minChars } : {}),
        ...(allowFreeText ? { allowFreeText: true } : {}),
        ...(hint ? { noMatchHint: hint } : {}),
        ...(formulaOut ? { keywordFormula: formulaOut } : {}),
        ...(checkDupInLibrary ? { checkDupInLibrary: true } : {}),
      },
      dupPatch
    );
  };

  return (
    <Modal
      title={`客户档案录入 — ${field.label || field.fieldName}`}
      visible={visible}
      onCancel={onCancel}
      onOk={handleSave}
      okText="保存"
      cancelText="取消"
      width={640}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Switch checked={enabled} onChange={(v: boolean) => setEnabled(v)} />
        <Typography.Text strong>启用客户档案录入</Typography.Text>
      </div>

      {enabled ? (
        <>
          {/* ——— ① 选择接口（登记入口唯一：配置面板「05 客户档案录入接口」） ——— */}
          <div
            style={{
              border: '1px solid #e5e6eb',
              borderRadius: 8,
              padding: '10px 12px',
              marginBottom: 14,
              background: '#fafbfc',
            }}
          >
            <div style={{ marginBottom: 8 }}>
              <div className="optionref-label">使用哪个外部企业库接口</div>
              <Select
                style={{ width: '100%' }}
                placeholder={apiOptions.length ? '缺省使用第一个接口' : '尚未登记接口'}
                value={apiId || undefined}
                disabled={apiOptions.length === 0}
                onChange={(v) => setApiId(String(v ?? ''))}
                optionList={apiOptions}
                emptyContent="尚未登记任何接口"
              />
            </div>

            {selectedApi && (
              <Typography.Text type="tertiary" size="small" style={{ display: 'block' }}>
                当前选中：{selectedApi.name?.trim() || '(未命名接口)'}
              </Typography.Text>
            )}

            <Typography.Text
              type="tertiary"
              size="small"
              style={{ display: 'block', marginTop: 6, lineHeight: 1.7 }}
            >
              📍 接口本身（地址 / 鉴权 / 结果路径 / 判重契约）<b>只有一个登记入口</b>：
              配置面板的「<b>05 客户档案录入接口</b>」区块。本弹窗只选「这个字段用哪个接口」。
              接口还没建？到那里点「新增接口」，可一键填入预设并当场「<b>测试连接</b>」「<b>测试判重</b>」。
            </Typography.Text>
          </div>


          {/* ——— ② 请求参数「关键字」的值：公式（对齐飞书原生「发送 HTTP 请求」） ——— */}
          <div
            style={{
              border: '1px solid #d6e4ff',
              borderRadius: 8,
              padding: '10px 12px',
              marginBottom: 14,
              background: '#f5f9ff',
            }}
          >
            <div className="optionref-label" style={{ marginBottom: 6 }}>
              请求参数「关键字」的值（公式，可编辑）
            </div>

            {siblingFields ? (
              <>
                {/* 🔴 可换行：公式输入框 flexBasis 200、插入字段选择器 flexBasis 150（窄屏自动堆叠）。 */}
                <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                  <div ref={formulaWrapRef} style={{ flex: '1 1 200px', minWidth: 0 }}>
                    <Input
                      value={keywordFormula}
                      placeholder="留空 = 用本字段里输入的内容；或 {{字段}} / 前缀{{字段}}后缀"
                      onChange={(v: string) => setKeywordFormula(v)}
                    />
                  </div>
                  <Select
                    style={{ flex: '1 1 150px', minWidth: 0 }}
                    placeholder="插入字段引用"
                    value={undefined}
                    optionList={formulaFieldOptions}
                    onChange={(v) => insertFieldRef(String(v ?? ''))}
                    emptyContent="本区块没有其它可引用字段"
                  />
                </div>

                {/* 效果预览：把 {{id}} 渲染成 [字段名]，配置者一眼确认取的是哪个字段 */}
                <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginBottom: 6 }}>
                  📍 实际效果：<b>{formulaPreview}</b>
                  {!keywordFormula.trim() && '（当前未配置公式）'}
                </Typography.Text>

                {formulaUnresolved.length > 0 && (
                  <Typography.Text
                    type="danger"
                    size="small"
                    style={{ display: 'block', marginBottom: 6, lineHeight: 1.7 }}
                  >
                    ⚠️ 以下引用在本区块找不到对应字段：{formulaUnresolved.join('、')}。
                    保存后填表时该字段的关键字会算不出来（界面会提示引用无法解析）。
                    如果那个字段已被删除，请重新插入；如果写的是字段名，请确认名字没写错。
                  </Typography.Text>
                )}

                {formulaSelfReferenced && (
                  <Typography.Text
                    type="tertiary"
                    size="small"
                    style={{ display: 'block', marginBottom: 6 }}
                  >
                    ℹ️ 公式引用了本字段自己 → 等价于「用输入框里敲的内容做关键字」（与不配公式一致）。
                  </Typography.Text>
                )}

                <Typography.Text
                  type="tertiary"
                  size="small"
                  style={{ display: 'block', lineHeight: 1.7 }}
                >
                  即飞书原生「发送 HTTP 请求」里 <code>keyword : [字段]</code> 的写法。
                  <br />
                  · 留空 → 用本字段输入框里敲的内容（最常用）；
                  <br />
                  · <code>{'{{字段}}'}</code> → 取该字段的值；也支持拼接 <code>{'前缀{{字段}}后缀'}</code>。
                  <br />
                  公式求的是<b>参数值</b>，与「结果数据路径」是两回事（后者描述接口返回结构）。
                </Typography.Text>
              </>
            ) : (
              <Typography.Text type="tertiary" size="small">
                当前入口没有拿到本区块的字段清单，公式编辑不可用（只保留「用本字段输入做关键字」）。
              </Typography.Text>
            )}
          </div>

          {/* ——— ③ 查重口径（二选一：表内唯一性校验 / 外部档案库判重 / 不做） ———
              ★ 2026-12-08 改版（用户明确要求「二选一」）：
                此前是两个可叠加的开关，用户原话是「其次可以选择配置是否开启唯一性校验，
                还是客户档案库查重功能」——「还是」即二选一。改为三选一单选，
                选中任一档自动关掉另一档（互斥由 `applyDupMode` 单点保证）。 */}
          <div
            style={{
              border: '1px solid #e5e6eb',
              borderRadius: 8,
              padding: '10px 12px',
              marginBottom: 14,
            }}
          >
            <div className="optionref-label" style={{ marginBottom: 6 }}>
              查重方式（二选一）
            </div>
            <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginBottom: 8 }}>
              <b>两者只能选一个</b>：查本表适合小数据量、当场即得；查外部档案库适合大数据量，需先配好判重接口。
            </Typography.Text>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              {/* 单选：不做查重 */}
              <Button
                size="small"
                theme={dupChoice === 'none' ? 'solid' : 'borderless'}
                type={dupChoice === 'none' ? 'primary' : 'tertiary'}
                onClick={chooseNoDup}
                title="不做任何查重（本字段允许重复值）"
              >
                不做查重
              </Button>
              {/* 单选：表内唯一性校验 */}
              <Button
                size="small"
                theme={dupChoice === 'table' ? 'solid' : 'borderless'}
                type={dupChoice === 'table' ? 'primary' : 'tertiary'}
                onClick={chooseTableUnique}
                title="提交时校验「本数据表里」有没有同名值（适合小数据量）"
              >
                唯一性校验（查本表）
              </Button>
              {/* 单选：客户档案库判重 */}
              <Button
                size="small"
                theme={dupChoice === 'library' ? 'solid' : 'borderless'}
                type={dupChoice === 'library' ? 'primary' : 'tertiary'}
                onClick={chooseLibraryDup}
                title="向外部客户档案库查「该客户是否已存在」（适合大数据量，需配判重接口）"
              >
                客户档案库判重（查外部库）
              </Button>
            </div>

            {dupChoice === 'table' && (
              <Typography.Text type="tertiary" size="small" style={{ display: 'block' }}>
                ✅ 已选：<b>唯一性校验</b> —— 提交时校验本数据表内是否已有同名值。
                该开关与字段列表的「唯一性校验」联动，改一处即同步。
              </Typography.Text>
            )}

            {dupChoice === 'library' && (
              <div>
                <Typography.Text type="tertiary" size="small" style={{ display: 'block' }}>
                  ✅ 已选：<b>客户档案库判重</b> —— 选中客户名后<b>立刻查询</b>档案库，命中则<b>标红</b>提示
                  （保留值、不阻断录入）；<b>提交时再兜一次</b>，防住手打、公式取值、外部回填等不经过选中的路径。
                  <br />
                  判重契约配在<b>判重接口</b>里，没配全时保存会被拦下。
                </Typography.Text>

                {/* ★ 判重接口单独选（2026-12-07 新增）：两条工作流本来是两件事 */}
                <div style={{ marginTop: 8 }}>
                  {/* 🔴 窄面板可换行：Select 用 flex:1 1 220px 作换行断点 + minWidth:0 允许收缩
                      （flex 项默认 min-width:auto 会拒绝收缩，把窄面板撑破）。 */}
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                      <div className="optionref-label">判重接口（查「客户是否已存在」用）</div>
                      <Select
                        style={{ width: '100%' }}
                        size="small"
                        placeholder={dupOptions.length ? '跟随搜索接口（缺省）' : '尚未登记判重接口'}
                        value={dupApiId || undefined}
                        disabled={dupOptions.length === 0}
                        onChange={(v) => setDupApiId(String(v ?? ''))}
                        optionList={dupOptions}
                        emptyContent="尚未登记判重接口，请到「05 客户档案录入接口」区块的「② 客户档案库判重接口」新增"
                      />
                    </div>
                  </div>
                  <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginTop: 4 }}>
                    留空 = 与上面的<b>搜索接口共用同一个地址</b>。
                    <br />
                    <b>强烈建议单独指定</b>：搜索接口返回「候选公司名」，说的是「国家企业库里有没有这家公司」；
                    判重接口返回「重复 / 不重复」，说的是「我们自己档案库里有没有这个客户」。
                    拿前者判重，会让每个真实存在的公司都被判成「已存在」，拦住全部新客户。
                  </Typography.Text>
                </div>

                <Typography.Text
                  type={effDupApi && isDupContractReady(effDupApi as CustomerApiLike) ? 'tertiary' : 'danger'}
                  size="small"
                  style={{ display: 'block', marginTop: 4 }}
                >
                  {effDupApi && isDupContractReady(effDupApi as CustomerApiLike)
                    ? `✅ 判重将使用「${effDupApi.name?.trim() || '(未命名接口)'}」，其判重契约已配全。`
                    : effDupApi
                      ? `⚠️ 判重将使用「${effDupApi.name?.trim() || '(未命名接口)'}」，但它的判重契约还不完整 —— 请到「05 客户档案录入接口」区块的「② 客户档案库判重接口」补齐。`
                      : '⚠️ 判重接口解析不出来（可能已被删除），请在上方重新选择判重接口。'}
                </Typography.Text>
              </div>
            )}
          </div>

          {/* ——— ④ 策略参数 ——— */}
          <div style={{ marginBottom: 12 }}>
            <div className="optionref-label">触发查询的最少字数</div>
            <InputNumber
              style={{ width: '100%' }}
              min={1}
              max={10}
              value={minChars}
              onChange={(v) => setMinChars(resolveMinChars(Number(v)))}
            />
            <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginTop: 4 }}>
              建议 2 个字。企业库接口通常按调用次数计费，输入不足该字数时不会发起查询。
            </Typography.Text>
          </div>

          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 6 }}>
            <Switch
              size="small"
              checked={allowFreeText}
              onChange={(v: boolean) => setAllowFreeText(v)}
            />
            <div>
              <Typography.Text size="small">允许自由录入（不推荐开启）</Typography.Text>
              <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginTop: 2 }}>
                关闭（缺省）：名称只能从候选列表中选择；未选就离开会被清空并提示。这是防「同一客户多种写法」的核心开关。
                <br />
                开启：允许手打名称（适合接口查不到的小微客户），此时仅提示、不拦截。
              </Typography.Text>
            </div>
          </div>

          <div style={{ marginBottom: 12 }}>
            <div className="optionref-label">未选定就离开时的提示文案（可选）</div>
            <Input
              value={noMatchHint}
              placeholder="留空则使用内置提示"
              onChange={(v: string) => setNoMatchHint(v)}
            />
          </div>

          <Typography.Text type="tertiary" size="small" style={{ display: 'block' }}>
            🔗 请求链路：本插件 → 上面登记的接口地址（你的自建代理）→ 企业库 / 档案库。
            插件是纯前端，无法直连需密钥且未开放跨域的企业库，必须由代理转发。
            <br />
            🔍 三种能力分工（可各自独立开关；「唯一性校验」与「档案库判重」二选一，见上方 ③）：
            ①「唯一性校验」查<b>本数据表</b>内有无同名；
            ②「档案库判重」查<b>外部档案库</b>有无该客户；
            ③「客户档案录入」把名称<b>规范化</b>成规范全称。
          </Typography.Text>        </>
      ) : (
        <Typography.Text type="tertiary" size="small">
          未启用：该文本字段就是普通输入框。开启后，录入时会先按关键字查询企业库，
          用户从<b>规范公司全称</b>候选中选定，从源头避免「同一客户散成多条」。
        </Typography.Text>
      )}

      {saveError && (
        <Typography.Text type="danger" size="small" style={{ display: 'block', marginTop: 8 }}>
          {saveError}
        </Typography.Text>
      )}
    </Modal>
  );
}
