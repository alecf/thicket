// Task 1.3 of docs/plans/2026-10-01-multi-language.md: the Go baseline.
//
// Parses a Go repository with web-tree-sitter and feeds the real clustering
// and ranking code, with NO profile rules by default. The rewrite parses Go
// with `go/ast` (D4). The two trees are close enough to answer the plan's
// questions about duplication. They are not close enough to reuse a kind name.
//
//   bun prototypes/go-baseline.ts <repo-dir> <out-dir> [--depth 3] [--rules]
//
// Writes <out-dir>/findings.md (top findings with excerpts, for classifying by
// hand) and <out-dir>/summary.json (every count this script measures).
//
// The token stream follows prototypes/python-baseline.ts:
//   - A named node becomes its kind, prefixed `go.`.
//   - An identifier leaf becomes `Id:<text>`. L1 α-renames it.
//   - A literal leaf becomes `<kind>:<text>` at L0 and `<kind>` at L1.
//   - An anonymous node becomes a bare kind token and counts as no node.
//     Brackets, commas, colons and semicolons are dropped. Quote tokens stay,
//     so a raw string and an interpreted string differ.
//
// `--rules` applies the direct analogues of the TypeScript profile's
// IGNORED_KINDS. ImportDeclaration and its parts map to `import_declaration`,
// `import_spec_list` and `import_spec`. There is no export clause in Go, and
// the package clause is the nearest thing to module boilerplate, so
// `package_clause` is ignored too. Parameter maps to `parameter_declaration`
// and `variadic_parameter_declaration`, and the list that holds them,
// `parameter_list`, is ignored as the Python prototype ignores `parameters`.
// Go has no destructuring, so the binding-pattern kinds have no analogue.
//
// Package edges come from go.mod and go.work, with no Go toolchain (D5).

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Language, Parser, type Node as TSNode } from "web-tree-sitter";
import { clusterFragments, type Cluster, type Occurrence } from "../src/fingerprint/cluster.js";
import type { ShapedFragment } from "../src/fingerprint/shape.js";
import { normalizeL0, normalizeL1 } from "../src/fingerprint/normalize.js";
import { sketchOf } from "../src/fingerprint/sketch.js";
import { hasGeneratedBanner, isGeneratedPath } from "../src/extract/exclude.js";
import { propagationCost, stronglyConnected } from "../src/graph/metrics.js";
import { initHash } from "../src/hash.js";
import { compareStrings } from "../src/order.js";
import { rankClusters, subsume, type Ranked } from "../src/report/rank.js";

const args = process.argv.slice(2);
const repo = resolve(args[0]!);
const out = resolve(args[1]!);
const flag = (name: string, dflt: string) => {
  const i = args.indexOf(name);
  return i === -1 ? dflt : args[i + 1]!;
};
// Same presets as src/cli.ts.
const PRESETS: Record<number, { minNodes: number; minLines: number; maxFindings: number }> = {
  1: { minNodes: 40, minLines: 10, maxFindings: 10 },
  2: { minNodes: 25, minLines: 6, maxFindings: 20 },
  3: { minNodes: 15, minLines: 4, maxFindings: 40 },
  4: { minNodes: 10, minLines: 3, maxFindings: 80 },
  5: { minNodes: 6, minLines: 2, maxFindings: 200 },
};
const preset = { ...PRESETS[Number(flag("--depth", "3"))]! };
const RULES = args.includes("--rules");
const RULE_IGNORED = new Set([
  "import_declaration",
  "import_spec_list",
  "import_spec",
  "package_clause",
  "parameter_list",
  "parameter_declaration",
  "variadic_parameter_declaration",
]);
mkdirSync(out, { recursive: true });

// ------------------------------------------------------------------- parser
const here = dirname(new URL(import.meta.url).pathname);
const grammar = join(here, "..", "node_modules", "tree-sitter-go", "tree-sitter-go.wasm");
await Parser.init();
await initHash();
const parser = new Parser();
parser.setLanguage(await Language.load(grammar));

const IDENTIFIER_LEAVES = new Set(["identifier", "field_identifier", "type_identifier", "package_identifier"]);
const LITERAL_LEAVES = new Set([
  "int_literal",
  "float_literal",
  "imaginary_literal",
  "rune_literal",
  "interpreted_string_literal_content",
  "raw_string_literal_content",
  "escape_sequence",
  "true",
  "false",
  "nil",
  "iota",
]);
const DROPPED_PUNCTUATION = new Set(["(", ")", "[", "]", "{", "}", ",", ":", ";", "\n"]);

// ------------------------------------------------------------------- files
const SKIP_DIRS = new Set([".git", "vendor", "node_modules"]);

function walkFiles(dir: string, accept: (name: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort(compareStrings)) {
      if (SKIP_DIRS.has(name)) continue;
      const abs = join(d, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (accept(name)) found.push(abs);
    }
  };
  walk(dir);
  return found;
}

const rel = (abs: string) => relative(repo, abs).split(sep).join("/");
const dirOf = (p: string) => (dirname(p) === "." ? "" : dirname(p));
const isTestPath = (p: string) => /_test\.go$/.test(p) || /(^|\/)testdata\//.test(p);
// Go's own convention: https://go.dev/s/generatedcode
const GO_GENERATED = /^\/\/ Code generated .* DO NOT EDIT\.$/m;

const all = walkFiles(repo, (n) => n.endsWith(".go")).map((abs) => ({ abs, path: rel(abs) }));
const counts = {
  onDisk: all.length,
  generatedDir: 0,
  shippingBanner: 0,
  goConventionBanner: 0,
  goConventionMissedByShipping: 0,
  analyzed: 0,
  testFiles: 0,
  externalTestFiles: 0,
};
const files: { path: string; text: string }[] = [];
for (const f of all) {
  if (isGeneratedPath(f.path)) {
    counts.generatedDir++;
    continue;
  }
  const text = readFileSync(f.abs, "utf8");
  const shipping = hasGeneratedBanner(text);
  const convention = GO_GENERATED.test(text);
  if (shipping) counts.shippingBanner++;
  if (convention) counts.goConventionBanner++;
  if (convention && !shipping) counts.goConventionMissedByShipping++;
  if (shipping || convention) continue;
  files.push({ path: f.path, text });
  if (isTestPath(f.path)) counts.testFiles++;
  if (/_test\.go$/.test(f.path) && /^package \w+_test\b/m.test(text)) counts.externalTestFiles++;
}
counts.analyzed = files.length;

// --------------------------------------------------------------- fragments
interface Result {
  nodeCount: number;
  l0: string[];
  l1: string[];
  identifiers: number;
  literals: number;
}

function push(parent: string[], child: readonly string[]) {
  parent.push("(");
  for (const t of child) parent.push(t);
  parent.push(")");
}

/** Every identifier leaf per file, with whether it is a composite-literal key. */
const leaves = new Map<string, { start: number; text: string; key: boolean }[]>();

function isLiteralKey(node: TSNode): boolean {
  // keyed_element > literal_element(key) > identifier
  const el = node.parent;
  const keyed = el?.parent;
  return el?.type === "literal_element" && keyed?.type === "keyed_element" && keyed.namedChild(0)?.id === el.id;
}

function extract(path: string, root: TSNode): ShapedFragment[] {
  const outFrags: ShapedFragment[] = [];
  const fileLeaves: { start: number; text: string; key: boolean }[] = [];
  let counter = 0;
  const visit = (node: TSNode, parentId: number): Result => {
    if (!node.isNamed) {
      const kind = `go.${node.type}`;
      return { nodeCount: 0, l0: [kind], l1: [kind], identifiers: 0, literals: 0 };
    }
    const id = counter++;
    const kind = `go.${node.type}`;
    const l0: string[] = [kind];
    const l1: string[] = [kind];
    let nodeCount = 1;
    let identifiers = 0;
    let literals = 0;
    const children = node.children.filter((c): c is TSNode => c !== null);
    for (const child of children) {
      if (!child.isNamed && DROPPED_PUNCTUATION.has(child.type)) continue;
      if (child.type === "comment") continue;
      const r = visit(child, id);
      nodeCount += r.nodeCount;
      identifiers += r.identifiers;
      literals += r.literals;
      if (child.isNamed) push(l0, r.l0), push(l1, r.l1);
      else l0.push(r.l0[0]!), l1.push(r.l1[0]!);
    }
    if (children.length === 0) {
      if (IDENTIFIER_LEAVES.has(node.type)) {
        l0[0] = `Id:${node.text}`;
        l1[0] = `Id:${node.text}`;
        identifiers = 1;
        fileLeaves.push({ start: node.startIndex, text: node.text, key: isLiteralKey(node) });
      } else if (LITERAL_LEAVES.has(node.type)) {
        l0[0] = `${kind}:${node.text}`;
        l1[0] = kind;
        literals = 1;
      }
    }
    const line = node.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;
    const skip = RULES && RULE_IGNORED.has(node.type);
    if (!skip && nodeCount >= preset.minNodes && endLine - line + 1 >= preset.minLines) {
      const named = identifiers + literals;
      const sketch = sketchOf(l1);
      outFrags.push({
        filePath: path,
        kind,
        nodeCount,
        start: node.startIndex,
        end: node.endIndex,
        line,
        endLine,
        parentId,
        literalShare: named === 0 ? 0 : literals / named,
        l0: normalizeL0(l0),
        l1: normalizeL1(l1),
        ...(sketch === undefined ? {} : { sketch }),
      });
    }
    return { nodeCount, l0, l1, identifiers, literals };
  };
  for (const child of root.namedChildren) if (child && child.type !== "comment") visit(child, -1);
  leaves.set(path, fileLeaves);
  return outFrags;
}

// ------------------------------------------------------- module resolution
interface Mod {
  path: string; // module path from go.mod
  dir: string; // repo-relative directory
}
const mods: Mod[] = [];
for (const abs of walkFiles(repo, (n) => n === "go.mod")) {
  const text = readFileSync(abs, "utf8");
  const m = /^module\s+(\S+)/m.exec(text);
  if (m) mods.push({ path: m[1]!.replace(/"/g, ""), dir: dirOf(rel(abs)) });
}
// Local replace directives: `replace a/b => ./c` maps a module path to a directory.
for (const abs of walkFiles(repo, (n) => n === "go.mod" || n === "go.work")) {
  const text = readFileSync(abs, "utf8");
  const base = dirOf(rel(abs));
  for (const m of text.matchAll(/^\s*(?:replace\s+)?(\S+)(?:\s+v\S+)?\s*=>\s*(\.{1,2}\/\S*)\s*$/gm)) {
    const target = join(base, m[2]!).split(sep).join("/");
    if (!mods.some((x) => x.path === m[1])) mods.push({ path: m[1]!, dir: target === "." ? "" : target });
  }
}
// Longest module path first, so a nested module wins over its parent. Two
// go.mod files can declare one path: a test fixture often copies the root's.
// The shallowest directory wins, and the rest are dropped and counted.
const depth = (d: string) => (d === "" ? 0 : d.split("/").length);
mods.sort((a, b) => b.path.length - a.path.length || compareStrings(a.path, b.path) || depth(a.dir) - depth(b.dir) || compareStrings(a.dir, b.dir));
const duplicateModules = mods.filter((m, i) => i > 0 && mods[i - 1]!.path === m.path);
for (const d of duplicateModules) mods.splice(mods.indexOf(d), 1);

const packages = new Set<string>();
for (const f of files) if (!isTestPath(f.path)) packages.add(dirOf(f.path));

const importCounts = { internal: 0, external: 0, unresolvedInternal: 0 };
const adj = new Map<string, Set<string>>();

function resolveImport(importPath: string): string | undefined | null {
  for (const m of mods) {
    if (importPath === m.path || importPath.startsWith(`${m.path}/`)) {
      const rest = importPath.slice(m.path.length).replace(/^\//, "");
      const d = [m.dir, rest].filter((s) => s !== "").join("/");
      return packages.has(d) ? d : null; // null: inside a module here, but no package
    }
  }
  return undefined; // outside every module in the repo
}

function collectImports(path: string, root: TSNode) {
  if (isTestPath(path)) return;
  const from = dirOf(path);
  for (const decl of root.namedChildren) {
    if (decl?.type !== "import_declaration") continue;
    const stack: TSNode[] = [decl];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.type === "import_spec") {
        const lit = n.childForFieldName("path");
        const p = lit?.text.slice(1, -1);
        if (!p) continue;
        const to = resolveImport(p);
        if (to === undefined) importCounts.external++;
        else if (to === null) importCounts.unresolvedInternal++;
        else {
          importCounts.internal++;
          if (to !== from) {
            let s = adj.get(from);
            if (!s) adj.set(from, (s = new Set()));
            s.add(to);
          }
        }
        continue;
      }
      for (const c of n.namedChildren) if (c) stack.push(c);
    }
  }
}

// ------------------------------------------------------------- walk files
const fragments: ShapedFragment[] = [];
const texts = new Map<string, string>();
for (const f of files) {
  const tree = parser.parse(f.text)!;
  texts.set(f.path, f.text);
  fragments.push(...extract(f.path, tree.rootNode));
  collectImports(f.path, tree.rootNode);
  tree.delete();
}

// ------------------------------------------------------------- duplication
const clusters = subsume(clusterFragments(fragments));
const moduleOf: Record<string, string> = {};
for (const f of files) moduleOf[f.path] = dirOf(f.path);
const ranked = rankClusters(clusters, moduleOf);
const testShare = (c: Cluster) =>
  c.occurrences.filter((o) => isTestPath(o.filePath)).length / c.occurrences.length;
const production = ranked.filter((r) => testShare(r.cluster) <= 0.5);
const tests = ranked.filter((r) => testShare(r.cluster) > 0.5);
const topN = production.slice(0, preset.maxFindings);

const occText = (o: Occurrence) => texts.get(o.filePath)!.split("\n").slice(o.line - 1, o.endLine);

function excerpt(r: Ranked, max = 14): string[] {
  const lines = occText(r.cluster.occurrences[0]!);
  return lines.length > max ? [...lines.slice(0, max), `    … ${lines.length - max} more lines`] : lines;
}

// Question 1: `if err != nil { return …, err }` and close variants.
const ERR_IF = /^\s*if\s+(?:[^{]*;\s*)?err\s*!=\s*nil\s*\{/;
/** Share of the first copy's code lines that sit inside an `if err != nil` block. */
function errShare(r: Ranked): number {
  const lines = occText(r.cluster.occurrences[0]!).filter((l) => l.trim() !== "" && !l.trim().startsWith("//"));
  let inside = 0;
  let depth = 0;
  for (const l of lines) {
    if (depth === 0 && ERR_IF.test(l)) depth = 1, inside++;
    else if (depth > 0) {
      inside++;
      depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
    }
  }
  return lines.length === 0 ? 0 : inside / lines.length;
}
/** True when the fragment IS one err check: it opens with one and is no more than it. */
const isErrCheck = (r: Ranked) => ERR_IF.test(occText(r.cluster.occurrences[0]!)[0] ?? "") && errShare(r) === 1;

// Question 2: composite-literal key drift.
function sequences(o: Occurrence) {
  const ls = (leaves.get(o.filePath) ?? []).filter((l) => l.start >= o.start && l.start < o.end);
  return {
    keys: ls.filter((l) => l.key).map((l) => l.text).join(","),
    others: ls.filter((l) => !l.key).map((l) => l.text).join(","),
  };
}
function keyDrift(r: Ranked): "none" | "keysOnly" | "keysAndOthers" | "noKeys" {
  const seqs = r.cluster.occurrences.map(sequences);
  if (seqs.every((s) => s.keys === "")) return "noKeys";
  const keyVariants = new Set(seqs.map((s) => s.keys)).size;
  const otherVariants = new Set(seqs.map((s) => s.others)).size;
  if (keyVariants === 1) return "none";
  return otherVariants === 1 ? "keysOnly" : "keysAndOthers";
}

// ------------------------------------------------------------ package graph
const nodes = [...packages].sort(compareStrings);
const adjacency = new Map([...adj].map(([k, v]) => [k, [...v].sort(compareStrings)]));
const sccs = stronglyConnected(nodes, adjacency).filter((c) => c.length > 1);
const reverse = new Map<string, string[]>();
for (const [from, tos] of adjacency) for (const to of tos) {
  if (!reverse.has(to)) reverse.set(to, []);
  reverse.get(to)!.push(from);
}
function reach(start: string, graph: Map<string, string[]>): number {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    for (const w of graph.get(stack.pop()!) ?? []) if (!seen.has(w)) seen.add(w), stack.push(w);
  }
  seen.delete(start);
  return seen.size;
}
const perPackage = nodes.map((p) => ({
  pkg: p === "" ? "." : p,
  directDeps: adjacency.get(p)?.length ?? 0,
  transitiveDeps: reach(p, adjacency),
  directDependents: reverse.get(p)?.length ?? 0,
  transitiveDependents: reach(p, reverse),
}));
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))] ?? 0;
};
const edgeCount = [...adjacency.values()].reduce((n, v) => n + v.length, 0);
/** Propagation cost of the subgraph induced on `keep`. */
function inducedCost(keep: (p: string) => boolean) {
  const ns = nodes.filter(keep);
  const set = new Set(ns);
  const sub = new Map(ns.map((n) => [n, (adjacency.get(n) ?? []).filter((t) => set.has(t))]));
  return { packages: ns.length, cost: Math.round(propagationCost(ns, sub) * 1000) / 1000 };
}
// An entry point (no dependents, such as a `main` package) reaches everything
// it wires together by design. Dropping them asks how coupled the library
// packages are among themselves.
const withoutEntryPoints = inducedCost((p) => (reverse.get(p)?.length ?? 0) > 0);
// Every directory at depth 1 or 2 holding at least 5 packages, itself included.
const prefixes = new Set(nodes.flatMap((p) => [1, 2].map((d) => p.split("/").slice(0, d).join("/"))));
const subtrees = [...prefixes]
  .filter((prefix) => prefix !== "")
  .map((prefix) => ({ prefix, ...inducedCost((p) => p === prefix || p.startsWith(`${prefix}/`)) }))
  .filter((s) => s.packages >= 5)
  .sort((a, b) => b.cost - a.cost || compareStrings(a.prefix, b.prefix));
const graph = {
  withoutEntryPoints,
  subtrees,
  modules: mods.map((m) => `${m.path} -> ${m.dir === "" ? "." : m.dir}`),
  duplicateModules: duplicateModules.map((m) => `${m.path} -> ${m.dir}`),
  packages: nodes.length,
  edges: edgeCount,
  imports: importCounts,
  cycles: { components: sccs.length, inCycles: sccs.reduce((n, c) => n + c.length, 0) },
  propagationCost: Math.round(propagationCost(nodes, adjacency) * 1000) / 1000,
  transitiveDeps: {
    median: quantile(perPackage.map((p) => p.transitiveDeps), 0.5),
    p90: quantile(perPackage.map((p) => p.transitiveDeps), 0.9),
    max: quantile(perPackage.map((p) => p.transitiveDeps), 1),
  },
  mostDependedOn: [...perPackage]
    .sort((a, b) => b.transitiveDependents - a.transitiveDependents || b.directDependents - a.directDependents || compareStrings(a.pkg, b.pkg))
    .slice(0, 10),
  widestReach: [...perPackage]
    .sort((a, b) => b.transitiveDeps - a.transitiveDeps || compareStrings(a.pkg, b.pkg))
    .slice(0, 10),
};

// ------------------------------------------------------------------ probes
function l0Of(src: string): string {
  const tree = parser.parse(`package p\nfunc f() {\n${src}\n}\n`)!;
  const saved = { ...preset };
  preset.minNodes = 1;
  preset.minLines = 1;
  const frags = extract("probe.go", tree.rootNode).filter((f) => f.kind === "go.short_var_declaration");
  Object.assign(preset, saved);
  tree.delete();
  return frags.sort((a, b) => b.nodeCount - a.nodeCount)[0]!.l0;
}
const probes = {
  stringContentSeparates: l0Of('x := "a"') !== l0Of('x := "b"'),
  operatorSeparates: l0Of("x := a + 1") !== l0Of("x := a - 1"),
  booleanOperatorSeparates: l0Of("x := a && b") !== l0Of("x := a || b"),
  comparisonSeparates: l0Of("x := a < b") !== l0Of("x := a > b"),
  rawVsInterpretedSeparates: l0Of("x := `a`") !== l0Of('x := "a"'),
  runeSeparates: l0Of("x := 'a'") !== l0Of("x := 'b'"),
};

// ------------------------------------------------------------------ output
const findingRow = (r: Ranked, i: number) => ({
  rank: i + 1,
  id: r.cluster.id,
  level: r.cluster.level,
  kind: r.cluster.kind,
  copies: r.cluster.occurrences.length,
  files: new Set(r.cluster.occurrences.map((o) => o.filePath)).size,
  linesPerCopy: r.linesPerCopy,
  recoverableLines: r.recoverableLines,
  errShare: Math.round(errShare(r) * 100) / 100,
  errCheck: isErrCheck(r),
  keyDrift: keyDrift(r),
});

const kindCounts = new Map<string, number>();
for (const r of topN) kindCounts.set(r.cluster.kind, (kindCounts.get(r.cluster.kind) ?? 0) + 1);
const tally = (rs: Ranked[], f: (r: Ranked) => boolean) => rs.filter(f).length;
const l1Literal = (r: Ranked) =>
  r.cluster.level === "L1" && ["go.composite_literal", "go.literal_value", "go.keyed_element"].includes(r.cluster.kind);

const summary = {
  repo: rel(repo) || ".",
  preset,
  rules: RULES,
  files: counts,
  fragments: fragments.length,
  clusters: clusters.length,
  productionCandidates: production.length,
  testCandidates: tests.length,
  topKinds: Object.fromEntries([...kindCounts].sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]))),
  errIdiom: {
    topIsErrCheck: tally(topN, isErrCheck),
    topMostlyErr: tally(topN, (r) => errShare(r) >= 0.5),
    productionIsErrCheck: tally(production, isErrCheck),
    productionMostlyErr: tally(production, (r) => errShare(r) >= 0.5),
  },
  keyDrift: {
    topKeysOnly: tally(topN, (r) => r.cluster.level === "L1" && keyDrift(r) === "keysOnly"),
    topKeysAndOthers: tally(topN, (r) => r.cluster.level === "L1" && keyDrift(r) === "keysAndOthers"),
    topL1Literal: tally(topN, l1Literal),
    productionKeysOnly: tally(production, (r) => r.cluster.level === "L1" && keyDrift(r) === "keysOnly"),
    productionKeysAndOthers: tally(production, (r) => r.cluster.level === "L1" && keyDrift(r) === "keysAndOthers"),
    productionL1Literal: tally(production, l1Literal),
  },
  graph,
  probes,
  top: topN.map(findingRow),
};
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n");

const md: string[] = [`# Go baseline: top ${topN.length} production findings`, ""];
topN.forEach((r, i) => {
  const row = findingRow(r, i);
  md.push(
    `## ${row.rank}. ${row.level} ${row.kind} — ${row.copies} copies in ${row.files} files, ~${row.linesPerCopy} lines each`,
    "",
    `errShare ${row.errShare} · keyDrift ${row.keyDrift}`,
    "",
    ...r.cluster.occurrences.slice(0, 6).map((o) => `- ${o.filePath}:${o.line}`),
    ...(r.cluster.occurrences.length > 6 ? [`- … ${r.cluster.occurrences.length - 6} more`] : []),
    "",
    "```go",
    ...excerpt(r),
    "```",
    "",
  );
});
writeFileSync(join(out, "findings.md"), md.join("\n"));

console.log(JSON.stringify({ ...summary, top: undefined, graph: { ...graph, mostDependedOn: undefined, widestReach: undefined } }, null, 2));
