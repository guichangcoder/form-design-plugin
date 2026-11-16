/**
 * 人员名册引用（personRef）的**纯逻辑**：从名册源表记录中抽取出人员候选。
 *
 * 🔴 为什么必须抽成不依赖 React / SDK 的纯函数（本项目铁律）：
 *   「候选里出现了裸 id」「候选少了人」「候选重复」这类缺陷都是**运行时产出**问题，
 *   源码正则断言只能证明某段代码存在，证明不了它跑出来的数组是对的。
 *   抽成纯函数后，回归测试可直接喂真实单元格结构、断言真实返回值，
 *   反向注入（把去重/展开删掉）必然被抓到。
 *
 * ★ 与 `optionRef`（`utils/optionRef.ts` 的 `resolveRefOptions`）的关键差异：
 *   - optionRef 的值域是**字符串**（选项名）→ 用于单选/多选字段；
 *   - personRef 的值域是**对象 `{ id, name }`**（写入契约 `IOpenUser[]`，只需 `id`）
 *     → 用于人员字段。
 *   两者绝不能互相套用：把人员单元格当字符串处理会得到「显示正常、写入失败」的假象。
 */

/** 人员候选（与 SDK `IOpenUser` 对齐，只保留写入与展示所需的最小集） */
export interface PersonCandidate {
  id: string;
  name?: string;
  enName?: string;
}

/** 名册引用配置（结构化最小集，避免 import types 造成循环依赖） */
export interface PersonRefLike {
  tableId?: string;
  fieldId?: string;
  includeSelf?: boolean;
}

/**
 * 人员引用是否**完整配置**（可据此决定是否走名册通道）。
 * 与 `hasOptionRef` 同构：tableId + fieldId 都在才算配好，
 * 只配一半（用户选完表还没选字段）时**不得**切换通道，否则会放出空候选。
 */
export function hasPersonRef(field: { personRef?: PersonRefLike | null } | null | undefined): boolean {
  const r = field?.personRef;
  return !!r?.tableId && !!r?.fieldId;
}

/**
 * 从一个「人员字段单元格」抽取出人员列表。
 *
 * 单元格形态（实测 + SDK 契约）：
 *   - 常规：`[{ id: 'ou_xxx', name: '张三', enName?: 'Zhang San' }, ...]`
 *   - 字段值为空：`[]` / `null` / `undefined`
 *   - 旧宿主 / stringValue 取数：可能是 `'张三'` 之类的**纯字符串**（无 id）
 *   - 脏数据：数组中混入 `null` / 缺 `id` 的项
 *
 * 规则：
 *   - 只保留**有 id** 的项（没有 id 无法写入，留着只会让用户选中后提交失败）；
 *   - 剥掉多余字段（只留 id/name/enName），避免把整行元数据带进内存；
 *   - 绝不抛错（脏数据一律跳过），调用方无需 try/catch。
 */
export function extractPersonCandidates(cell: unknown): PersonCandidate[] {
  if (!Array.isArray(cell)) return [];
  const out: PersonCandidate[] = [];
  for (const item of cell) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    if (!id) continue;
    const name = typeof o.name === 'string' && o.name ? o.name : undefined;
    const enName = typeof o.enName === 'string' && o.enName ? o.enName : undefined;
    out.push({ id, name, enName });
  }
  return out;
}

/** 源表记录的最小结构（只需要 fields） */
export interface PersonSourceRecord {
  fields?: Record<string, unknown>;
  recordId?: string;
}

/**
 * 从名册源表的记录集合中解析出**候选人员池**。
 *
 * 规则（与「受控名册表」语义一致）：
 *   - 只读 `fieldId` 这一列（一张表一个人员字段）；
 *   - 每个单元格可能是多个人 → **逐个展开**（人员字段本身是多值，不像文本需要拆词）；
 *   - 按 `id` **去重、保序**（先出现的先排）；
 *   - **同名不同人不去重**（id 才是身份，姓名可能重名）；
 *   - 姓名取 `name` → `enName` 兜底；都没有则留空（由渲染层用「打开查看」式中性文案兜底，
 *     绝不把 open_id 当姓名显示 —— 见 `utils/personLabel.ts`）。
 *
 * @param records 名册源表记录（已翻页取回的部分或全部）
 * @param fieldId 名册表中的人员字段 ID
 */
export function resolvePersonCandidates(
  records: Array<PersonSourceRecord | null | undefined> | null | undefined,
  fieldId: string
): PersonCandidate[] {
  const fid = typeof fieldId === 'string' ? fieldId.trim() : '';
  if (!fid) return [];
  const seen = new Set<string>();
  const out: PersonCandidate[] = [];
  for (const rec of records ?? []) {
    const cell = rec?.fields?.[fid];
    for (const p of extractPersonCandidates(cell)) {
      if (seen.has(p.id)) {
        // 已见过：只在「原来没名字、这次有名字」时补上（先出现的记录可能恰好没带 name）
        const prev = out.find((x) => x.id === p.id);
        if (prev && !prev.name && !prev.enName) {
          prev.name = p.name;
          prev.enName = p.enName;
        }
        continue;
      }
      seen.add(p.id);
      out.push({ ...p });
    }
  }
  return out;
}

/**
 * 合并「名册候选」与「当前用户」，供下拉使用。
 *
 * - `includeSelf !== false` 时把当前用户并到**队首**（明确缺省为「并入」）；
 * - 名册里已收录本人时**不重复添加**，但会用名册里的真名补全本人条目
 *   （名册给的是真名，比「我（当前用户）」更利于辨认，但显示优先级仍由
 *   `personLabel.resolvePersonLabel` 决定 —— 它认得 meId 会优先显示真名）。
 */
export function mergeWithSelf(
  candidates: Array<PersonCandidate | null | undefined> | null | undefined,
  me: PersonCandidate | null | undefined,
  includeSelf: boolean
): PersonCandidate[] {
  const list: PersonCandidate[] = [];
  const seen = new Set<string>();
  for (const c of candidates ?? []) {
    if (!c?.id || seen.has(c.id)) continue;
    seen.add(c.id);
    list.push({ id: c.id, name: c.name, enName: c.enName });
  }
  if (!includeSelf || !me?.id) return list;
  const exist = list.find((x) => x.id === me.id);
  if (exist) {
    // 名册已收录本人：用名册的真名补全（本人候选通常无 name）
    if (!exist.name && me.name) exist.name = me.name;
    return list;
  }
  return [{ id: me.id, name: me.name, enName: me.enName }, ...list];
}

/**
 * 本地关键字过滤（名册候选已全量在手时使用）。
 *
 * 与服务端过滤的区别：名册表由管理员维护、规模可控（通常几百到几千人），
 * 一次性取回后本地过滤即可秒出，且**不需要**服务端 filter 支持 ——
 * 避免重蹈「服务端过滤被宿主忽略 → 搜不到」的覆辙。
 *
 * 匹配范围：name / enName / id 三者任一包含关键字（大小写不敏感）。
 * 空关键字 → 原样返回（不复制数组，调用方自行决定是否复制）。
 */
export function filterPersonCandidates(
  candidates: PersonCandidate[],
  keyword: string
): PersonCandidate[] {
  const kw = (keyword ?? '').trim().toLowerCase();
  if (!kw) return candidates ?? [];
  return (candidates ?? []).filter((c) => {
    if (!c?.id) return false;
    if (c.id.toLowerCase().includes(kw)) return true;
    if ((c.name ?? '').toLowerCase().includes(kw)) return true;
    if ((c.enName ?? '').toLowerCase().includes(kw)) return true;
    return false;
  });
}

/**
 * 候选池 → id→姓名 映射（供 `personLabel.resolvePersonLabel` 使用）。
 * 只收真名，绝不把 id 当姓名 —— 与本项目人员显示铁律一致。
 */
export function buildPersonNameMap(
  candidates: Array<PersonCandidate | null | undefined> | null | undefined
): Map<string, string> {
  const map = new Map<string, string>();
  for (const c of candidates ?? []) {
    if (!c?.id) continue;
    const name = c.name || c.enName;
    if (name) map.set(c.id, name);
  }
  return map;
}
