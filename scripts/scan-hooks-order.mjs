/**
 * Hooks 顺序违规扫描器（AST 版）
 * ─────────────────────────────────────────────────────────────
 * 背景（2026-11-06 线上缺陷）：
 *   `RecordDetail.tsx` 里两个 `useMemo` 被写在 `if (loading) return ...` /
 *   `if (!record?.ok) return ...` **之后**，于是 loading 期渲染走提前 return
 *   （hook 不执行）、数据到达后走正常渲染（hook 执行）→ **两次渲染的 hook 数量不同**
 *   → React 抛 `Rendered more hooks than during the previous render.`
 *   → 整棵 RecordEdit 子树被错误边界接住，用户看到「编辑态无法正常编辑」，
 *      宿主侧显示「配置数据发生变更，请重新配置」。
 *
 * 为什么不用正则：
 *   本扫描器前三版都是用正则实现的，**全部漏检**这个已知缺陷。原因是
 *   `if (loading) {` 的 `return` 在下一行、且带花括号缩进，正则要么因为
 *   「if 与 return 不同行」漏掉，要么把 `useEffect` 内部的 `if (!should) return;`
 *   误判。语法层面的问题必须用语法层面（AST）的答案。
 *
 * 检测规则：
 *   在**同一个函数体**的顶层语句序列中，一旦出现「必然提前退出」的语句
 *   （裸 `return`，或 `if` 分支必然 return），其**之后**的任何顶层语句里若出现
 *   `useXxx(...)` 调用，即为违规。
 *
 * 保守处（宁漏不误报，但下面这些在真实代码里的概率极低）：
 *   - `for/while` 体内的 return **不算**必然提前退出（循环可能一次都不执行）；
 *   - 嵌套函数（箭头/函数表达式）内部的 return 不计入外层，
 *     同理嵌套函数内部的 hook 由该函数自身那次扫描负责。
 *
 * 用法：
 *   模块：`scanHooksOrder(sourceText, fileName)` → 违规数组
 *         `scanFiles(paths)` → { files, violations }
 *   CLI ：`node scripts/scan-hooks-order.mjs [dirOrFile...]`（默认 src），
 *         有违规时 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 用 createRequire 而不是 `import ts from 'typescript'`：
// 回归入口是 esbuild bundle 出来的，import 会把 8MB+ 的 typescript 打进产物。
const require_ = createRequire(import.meta.url);
let tsCache = null;
function getTs() {
  if (!tsCache) tsCache = require_('typescript');
  return tsCache;
}

/** 是否 Hook 命名（useXxx / useXxx2） */
function isHookName(name) {
  return /^use[A-Z0-9]/.test(name);
}

/**
 * 该子树里是否存在「必然执行到」的 return。
 * 不进入嵌套函数体（那是它自己的 return）。
 */
function containsReturn(ts, node) {
  if (!node) return false;
  let found = false;
  (function walk(n) {
    if (found || !n) return;
    if (ts.isReturnStatement(n)) {
      found = true;
      return;
    }
    if (ts.isFunctionLike(n) && n !== node) return; // 嵌套函数的 return 不算
    ts.forEachChild(n, walk);
  })(node);
  return found;
}

/**
 * 收集该子树顶层的 hook 调用（不进入嵌套函数体）。
 * `useMemo(() => {...}, [d])` 里的 useMemo 会被收集；箭头函数体内的
 * 嵌套 hook 不收集（由那个箭头函数自身的扫描负责）。
 */
function collectHooks(ts, node, out, sf) {
  (function walk(n) {
    if (!n) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && isHookName(n.expression.text)) {
      out.push({
        name: n.expression.text,
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
      });
    }
    if (ts.isFunctionLike(n) && n !== node) return;
    ts.forEachChild(n, walk);
  })(node);
}

function lineOf(ts, sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * 判断一条顶层语句是否「必然提前退出」。
 * 返回退出所在行号，否则 null。
 */
function earlyExitLine(ts, sf, stmt) {
  if (ts.isReturnStatement(stmt)) return lineOf(ts, sf, stmt);
  if (ts.isIfStatement(stmt)) {
    // 两个分支都 return → 必然退出；只有一个分支 return 也**可能**导致
    // hook 数量在两次渲染间变化，同样危险，故一并视为提前退出。
    const thenExit = containsReturn(ts, stmt.thenStatement);
    const elseExit = stmt.elseStatement ? containsReturn(ts, stmt.elseStatement) : false;
    if (thenExit || elseExit) return lineOf(ts, sf, stmt);
  }
  return null;
}

/**
 * 扫描一段源码。
 * @returns {Array<{functionName:string, hook:string, hookLine:number, afterLine:number}>}
 */
export function scanHooksOrder(sourceText, fileName = '<anonymous>') {
  const ts = getTs();
  const kind = /\.tsx$/i.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, kind);
  const violations = [];

  function scanBody(fnNode, fname) {
    const body = fnNode.body;
    if (!body || !ts.isBlock(body)) return;
    let exited = false;
    let exitLine = 0;
    for (const stmt of body.statements) {
      if (exited) {
        const hooks = [];
        collectHooks(ts, stmt, hooks, sf);
        for (const h of hooks) {
          violations.push({ functionName: fname, hook: h.name, hookLine: h.line, afterLine: exitLine });
        }
      } else {
        const ln = earlyExitLine(ts, sf, stmt);
        if (ln != null) {
          exited = true;
          exitLine = ln;
        }
      }
    }
  }

  (function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      scanBody(node, node.name.text);
    } else if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      const parent = node.parent;
      let name = '<anonymous>';
      if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) name = parent.name.text;
      else if (parent && ts.isPropertyAssignment(parent)) name = parent.name.getText(sf);
      else if (parent && ts.isMethodDeclaration(parent) && parent.name) name = parent.name.getText(sf);
      scanBody(node, name);
    } else if (ts.isMethodDeclaration(node) && node.name) {
      scanBody(node, node.name.getText(sf));
    }
    ts.forEachChild(node, visit);
  })(sf);

  return violations.map((v) => ({ ...v, file: fileName }));
}

/** 递归收集待扫描文件（.ts/.tsx，跳过 .d.ts 与 node_modules/dist） */
export function collectSourceFiles(roots) {
  const out = [];
  const skipDirs = new Set(['node_modules', 'dist', '.git', 'build']);
  for (const root of roots) {
    let st;
    try {
      st = fs.statSync(root);
    } catch {
      continue;
    }
    if (st.isFile()) {
      if (/\.tsx?$/i.test(root) && !/\.d\.ts$/i.test(root)) out.push(root);
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        out.push(...collectSourceFiles([path.join(root, entry.name)]));
      } else if (entry.isFile()) {
        if (/\.tsx?$/i.test(entry.name) && !/\.d\.ts$/i.test(entry.name)) {
          out.push(path.join(root, entry.name));
        }
      }
    }
  }
  return out;
}

/** 扫描一批文件 → { files, violations } */
export function scanFiles(paths) {
  const violations = [];
  for (const f of paths) {
    let src;
    try {
      src = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    violations.push(...scanHooksOrder(src, f));
  }
  return { files: paths.length, violations };
}

/** 按违规规则文本化，便于回归里做稳定断言 */
export function describeViolation(v) {
  return `${v.file}:${v.hookLine} ${v.functionName} 内 ${v.hook}() 位于提前 return(L${v.afterLine}) 之后`;
}

// ── CLI ──────────────────────────────────────────────────────
const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const selfPath = fileURLToPath(import.meta.url);
    // 🔴 必须额外校验自身文件名。
    // 这个模块会被 esbuild 打进 `tests/regression.bundle.mjs`，打包后
    // `import.meta.url` 变成**产物**的 URL，于是 `argv[1] === import.meta.url`
    // 在跑回归时恒成立 → CLI 分支被误触发 → 里面的 `process.exit()` 会
    // 在回归跑到一半时直接把进程干掉（表现为「测试静默结束、exit=0」）。
    if (path.basename(selfPath) !== 'scan-hooks-order.mjs') return false;
    return path.resolve(process.argv[1]) === path.resolve(selfPath);
  } catch {
    return false;
  }
})();

if (isMain) {
  const roots = process.argv.slice(2);
  if (!roots.length) roots.push('src');
  const files = collectSourceFiles(roots);
  const { violations } = scanFiles(files);
  for (const v of violations) console.log(`✗ ${describeViolation(v)}`);
  console.log(`\n扫描文件: ${files.length} ｜ Hooks 顺序违规: ${violations.length}`);
  process.exit(violations.length ? 1 : 0);
}
