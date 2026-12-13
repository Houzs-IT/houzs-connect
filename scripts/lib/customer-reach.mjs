// Which writes can reach outside the company, directly or through helpers
// (security review of #266, blockers 1-2). A function-level call graph built
// with the TypeScript checker: from an action's export, every function it
// references (called, passed as a callback, or reached through a lazy
// import()) is followed, across files, until one of the sinks below.
//
// Sinks:
//   - "network": the global fetch (WhatsApp / Meta, the ERP, mail, any API);
//   - "automation": the automation runner (src/lib/automation/dispatch.ts,
//     engine.ts, sweeper.ts: starting or continuing runs that message customers);
//   - "drip": src/lib/drip.ts (timed customer messages).
// Over-approximate on purpose: a reference counts as a call, so a write that
// could reach a sink is listed, and the catalog must say why that is safe.

import ts from "typescript";
import { dirname, resolve, sep } from "node:path";

const SINK_FILES = [
  ["automation", `${sep}src${sep}lib${sep}automation${sep}dispatch.ts`],
  ["automation", `${sep}src${sep}lib${sep}automation${sep}engine.ts`],
  ["automation", `${sep}src${sep}lib${sep}automation${sep}sweeper.ts`],
  ["drip", `${sep}src${sep}lib${sep}drip.ts`],
];

export function buildReach(root) {
  const cfgPath = resolve(root, "tsconfig.json");
  const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, dirname(cfgPath));
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();
  const srcRoot = resolve(root, "src") + sep;
  const memo = new Map(); // node -> Set<sink>

  const isFn = (d) =>
    ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isFunctionExpression(d) || ts.isArrowFunction(d);
  // The function-like node behind a declaration (const x = async () => …, too).
  function fnOf(d) {
    if (!d) return null;
    if (isFn(d)) return d;
    if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer) {
      let i = d.initializer;
      while (ts.isCallExpression(i) && i.arguments.length && (isFn(i.arguments[0]) || ts.isCallExpression(i.arguments[0]))) i = i.arguments[0]; // cache(fn), wrap(fn)
      if (isFn(i)) return i;
      if (ts.isCallExpression(i) || ts.isIdentifier(i)) return d; // walk the initializer as a body
    }
    return null;
  }
  function resolveSym(node) {
    let s = checker.getSymbolAtLocation(node);
    if (s && s.flags & ts.SymbolFlags.Alias) {
      try {
        s = checker.getAliasedSymbol(s);
      } catch {
        /* unresolved alias */
      }
    }
    return s;
  }
  function sinkOfFile(f) {
    for (const [name, frag] of SINK_FILES) if (f.includes(frag)) return name;
    return null;
  }

  function reach(fnNode, stack = new Set()) {
    if (memo.has(fnNode)) return memo.get(fnNode);
    if (stack.has(fnNode)) return new Set();
    stack.add(fnNode);
    const out = new Set();
    const visit = (n) => {
      if (ts.isIdentifier(n)) {
        if (n.text === "fetch") {
          const s = checker.getSymbolAtLocation(n);
          const decl = s?.declarations?.[0];
          if (decl && !decl.getSourceFile().fileName.startsWith(srcRoot)) out.add("network");
        }
        const s = resolveSym(n);
        for (const d of s?.declarations ?? []) {
          const f = d.getSourceFile().fileName;
          if (!f.startsWith(srcRoot)) continue;
          const sink = sinkOfFile(f);
          if (sink) {
            out.add(`${sink}:${s.name}`);
            continue;
          }
          const fn = fnOf(d);
          if (fn && fn !== fnNode) for (const x of reach(fn, stack)) out.add(x);
        }
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fnNode, visit);
    stack.delete(fnNode);
    memo.set(fnNode, out);
    return out;
  }

  /** Sinks reachable from an export of a file (absolute path). */
  return function sinksOf(file, exportName) {
    const sf = program.getSourceFile(file);
    if (!sf) throw new Error(`not in the program: ${file}`);
    const modSym = checker.getSymbolAtLocation(sf);
    const ex = modSym && checker.getExportsOfModule(modSym).find((s) => s.name === exportName);
    if (!ex) throw new Error(`no export ${exportName} in ${file}`);
    let s = ex;
    if (s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
    const out = new Set();
    for (const d of s.declarations ?? []) {
      const fn = fnOf(d) ?? d;
      for (const x of reach(fn)) out.add(x);
    }
    return [...out].sort();
  };
}
