// Task 1.1 of docs/plans/2026-10-01-multi-language.md: the Python baseline.
//
// Parses a Python repository with web-tree-sitter and feeds the real
// clustering and ranking code. It applies NO profile rules: no ignored kinds,
// no name holders, no bare-call filter, no idiom list. The point is to see
// what the shared core makes of Python before any rule is written.
//
//   bun prototypes/python-baseline.ts <repo-dir> <out-dir> [--depth 3]
//
// Writes <out-dir>/findings.md (top findings with excerpts, for classifying by
// hand) and <out-dir>/summary.json (every count this script measures).
//
// The token stream follows the TypeScript forms:
//   - A named node becomes its kind, prefixed `py.` (plan §3).
//   - An `identifier` leaf becomes `Id:<text>`. L1 α-renames it.
//   - A literal leaf becomes `<kind>:<text>` at L0 and `<kind>` at L1.
//   - An anonymous node becomes a bare kind token, so `a + 1` and `a - 1`
//     differ. It does not count toward the node count, because the TypeScript
//     tree has no keyword nodes and `minNodes` was calibrated on it. Brackets,
//     commas, colons and semicolons are dropped: the named structure already
//     carries them.
//
// Import edges use a minimal resolver, enough to count cycles. Task 1.2
// replaces it and checks it against grimp.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Language, Parser, type Node as TSNode } from "web-tree-sitter";
import { clusterFragments, type Cluster } from "../src/fingerprint/cluster.js";
import type { ShapedFragment } from "../src/fingerprint/shape.js";
import { normalizeL0, normalizeL1 } from "../src/fingerprint/normalize.js";
import { sketchOf } from "../src/fingerprint/sketch.js";
import { hasGeneratedBanner, isGeneratedPath } from "../src/extract/exclude.js";
import { stronglyConnected } from "../src/graph/metrics.js";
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
const preset = PRESETS[Number(flag("--depth", "3"))]!;
// `--rules` applies the TypeScript profile's direct analogues and nothing
// else: imports and parameter lists never become fragments, and neither does
// anything under `if TYPE_CHECKING:`. Off by default, so the baseline is
// what the plan asks for.
const RULES = args.includes("--rules");
const RULE_IGNORED = new Set([
  "import_statement",
  "import_from_statement",
  "future_import_statement",
  "parameters",
  "lambda_parameters",
]);
mkdirSync(out, { recursive: true });

// ------------------------------------------------------------------- parser
const here = dirname(new URL(import.meta.url).pathname);
const grammar = join(here, "..", "node_modules", "tree-sitter-python", "tree-sitter-python.wasm");
await Parser.init();
await initHash();
const parser = new Parser();
parser.setLanguage(await Language.load(grammar));

const LITERAL_LEAVES = new Set([
  "integer",
  "float",
  "string_content",
  "escape_sequence",
  "true",
  "false",
  "none",
]);
const DROPPED_PUNCTUATION = new Set(["(", ")", "[", "]", "{", "}", ",", ":", ";"]);

// ------------------------------------------------------------------- files
const SKIP_DIRS = new Set([".git", ".venv", "venv", "node_modules", "__pycache__", ".tox", ".mypy_cache"]);

function pythonFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort(compareStrings)) {
      if (SKIP_DIRS.has(name)) continue;
      const abs = join(d, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (name.endsWith(".py") || name.endsWith(".pyi")) found.push(abs);
    }
  };
  walk(dir);
  return found;
}

/** The leading `#` comment block, rewritten as `//` so the TypeScript sniff can read it. */
function pythonBannerAsSlashes(text: string): string {
  const lines: string[] = [];
  for (const raw of text.slice(0, 4096).split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (!line.startsWith("#")) break;
    lines.push(`//${line.slice(1)}`);
  }
  return lines.join("\n") + "\nx";
}

const TEST_PATH = /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*\.py$|_tests?\.py$|(^|\/)conftest\.py$/;
const isTestPath = (p: string) => TEST_PATH.test(p);

const all = pythonFiles(repo).map((abs) => ({ abs, path: relative(repo, abs).split(sep).join("/") }));
const counts = { onDisk: all.length, generatedDir: 0, pyBanner: 0, slashBanner: 0, analyzed: 0, testFiles: 0 };
const files: { path: string; text: string }[] = [];
for (const f of all) {
  if (isGeneratedPath(f.path)) {
    counts.generatedDir++;
    continue;
  }
  const text = readFileSync(f.abs, "utf8");
  if (hasGeneratedBanner(text)) counts.slashBanner++; // what the shipping sniff sees
  if (hasGeneratedBanner(pythonBannerAsSlashes(text))) {
    counts.pyBanner++;
    continue;
  }
  files.push({ path: f.path, text });
  if (isTestPath(f.path)) counts.testFiles++;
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

function extract(path: string, root: TSNode): ShapedFragment[] {
  const outFrags: ShapedFragment[] = [];
  let counter = 0;
  const visit = (node: TSNode, parentId: number, ignored = false): Result => {
    if (!node.isNamed) {
      const kind = `py.${node.type}`;
      return { nodeCount: 0, l0: [kind], l1: [kind], identifiers: 0, literals: 0 };
    }
    const id = counter++;
    const kind = `py.${node.type}`;
    const l0: string[] = [kind];
    const l1: string[] = [kind];
    let nodeCount = 1;
    let identifiers = 0;
    let literals = 0;
    const children = node.children.filter((c): c is TSNode => c !== null);
    const guarded = RULES && node.type === "if_statement" && isTypeCheckingGuard(node);
    const consequence = guarded ? node.childForFieldName("consequence")?.id : undefined;
    for (const child of children) {
      if (!child.isNamed && DROPPED_PUNCTUATION.has(child.type)) continue;
      if (child.type === "comment") continue;
      const r = visit(child, id, ignored || child.id === consequence);
      nodeCount += r.nodeCount;
      identifiers += r.identifiers;
      literals += r.literals;
      if (child.isNamed) push(l0, r.l0), push(l1, r.l1);
      else l0.push(r.l0[0]!), l1.push(r.l1[0]!);
    }
    if (children.length === 0) {
      if (node.type === "identifier") {
        l0[0] = `Id:${node.text}`;
        l1[0] = `Id:${node.text}`;
        identifiers = 1;
      } else if (LITERAL_LEAVES.has(node.type)) {
        l0[0] = `${kind}:${node.text}`;
        l1[0] = kind;
        literals = 1;
      }
    }
    const line = node.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;
    const skip = RULES && (ignored || guarded || RULE_IGNORED.has(node.type));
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
  return outFrags;
}

// ------------------------------------------------------- import resolution
// Roots: the repo, plus `src/` beside every pyproject.toml or setup.py.
const roots = new Set<string>([""]);
const dirsWithCode = new Set<string>([""]);
for (const f of all) {
  for (let d = dirname(f.path); d !== "."; d = dirname(d)) dirsWithCode.add(d);
}
for (const d of [...dirsWithCode].sort(compareStrings)) {
  for (const marker of ["pyproject.toml", "setup.py", "setup.cfg"]) {
    try {
      statSync(join(repo, d, marker));
      roots.add(d);
      try {
        if (statSync(join(repo, d, "src")).isDirectory()) roots.add(d === "" ? "src" : `${d}/src`);
      } catch {}
    } catch {}
  }
}
const sortedRoots = [...roots].sort(compareStrings);
const moduleToFile = new Map<string, string>();
const fileToModule = new Map<string, string>();
for (const root of sortedRoots) {
  for (const { path } of files) {
    const prefix = root === "" ? "" : `${root}/`;
    if (!path.startsWith(prefix) || path.endsWith(".pyi")) continue;
    let rel = path.slice(prefix.length).replace(/\.py$/, "");
    if (rel.endsWith("/__init__") || rel === "__init__") rel = rel.slice(0, -"__init__".length).replace(/\/$/, "");
    if (rel === "" || rel.includes("-") || rel.includes(".")) continue;
    const mod = rel.split("/").join(".");
    if (!moduleToFile.has(mod)) moduleToFile.set(mod, path);
    if (!fileToModule.has(path)) fileToModule.set(path, mod);
  }
}

type EdgeKind = "runtime" | "typeOnly" | "deferred";
const edges = new Map<string, Map<string, Record<EdgeKind, number>>>();
const importCounts = { runtime: 0, typeOnly: 0, deferred: 0, unresolvedRelative: 0 };

function isTypeCheckingGuard(ifNode: TSNode): boolean {
  const cond = ifNode.childForFieldName("condition");
  return cond !== null && /(^|\.)TYPE_CHECKING$/.test(cond.text);
}

function contextOf(node: TSNode): EdgeKind {
  let typeOnly = false;
  for (let p = node.parent, child: TSNode = node; p !== null; child = p, p = p.parent) {
    if (p.type === "function_definition" || p.type === "lambda") return "deferred";
    if (p.type === "if_statement" && isTypeCheckingGuard(p)) {
      // Only the consequence block. An `else:` under TYPE_CHECKING runs.
      if (p.childForFieldName("consequence")?.id === child.id) typeOnly = true;
    }
  }
  return typeOnly ? "typeOnly" : "runtime";
}

function addEdge(from: string, to: string | undefined, kind: EdgeKind) {
  if (to === undefined || to === from) return;
  let m = edges.get(from);
  if (!m) edges.set(from, (m = new Map()));
  let e = m.get(to);
  if (!e) m.set(to, (e = { runtime: 0, typeOnly: 0, deferred: 0 }));
  e[kind]++;
  importCounts[kind]++;
}

/** The deepest prefix of `dotted` that names a module in the repo. */
function deepest(dotted: string): string | undefined {
  const parts = dotted.split(".");
  for (let i = parts.length; i > 0; i--) {
    const f = moduleToFile.get(parts.slice(0, i).join("."));
    if (f) return f;
  }
  return undefined;
}

function collectImports(path: string, root: TSNode) {
  const self = fileToModule.get(path);
  const isPackage = path.endsWith("__init__.py");
  const stack: TSNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === "import_statement") {
      const kind = contextOf(n);
      for (const name of n.namedChildren) {
        if (!name) continue;
        const dotted = name.type === "aliased_import" ? name.childForFieldName("name")?.text : name.text;
        if (dotted) addEdge(path, deepest(dotted), kind);
      }
      continue;
    }
    if (n.type === "import_from_statement") {
      const kind = contextOf(n);
      const modNode = n.childForFieldName("module_name");
      if (!modNode) continue;
      let base: string | undefined;
      if (modNode.type === "relative_import") {
        const prefix = modNode.namedChildren.find((c) => c?.type === "import_prefix");
        const level = prefix?.text.length ?? 0;
        const rest = modNode.namedChildren.find((c) => c?.type === "dotted_name")?.text;
        if (self === undefined) {
          importCounts.unresolvedRelative++;
          continue;
        }
        const pkg = self.split(".");
        if (!isPackage) pkg.pop();
        const up = pkg.slice(0, pkg.length - (level - 1));
        if (level - 1 > pkg.length) {
          importCounts.unresolvedRelative++;
          continue;
        }
        base = [...up, ...(rest ? [rest] : [])].join(".");
      } else {
        base = modNode.text;
      }
      const names = n.childrenForFieldName("name").filter((c): c is TSNode => c !== null);
      let any = false;
      for (const nm of names) {
        const leaf = nm.type === "aliased_import" ? nm.childForFieldName("name")?.text : nm.text;
        const sub = leaf ? moduleToFile.get(base === "" ? leaf : `${base}.${leaf}`) : undefined;
        if (sub) {
          addEdge(path, sub, kind);
          any = true;
        }
      }
      if (!any && base !== "") addEdge(path, deepest(base), kind);
      continue;
    }
    for (const c of n.namedChildren) if (c) stack.push(c);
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
for (const f of files) moduleOf[f.path] = dirname(f.path);
const ranked = rankClusters(clusters, moduleOf);
const testShare = (c: Cluster) =>
  c.occurrences.filter((o) => isTestPath(o.filePath)).length / c.occurrences.length;
const production = ranked.filter((r) => testShare(r.cluster) <= 0.5);
const tests = ranked.filter((r) => testShare(r.cluster) > 0.5);
const topN = production.slice(0, preset.maxFindings);

function excerpt(r: Ranked, max = 12): string[] {
  const o = r.cluster.occurrences[0]!;
  const lines = texts.get(o.filePath)!.split("\n").slice(o.line - 1, o.endLine);
  return lines.length > max ? [...lines.slice(0, max), `    … ${lines.length - max} more lines`] : lines;
}

/** Share of an excerpt's code lines that are `self.x = x`. */
function selfAssignShare(r: Ranked): number {
  const o = r.cluster.occurrences[0]!;
  const lines = texts
    .get(o.filePath)!
    .split("\n")
    .slice(o.line - 1, o.endLine)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  const hits = lines.filter((l) => /^self\.\w+(\s*:\s*[^=]+)?\s*=\s*\w+$/.test(l)).length;
  return lines.length === 0 ? 0 : hits / lines.length;
}

// ------------------------------------------------------------------ cycles
function cyclesAt(group: (file: string) => string, keep: (e: Record<EdgeKind, number>) => boolean) {
  const adj = new Map<string, Set<string>>();
  const nodes = new Set<string>();
  for (const f of files) nodes.add(group(f.path));
  for (const [from, m] of edges) {
    for (const [to, e] of m) {
      if (!keep(e)) continue;
      const a = group(from);
      const b = group(to);
      if (a === b) continue;
      let s = adj.get(a);
      if (!s) adj.set(a, (s = new Set()));
      s.add(b);
    }
  }
  const sccs = stronglyConnected(
    [...nodes],
    new Map([...adj].map(([k, v]) => [k, [...v]])),
  ).filter((c) => c.length > 1);
  return {
    components: sccs.length,
    inCycles: sccs.reduce((n, c) => n + c.length, 0),
    largest: sccs.reduce((n, c) => Math.max(n, c.length), 0),
    of: nodes.size,
  };
}
const byFile = (p: string) => p;
const byDir = (p: string) => dirname(p);
const all3 = (e: Record<EdgeKind, number>) => e.runtime + e.typeOnly + e.deferred > 0;
const noTypes = (e: Record<EdgeKind, number>) => e.runtime + e.deferred > 0;
const runtimeOnly = (e: Record<EdgeKind, number>) => e.runtime > 0;
const cycles = {
  file: { all: cyclesAt(byFile, all3), withoutTypeChecking: cyclesAt(byFile, noTypes), loadTimeOnly: cyclesAt(byFile, runtimeOnly) },
  dir: { all: cyclesAt(byDir, all3), withoutTypeChecking: cyclesAt(byDir, noTypes), loadTimeOnly: cyclesAt(byDir, runtimeOnly) },
};

// ------------------------------------------------------------------ probes
// Each probe states a hazard from AGENTS.md §4 and reports whether the
// baseline stream separates the two inputs at L0.
function l0Of(src: string): string {
  const tree = parser.parse(src)!;
  const saved = { ...preset };
  preset.minNodes = 1;
  preset.minLines = 1;
  const frags = extract("probe.py", tree.rootNode);
  Object.assign(preset, saved);
  tree.delete();
  return frags.sort((a, b) => b.nodeCount - a.nodeCount)[0]!.l0;
}
const probes = {
  fStringContentSeparates: l0Of('x = f"a{y}"\n') !== l0Of('x = f"b{y}"\n'),
  operatorSeparates: l0Of("x = a + 1\n") !== l0Of("x = a - 1\n"),
  booleanOperatorSeparates: l0Of("x = a and b\n") !== l0Of("x = a or b\n"),
  comparisonSeparates: l0Of("x = a < b\n") !== l0Of("x = a > b\n"),
  stringPrefixSeparates: l0Of('x = f"a"\n') !== l0Of('x = "a"\n'),
};

// ------------------------------------------------------------------ output
const lines = (r: Ranked) => r.cluster.occurrences.map((o) => o.endLine - o.line + 1);
const findingRow = (r: Ranked, i: number) => ({
  rank: i + 1,
  id: r.cluster.id,
  level: r.cluster.level,
  kind: r.cluster.kind,
  copies: r.cluster.occurrences.length,
  files: new Set(r.cluster.occurrences.map((o) => o.filePath)).size,
  linesPerCopy: r.linesPerCopy,
  recoverableLines: r.recoverableLines,
  selfAssignShare: Math.round(selfAssignShare(r) * 100) / 100,
  minLines: Math.min(...lines(r)),
});

const kindCounts = new Map<string, number>();
for (const r of topN) kindCounts.set(r.cluster.kind, (kindCounts.get(r.cluster.kind) ?? 0) + 1);

const summary = {
  repo: relative(process.cwd(), repo) || ".",
  preset,
  rules: RULES,
  files: counts,
  roots: sortedRoots,
  fragments: fragments.length,
  clusters: clusters.length,
  productionCandidates: production.length,
  testCandidates: tests.length,
  topKinds: Object.fromEntries([...kindCounts].sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]))),
  selfAssignInTop: topN.filter((r) => selfAssignShare(r) >= 0.5).length,
  imports: importCounts,
  cycles,
  probes,
  top: topN.map(findingRow),
};
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n");

const md: string[] = [`# Python baseline: top ${topN.length} production findings`, ""];
topN.forEach((r, i) => {
  const row = findingRow(r, i);
  md.push(
    `## ${row.rank}. ${row.level} ${row.kind} — ${row.copies} copies in ${row.files} files, ~${row.linesPerCopy} lines each`,
    "",
    "Class: _actionable / idiom / noise_",
    "",
    ...r.cluster.occurrences.slice(0, 6).map((o) => `- ${o.filePath}:${o.line}`),
    ...(r.cluster.occurrences.length > 6 ? [`- … ${r.cluster.occurrences.length - 6} more`] : []),
    "",
    "```python",
    ...excerpt(r),
    "```",
    "",
  );
});
writeFileSync(join(out, "findings.md"), md.join("\n"));

console.log(JSON.stringify({ ...summary, top: undefined }, null, 2));
