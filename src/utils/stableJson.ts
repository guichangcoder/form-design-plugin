/**
 * 稳定序列化（键名递归排序）+ 内容指纹。
 *
 * 🔴 为什么要单独一个模块（2026-11-06 配置持久化整改）：
 * 两处判定都要求「同一份内容 → 同一串」，与对象字面量的键顺序无关：
 *   ① **保存后自校验**：把刚写入宿主的 customConfig 与宿主读回的 customConfig 比对，
 *      判断宿主是否真的接住了这次写入。宿主可能把对象重新序列化（键顺序变化），
 *      用原生 JSON.stringify 会误报「不一致」→ 每次都报保存失败，比不校验更糟。
 *   ② **配置草稿是否采纳外部新配置**：ConfigPanel 的 effect 需要判断
 *      「这次传入的 initialConfig 与上次采纳的是不是同一份」。
 *      用引用比较会漏（父级每次 load 都产生新对象），用原生序列化会因键顺序抖动误判。
 *
 * ⚠️ 不要用它在热路径上做大对象的逐字比较：指纹计算是 O(体积)，只应在
 *   「保存一次」「父级配置对象变了」这种低频时机调用，绝不能在输入框 onchange 里调。
 */

/**
 * 稳定序列化：对象键按字典序递归排序，其余类型按 JSON 语义。
 * - undefined / function / symbol 与 JSON.stringify 一致被忽略；
 * - 数组保持原顺序（顺序有语义）；
 * - 循环引用不会出现（配置是纯数据），仍加深度上限防止异常结构把页面卡死。
 */
export function stableStringify(value: unknown, maxDepth = 12): string {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, depth: number): string => {
    if (v === null) return 'null';
    const t = typeof v;
    if (t === 'number') return Number.isFinite(v as number) ? String(v) : 'null';
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(v);
    if (t === 'undefined' || t === 'function' || t === 'symbol') return 'null';
    if (depth > maxDepth) return '"[depth]"';
    if (typeof v === 'object') {
      const obj = v as object;
      if (seen.has(obj)) return '"[circular]"';
      seen.add(obj);
      try {
        if (Array.isArray(v)) {
          return `[${v.map((x) => walk(x, depth + 1)).join(',')}]`;
        }
        const rec = v as Record<string, unknown>;
        const keys = Object.keys(rec)
          .filter((k) => {
            const val = rec[k];
            return !(val === undefined || typeof val === 'function' || typeof val === 'symbol');
          })
          .sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${walk(rec[k], depth + 1)}`).join(',')}}`;
      } finally {
        seen.delete(obj);
      }
    }
    return 'null';
  };
  return walk(value, 0);
}

/**
 * 两份数据是否「内容等价」（键顺序无关）。
 * 语义：undefined 字段与缺字段视为相同（stableStringify 会把它们一起丢掉）。
 */
export function sameContent(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/**
 * 内容指纹：稳定序列化后的字符串本身。
 * 调用方通常只用它做「是否变化」的判断，不解析。
 */
export function contentFingerprint(value: unknown): string {
  return stableStringify(value);
}
