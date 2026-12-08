/**
 * 「请求参数值」的**公式模板**求值 —— 纯逻辑，零 import（Node 侧可直接测）。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ★ 需求背景（2026-12-04）
 *
 * 用户要求对齐飞书多维表格**原生「发送 HTTP 请求」工作流**的配置形态：
 *   请求参数（Params）里，值不必是写死的常量，而可以引用**当前表单已录入的字段值**，
 *   以「公式」形式写出来、可编辑 —— 截图里就是 `keyword : [1.点击...][A客...]`，
 *   即插入了字段引用标签。
 *
 * 我们的场景天然需要这个能力：查企业库时，关键字**本质上就是**「填表人刚敲进
 * 『客户名称』输入框的那个字」。之前是硬编码「用本字段自己的输入值」，
 * 一旦需要「用另一个字段的值做关键字」（如『简称搜索、全称写入』），就无解。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 🔴 设计取舍：为什么是「受限模板」而不是完整表达式引擎
 *
 *   ① **体积**：customConfig 只有 10240 B。完整公式引擎（解析器 + 函数库）是几百行
 *      运行时代码，还要把 AST 序列化进配置 —— 直接吃掉预算。
 *   ② **安全**：我们不 `eval`、不 `new Function`。用户写的是**数据**，不是代码。
 *      飞书插件跑在他人浏览器里，任何可执行表达式都是攻击面。
 *   ③ **可解释**：模板跑出来是什么值，用户一眼能推断；出错也能精确指到哪个占位符。
 *
 *   因此只支持两种最简单的形态（覆盖真实需求的绝大多数）：
 *     · 纯文本：`abc`  → 原样
 *     · 字段引用：`{{fieldId}}` 或 `{{fieldName}}` → 取当前表单该字段的值
 *     · 混合：`前缀{{fieldId}}后缀` → 拼接
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 🔴 为什么「不写占位符」时要**回落到本字段自身的输入值**
 *
 *   兼容旧配置（存量 `customerLookup` 没有 `keywordFormula`）——
 *   它们的语义就是「拿本字段的输入做关键字」。若强行要求必须写公式，
 *   所有存量字段会在升级后集体失效（表现为「怎么敲都查不到」）。
 */

/** 公式里的一个片段：纯文本，或对一个字段的引用 */
export type FormulaSegment =
  | { kind: 'text'; text: string }
  | { kind: 'ref'; /** 字段 ID（优先） */ fieldId?: string; /** 字段名（ID 缺失时的兜底） */ fieldName?: string; /** 原始写法，用于报错时回显 */ raw: string };

/** 求值结果：值 + 无法解析的引用（供 UI 如实提示，绝不静默当空串） */
export interface FormulaEvalResult {
  /** 最终拼出来的字符串（对未解析引用，用空串占位并记入 problems） */
  value: string;
  /** 未能解析的引用（如字段被删、名字改了）。非空时 UI 必须提示 */
  problems: string[];
}

/**
 * 把公式模板切成片段。
 *
 * 语法刻意保守：
 *   - 占位符 `{{ ... }}`，内部为**字段 ID 或字段名**（两端空白会裁剪）；
 *   - 未被 `{{ }}` 包住的部分一律是**字面文本**，原样保留（含空格）；
 *   - 未闭合的 `{{`（用户敲了一半）→ 当作**字面文本**，不报错。
 *     理由：配置过程是逐字输入的，输入到一半就报错会一直闪红。
 */
export function parseFormula(raw: string | null | undefined): FormulaSegment[] {
  const s = typeof raw === 'string' ? raw : '';
  const out: FormulaSegment[] = [];
  if (!s) return out;
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf('{{', i);
    if (open < 0) {
      out.push({ kind: 'text', text: s.slice(i) });
      break;
    }
    // `{{` 之前的字面文本
    if (open > i) out.push({ kind: 'text', text: s.slice(i, open) });
    const close = s.indexOf('}}', open + 2);
    if (close < 0) {
      // 未闭合 → 整段当字面文本（用户还在输入）
      out.push({ kind: 'text', text: s.slice(open) });
      break;
    }
    const inner = s.slice(open + 2, close).trim();
    const rawExpr = s.slice(open, close + 2);
    if (!inner) {
      // `{{}}` 空占位 → 当字面文本，避免生成「引用空字段」这种无从解释的东西
      out.push({ kind: 'text', text: rawExpr });
    } else {
      // 形如 `{{字段名}}`：既可能是 id 也可能是名字，交给求值阶段按上下文判断
      out.push({ kind: 'ref', fieldId: inner, fieldName: undefined, raw: rawExpr });
    }
    i = close + 2;
  }
  return out;
}

/** 模板里是否**含有字段引用**（用于 UI 判断「这是公式还是纯常量」） */
export function hasFieldRef(raw: string | null | undefined): boolean {
  return parseFormula(raw).some((seg) => seg.kind === 'ref');
}

/** 从值里取出可参与拼接的文本（与 `utils/displayText` 的宽口径保持一致，但不 import） */
function textOfValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  // 人员 / 选项 / 附件等结构值：尽量取其可读字段，取不到就空串（绝不 JSON.stringify 出乱码进关键字）
  if (Array.isArray(v)) return v.map((x) => textOfValue(x)).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const t = o.text ?? o.name ?? o.value ?? o.fullName;
    if (typeof t === 'string') return t;
    if (typeof t === 'number') return String(t);
  }
  return '';
}

/**
 * 求值。
 *
 * @param raw      公式模板（未配置时传 null/undefined）
 * @param fieldMap 当前表单**已录入**的字段值快照：`{ [fieldId]: value }`
 * @param opts.fieldNameToId 字段名 → 字段 ID 的映射（让用户可以用中文名写公式，见下）
 * @param opts.selfFieldId   本字段 ID：模板**完全没有字段引用**时回落到它的输入值
 *
 * 🔴 关于 `fieldNameToId`：允许按「字段名」写占位符（`{{客户名称}}`）比逼用户记 32 位
 *   fieldId 友好得多 —— 飞书原生工作流给的正是「点选字段」的体验，我们看到的是字段名。
 *   但字段名可能重名/改名，故：**先按 ID 精确匹配，再按名字匹配**，仍匹配不到就记入 problems。
 */
export function evalFormula(
  raw: string | null | undefined,
  fieldMap: Record<string, unknown> | null | undefined,
  opts?: {
    fieldNameToId?: Record<string, string> | null;
    /** 模板无字段引用时的回落字段（通常是本字段自己） */
    selfFieldId?: string | null;
  }
): FormulaEvalResult {
  const segs = parseFormula(raw);
  const values = fieldMap ?? {};
  const nameMap = opts?.fieldNameToId ?? null;
  const problems: string[] = [];

  // ① 完全空的模板 → 回落本字段输入值（兼容存量配置，见文件头说明）
  if (segs.length === 0) {
    const self = String(opts?.selfFieldId ?? '').trim();
    return { value: self ? textOfValue(values[self]) : '', problems };
  }

  // ② 只有字面文本、且完全没有引用 → 视为常量；但若 opts.selfFieldId 提供且这段文本
  //    恰好等于「本字段值」，也无需特判 —— 常量就是常量，原样返回即可。
  let out = '';
  let anyRef = false;
  for (const seg of segs) {
    if (seg.kind === 'text') {
      out += seg.text;
      continue;
    }
    anyRef = true;
    const expr = seg.fieldId ?? '';
    // 先按 fieldId 精确匹配（这也是「字段名写错但 id 对」时仍能工作的关键）
    let resolved: string | null = null;
    if (Object.prototype.hasOwnProperty.call(values, expr)) resolved = expr;
    if (!resolved && nameMap && Object.prototype.hasOwnProperty.call(nameMap, expr)) {
      const mapped = nameMap[expr];
      if (mapped && Object.prototype.hasOwnProperty.call(values, mapped)) resolved = mapped;
    }
    if (!resolved) {
      problems.push(`引用「${expr}」未解析到当前表单字段（可能已被删除或改名）`);
      continue; // 用空串占位，不把 {{...}} 原样吐进关键字
    }
    out += textOfValue(values[resolved]);
  }

  // ③ 有引用但全都没解析出来、且没有任何字面文本 → 结果为空，problems 已记录
  //    （不额外加工：调用方据 problems 决定是否拦截）
  if (!anyRef) {
    /**
     * 纯字面文本模板（如用户把常量写成 `阿里巴巴`）。
     *
     * ⚠️ 这里**不做**「空文本 → 回落本字段值」的兜底：用户明确写了常量，就该用常量。
     *   仅当模板本身为空（segs 长度 0）时才回落 —— 那是「没配」，不是「配了空」。
     */
    return { value: out, problems };
  }
  return { value: out, problems };
}

/**
 * 公式是否处于「需要拦截」的坏状态：有字段引用，但**一个都没解析出来**，
 * 或解析后拼出来是空串。
 *
 * 🔴 为什么单独给这个判定：`evalFormula` 只说「值是什么」，而**要不要阻止查询**
 *   是另一个决策。若把两者混在求值里，UI 就无法区分
 *   「用户还没填那个被引用的字段」（正常，静默等）与「引用根本不存在」（配置坏了，要报错）。
 */
export function judgeFormulaUsable(result: FormulaEvalResult): {
  usable: boolean;
  reason: 'ok' | 'empty' | 'unresolved';
} {
  if (result.problems.length > 0) return { usable: false, reason: 'unresolved' };
  if (!result.value.trim()) return { usable: false, reason: 'empty' };
  return { usable: true, reason: 'ok' };
}

/**
 * 把公式渲染成**人类可读的描述**（配置面板的「效果预览」用）。
 *
 * 例：`{{f_company}}` → `[客户名称]`；`{{f_company}}-测试` → `[客户名称]-测试`
 */
export function describeFormula(
  raw: string | null | undefined,
  fieldLabelOf: (expr: string) => string | undefined
): string {
  const segs = parseFormula(raw);
  if (segs.length === 0) return '(未配置 → 使用本字段的输入内容)';
  return segs
    .map((seg) => {
      if (seg.kind === 'text') return seg.text;
      const expr = seg.fieldId ?? '';
      return `[${fieldLabelOf(expr) || expr}]`;
    })
    .join('');
}

/**
 * 生成「插入字段引用」的占位符文本（供 UI 点选字段时插入）。
 * 统一用 `{{id}}` 形式：id 稳定，字段改名也不会让公式失效。
 */
export function makeFieldRefToken(fieldId: string): string {
  const id = String(fieldId ?? '').trim();
  return id ? `{{${id}}}` : '';
}

/** 归一化用的字段候选（**结构化类型，不 import FieldConfig**，保持本文件零 import） */
export interface FormulaFieldCandidate {
  fieldId: string;
  label?: string | null;
  fieldName?: string | null;
}

/**
 * 关键字的**来源模式**判定 —— 决定填表时「谁来驱动查询」。
 *
 * - `'typing'`：关键字 = 用户在输入框里**正在敲**的内容（`{{本字段}}` 或未配置公式）。
 *   这是最常用、也是存量配置的语义。
 * - `'formula'`：关键字由公式决定（引用了**别的**字段，或干脆是一段常量）；
 *   此时输入框里打字**不再影响**请求参数，界面必须如实说明「关键字取自哪里」，
 *   否则用户会以为自己的输入被吞了。
 *
 * 🔴 为什么必须把这两种模式在纯函数里判定、而不是在组件里内联判断：
 *   这是「同一个公式在配置页预览、填表时求值、测试断言」三处必须一致的语义。
 *   任何一处各写一遍，都会出现「配置里写的是 A、运行时查的是 B」。
 */
export function resolveFormulaMode(
  raw: string | null | undefined,
  selfFieldId?: string | null
): 'typing' | 'formula' {
  const segs = parseFormula(raw);
  // 未配置公式 → 打字模式（兼容存量：拿本字段输入做关键字）
  if (segs.length === 0) return 'typing';
  const refs = segs.filter((s) => s.kind === 'ref') as Array<Extract<FormulaSegment, { kind: 'ref' }>>;
  // 纯字面常量（如 `abc`）→ 由公式决定（用户明确写了常量，就不该被键盘输入覆盖）
  if (refs.length === 0) return 'formula';
  const self = String(selfFieldId ?? '').trim();
  // 引用了本字段 → 打字模式：输入框内容就是关键字
  if (self && refs.some((r) => String(r.fieldId ?? '').trim() === self)) return 'typing';
  return 'formula';
}

/**
 * 把公式里**按字段名**写的引用改写成 fieldId（`{{客户名称}}` → `{{fldXXX}}`）。
 *
 * 🔴 为什么需要这一步（而不是运行时就按名字解析）：字段名会重名、会改名、会带空格，
 *   而公式是**长期存储**的配置。存名字等于把配置绑在一次重命名上 ——
 *   用户改个字段标签，所有表单的关键字查询就集体失效，且界面只会说「引用未解析」。
 *   因此在**保存那一刻**（字段清单还在手边）归一化成 id，是唯一稳的做法。
 *
 * 匹配规则（保守，宁可不动也不错改）：
 *   - 表达式恰好等于某个 fieldId → 保持原样；
 *   - 否则按 label / fieldName 匹配，且**只有一个候选命中**才改写（重名则不猜）；
 *   - 匹配不到 → 原样保留（由 UI 明确警告，绝不静默删掉用户写的东西）。
 */
export function normalizeFormulaRefs(
  raw: string | null | undefined,
  candidates: FormulaFieldCandidate[] | null | undefined
): string {
  const s = typeof raw === 'string' ? raw : '';
  if (!s) return s;
  const list = candidates ?? [];
  const byId = new Set(list.map((c) => String(c.fieldId ?? '').trim()).filter(Boolean));
  const nameToIds = new Map<string, string[]>();
  for (const c of list) {
    const id = String(c.fieldId ?? '').trim();
    if (!id) continue;
    for (const nm of [c.label, c.fieldName]) {
      const n = String(nm ?? '').trim();
      if (!n) continue;
      const arr = nameToIds.get(n) ?? [];
      if (!arr.includes(id)) arr.push(id);
      nameToIds.set(n, arr);
    }
  }
  const segs = parseFormula(s);
  const out = segs
    .map((seg) => {
      if (seg.kind === 'text') return seg.text;
      const expr = String(seg.fieldId ?? '').trim();
      if (byId.has(expr)) return seg.raw; // 已是 id
      const ids = nameToIds.get(expr);
      if (ids && ids.length === 1) return makeFieldRefToken(ids[0]);
      return seg.raw; // 无法唯一确定 → 原样保留
    })
    .join('');
  return out;
}

/**
 * 列出公式里**未能解析到任何候选字段**的引用表达式（供配置页如实警告）。
 * 未闭合的 `{{`、空占位 `{{}}` 走字面文本语义，不计入。
 */
export function unresolvedFormulaRefs(
  raw: string | null | undefined,
  candidates: FormulaFieldCandidate[] | null | undefined
): string[] {
  const list = candidates ?? [];
  const byId = new Set(list.map((c) => String(c.fieldId ?? '').trim()).filter(Boolean));
  const names = new Set<string>();
  for (const c of list) {
    for (const nm of [c.label, c.fieldName]) {
      const n = String(nm ?? '').trim();
      if (n) names.add(n);
    }
  }
  const out: string[] = [];
  for (const seg of parseFormula(raw)) {
    if (seg.kind !== 'ref') continue;
    const expr = String(seg.fieldId ?? '').trim();
    if (byId.has(expr) || names.has(expr)) continue;
    if (!out.includes(expr)) out.push(expr);
  }
  return out;
}
