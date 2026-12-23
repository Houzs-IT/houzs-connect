// What a write can reach, directly or through helpers (security reviews of
// #266). A function-level call graph built with the TypeScript checker: from an
// action's export, every function it references (called, passed as a callback,
// or reached through a lazy import()) is followed, across files.
//
// sinksOf(file, export): the outside it can reach.
//   - "network": the global fetch (WhatsApp / Meta, the ERP, mail, any API);
//   - "automation": the automation runner (src/lib/automation/dispatch.ts,
//     engine.ts, sweeper.ts: starting or continuing runs that message customers);
//   - "drip": src/lib/drip.ts (timed customer messages).
// writesOf(file, export): the connect.* tables it can insert into, update or
//   delete from (drizzle insert / update / delete, and raw SQL text).
// readsOfFiles(files): every connect.* table the code of those files (and all it
//   calls) reads or writes: used for what the senders look at.
// Over-approximate on purpose: a reference counts as a call.

import ts from "typescript";
import { dirname, resolve, sep } from "node:path";

const SINK_FILES = [
  ["automation", `${sep}src${sep}lib${sep}automation${sep}dispatch.ts`],
  ["automation", `${sep}src${sep}lib${sep}automation${sep}engine.ts`],
  ["automation", `${sep}src${sep}lib${sep}automation${sep}sweeper.ts`],
  ["drip", `${sep}src${sep}lib${sep}drip.ts`],
];
const SCHEMA = `${sep}src${sep}db${sep}schema.ts`;
const RAW_WRITE = /\b(?:insert\s+into|update|delete\s+from)\s+"?connect"?\s*\.\s*"?(\w+)"?/gi;
/** Raw SQL that REMOVES rows: used by the removal-card ratchet (owner 2026-12-23). */
const RAW_DELETE = /\bdelete\s+from\s+"?connect"?\s*\.\s*"?(\w+)"?/gi;
const RAW_ANY = /"?connect"?\s*\.\s*"?([a-z_][a-z0-9_]*)"?/gi;

export function buildReach(root) {
  const cfgPath = resolve(root, "tsconfig.json");
  const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, dirname(cfgPath));
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();
  const srcRoot = resolve(root, "src") + sep;
  const memo = { sinks: new Map(), all: new Map() };

  // schema export name -> table name (connect.table("contact_tag", …)).
  const tableOfExport = new Map();
  const schemaSf = program.getSourceFiles().find((f) => f.fileName.endsWith(SCHEMA));
  const tableOfDecl = (d) => {
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer || !ts.isCallExpression(d.initializer)) return null;
    const c = d.initializer;
    if (!ts.isPropertyAccessExpression(c.expression) || c.expression.name.text !== "table") return null;
    const a = c.arguments[0];
    return a && ts.isStringLiteral(a) ? a.text : null;
  };
  if (schemaSf) {
    ts.forEachChild(schemaSf, function v(n) {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
        const t = tableOfDecl(n);
        if (t) tableOfExport.set(n.name.text, t);
      }
      ts.forEachChild(n, v);
    });
  }

  const isFn = (d) =>
    ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isFunctionExpression(d) || ts.isArrowFunction(d);
  function fnOf(d) {
    if (!d) return null;
    if (isFn(d)) return d;
    if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer) {
      let i = d.initializer;
      while (ts.isCallExpression(i) && i.arguments.length && (isFn(i.arguments[0]) || ts.isCallExpression(i.arguments[0]))) i = i.arguments[0]; // cache(fn), wrap(fn)
      if (isFn(i)) return i;
      if (ts.isCallExpression(i) || ts.isIdentifier(i)) return d;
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
  const sinkOfFile = (f) => {
    for (const [name, frag] of SINK_FILES) if (f.includes(frag)) return name;
    return null;
  };
  const tableOfNode = (n) => {
    if (!ts.isIdentifier(n)) return null;
    const s = resolveSym(n);
    for (const d of s?.declarations ?? []) if (d.getSourceFile().fileName.endsWith(SCHEMA)) return tableOfDecl(d);
    return null;
  };

  // mode "sinks": stop at the sink files and report them; mode "all": walk everything (tables only).
  function reach(fnNode, mode, stack = new Set()) {
    const m = memo[mode];
    if (m.has(fnNode)) return m.get(fnNode);
    const out = { sinks: new Set(), writes: new Set(), reads: new Set(), deletes: new Set() };
    if (stack.has(fnNode)) return out;
    stack.add(fnNode);
    const merge = (o) => {
      for (const k of ["sinks", "writes", "reads", "deletes"]) for (const x of o[k]) out[k].add(x);
    };
    const visit = (n) => {
      // Raw SQL text.
      if (ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isStringLiteral(n)) {
        const text = n.text;
        for (const x of text.matchAll(RAW_WRITE)) out.writes.add(x[1]);
        for (const x of text.matchAll(RAW_DELETE)) out.deletes.add(x[1]);
        for (const x of text.matchAll(RAW_ANY)) out.reads.add(x[1]);
      }
      // Drizzle: db.insert(table) / db.update(table) / db.delete(table).
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ["insert", "update", "delete"].includes(n.expression.name.text) && n.arguments[0]) {
        const t = tableOfNode(n.arguments[0]);
        if (t) {
          out.writes.add(t);
          if (n.expression.name.text === "delete") out.deletes.add(t);
        }
      }
      // Drizzle relational queries: db.query.<export>.findMany(…).
      if (ts.isPropertyAccessExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "query") {
        const t = tableOfExport.get(n.name.text);
        if (t) out.reads.add(t);
      }
      if (ts.isIdentifier(n)) {
        if (mode === "sinks" && n.text === "fetch") {
          const s = checker.getSymbolAtLocation(n);
          const decl = s?.declarations?.[0];
          if (decl && !decl.getSourceFile().fileName.startsWith(srcRoot)) out.sinks.add("network");
        }
        const s = resolveSym(n);
        for (const d of s?.declarations ?? []) {
          const f = d.getSourceFile().fileName;
          if (!f.startsWith(srcRoot)) continue;
          if (f.endsWith(SCHEMA)) {
            const t = tableOfDecl(d);
            if (t) out.reads.add(t);
            continue;
          }
          const sink = mode === "sinks" ? sinkOfFile(f) : null;
          if (sink) {
            out.sinks.add(`${sink}:${s.name}`);
            continue;
          }
          const fn = fnOf(d);
          if (fn && fn !== fnNode) merge(reach(fn, mode, stack));
        }
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fnNode, visit);
    stack.delete(fnNode);
    m.set(fnNode, out);
    return out;
  }

  function exportNodes(file, exportName) {
    const sf = program.getSourceFile(file);
    if (!sf) throw new Error(`not in the program: ${file}`);
    const modSym = checker.getSymbolAtLocation(sf);
    const ex = modSym && checker.getExportsOfModule(modSym).find((s) => s.name === exportName);
    if (!ex) throw new Error(`no export ${exportName} in ${file}`);
    let s = ex;
    if (s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
    return (s.declarations ?? []).map((d) => fnOf(d) ?? d);
  }
  const union = (nodes, mode, key) => {
    const out = new Set();
    for (const n of nodes) for (const x of reach(n, mode)[key]) out.add(x);
    return [...out].sort();
  };

  return {
    /**
     * Every file under src/ that references one of `names` declared in `declFile`
     * (a call, a callback, a re-export): who calls the senders.
     */
    referencingFiles: (declFile, names) => {
      const want = new Set(names);
      const out = new Set();
      for (const sf of program.getSourceFiles()) {
        if (!sf.fileName.startsWith(srcRoot) || sf.fileName === declFile) continue;
        ts.forEachChild(sf, function v(n) {
          if (ts.isIdentifier(n) && want.has(n.text)) {
            const s = resolveSym(n);
            if (s?.declarations?.some((d) => d.getSourceFile().fileName === declFile)) out.add(sf.fileName);
          }
          ts.forEachChild(n, v);
        });
      }
      return [...out].sort();
    },
    /** The outside an export can reach (see the header). */
    sinksOf: (file, exportName) => union(exportNodes(file, exportName), "sinks", "sinks"),
    /** The connect.* tables an export can write, through everything it calls. */
    writesOf: (file, exportName) => union(exportNodes(file, exportName), "all", "writes"),
    /**
     * The connect.* tables this export REMOVES ROWS FROM, directly or through a
     * helper (drizzle db.delete(table) or raw "delete from connect.x"). The
     * removal-card ratchet asks this, not the wording of the id or the path:
     * an action called "save" or "update" that deletes rows still needs a
     * removal card (owner 2026-12-23).
     */
    deletesOf: (file, exportName) => union(exportNodes(file, exportName), "all", "deletes"),
    /** Every connect.* table the code of these files touches, through everything it calls. */
    readsOfFiles: (files) => {
      const nodes = files.map((f) => {
        const sf = program.getSourceFile(f);
        if (!sf) throw new Error(`not in the program: ${f}`);
        return sf;
      });
      const out = new Set();
      for (const n of nodes) {
        const r = reach(n, "all");
        for (const x of r.reads) out.add(x);
        for (const x of r.writes) out.add(x);
      }
      return [...out].sort();
    },
  };
}
