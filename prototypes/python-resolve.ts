// Task 1.2 of docs/plans/2026-10-01-multi-language.md: the Python resolver.
//
// D7 says Python imports resolve by hand-written path logic, with no Python
// runtime. This file is that resolver as a prototype. `python-baseline.ts`
// imports it. Run directly, it compares its edges against grimp's:
//
//   PYTHONPATH=<root> python prototypes/python-resolve-grimp.py <pkg> grimp.json
//   bun prototypes/python-resolve.ts <repo-dir> grimp.json <out-dir> [--no-type-checking]
//
// With --no-type-checking, pass a grimp dump made with the same flag. Our
// type-only sites are then dropped before comparing.
//
// The comparison keys each edge on (importer, imported, line). It writes
// <out-dir>/disagreements.json and prints counts.
//
// Rules, each matching what CPython does at import time:
//   - An import root is the directory holding `pyproject.toml`, `setup.py` or
//     `setup.cfg`. If it has a `src/` directory, or declares a package
//     directory to its build backend, that is a root too, and wins for the
//     files under it.
//     A repository with no marker uses its top directory.
//   - A module is a `.py` file under a root. `__init__.py` names its package.
//     A directory without `__init__.py` is still a package (PEP 420).
//   - `import a.b.c` imports `a.b.c`. Python also runs `a` and `a.b`, but the
//     edge goes to the module the code names, as grimp records it.
//   - `from a.b import c` imports `a.b.c` when that is a module, and `a.b`
//     otherwise. Each name is decided on its own.
//   - A relative import counts dots up from the importing module's package.
//   - An import that resolves to nothing in the repository is third-party or
//     standard library, and is not an edge.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Node as TSNode } from "web-tree-sitter";
import { compareStrings } from "../src/order.js";

// The one Bun API used here. Declared rather than pulling in bun-types.
declare const Bun: { TOML: { parse(text: string): unknown } };

export type EdgeKind = "runtime" | "typeOnly" | "deferred";

export interface ImportSite {
  /** 1-based line of the import statement. */
  line: number;
  /** Repo-relative path of the imported module's file. */
  target: string;
  kind: EdgeKind;
}

export interface ModuleIndex {
  roots: string[];
  moduleToFile: Map<string, string>;
  fileToModule: Map<string, string>;
}

const MARKERS = ["pyproject.toml", "setup.py", "setup.cfg"];
// Not a Python identifier on purpose. `0001_initial.py` cannot be named by an
// `import` statement, but frameworks load such files through importlib, and
// their own imports are real edges. grimp counts them, and 62 of django's
// import sites come from them.
const MODULE_SEGMENT = /^[A-Za-z0-9_]+$/;

/**
 * Import roots under `repo`, from the directories that hold Python files and
 * their ancestors. `paths` are repo-relative and POSIX.
 */
export function discoverRoots(repo: string, paths: readonly string[]): string[] {
  const dirs = new Set<string>([""]);
  for (const p of paths) {
    for (let d = dirname(p); d !== "."; d = dirname(d)) dirs.add(d);
  }
  const roots = new Set<string>();
  for (const d of [...dirs].sort(compareStrings)) {
    if (!MARKERS.some((m) => existsSync(join(repo, d, m)))) continue;
    for (const declared of declaredPackageDirs(join(repo, d))) {
      const root = [d, declared].filter((x) => x !== "" && x !== ".").join("/");
      if (dirs.has(root) || root === d) roots.add(root);
    }
    // Both, when `src/` exists. `indexModules` prefers the deeper root, so
    // `src/pkg/x.py` is `pkg.x`. A `tests/` directory beside `src/` is run
    // from the project directory, so it resolves from there as `tests.x`.
    const src = d === "" ? "src" : `${d}/src`;
    roots.add(d);
    if (dirs.has(src)) roots.add(src);
  }
  if (roots.size === 0) roots.add("");
  return [...roots].sort(compareStrings);
}

/**
 * Package directories a project declares to its build backend, relative to
 * the project. sqlalchemy keeps its code in `lib/` and says so only here:
 * without this, none of its 6369 import sites resolved.
 *
 * Reads setuptools (`packages.find.where`, `package-dir`, and `package_dir`
 * in setup.cfg), Poetry (`packages[].from`) and Hatch (`packages` under the
 * wheel target). `setup.py` is code, so a layout declared only there is
 * missed. Bun parses the TOML here. The rewrite needs a TOML parser.
 */
export function declaredPackageDirs(project: string): string[] {
  const found: string[] = [];
  const pyproject = join(project, "pyproject.toml");
  if (existsSync(pyproject)) {
    let toml: any;
    try {
      toml = Bun.TOML.parse(readFileSync(pyproject, "utf8"));
    } catch {
      toml = {};
    }
    const st = toml?.tool?.setuptools;
    for (const w of st?.packages?.find?.where ?? []) if (typeof w === "string") found.push(w);
    const pd = st?.["package-dir"]?.[""];
    if (typeof pd === "string") found.push(pd);
    for (const p of toml?.tool?.poetry?.packages ?? []) if (typeof p?.from === "string") found.push(p.from);
    for (const p of toml?.tool?.hatch?.build?.targets?.wheel?.packages ?? []) {
      if (typeof p === "string" && p.includes("/")) found.push(dirname(p));
    }
  }
  const cfg = join(project, "setup.cfg");
  if (existsSync(cfg)) {
    // `package_dir =\n    =lib` or `package_dir = =lib`. Only the root mapping.
    const m = /^package_dir\s*=\s*(?:\n\s+)?=\s*(\S+)/m.exec(readFileSync(cfg, "utf8"));
    if (m) found.push(m[1]!);
  }
  return [...new Set(found.map((f) => f.replace(/\/+$/, "")))].sort(compareStrings);
}

/**
 * Map dotted module names to files. A deeper root wins over a shallower one
 * for the same file, so `src/poetry/x.py` is `poetry.x` and never
 * `src.poetry.x`. Two files claiming one module name keep the first in
 * path order, which is deterministic and rare.
 */
export function indexModules(roots: readonly string[], paths: readonly string[]): ModuleIndex {
  const moduleToFile = new Map<string, string>();
  const fileToModule = new Map<string, string>();
  const byDepth = [...roots].sort((a, b) => b.length - a.length || compareStrings(a, b));
  for (const path of [...paths].sort(compareStrings)) {
    if (!path.endsWith(".py")) continue;
    for (const root of byDepth) {
      const prefix = root === "" ? "" : `${root}/`;
      if (!path.startsWith(prefix)) continue;
      const parts = path.slice(prefix.length, -".py".length).split("/");
      if (parts[parts.length - 1] === "__init__") parts.pop();
      if (parts.length === 0 || !parts.every((p) => MODULE_SEGMENT.test(p))) break;
      const mod = parts.join(".");
      if (!moduleToFile.has(mod)) moduleToFile.set(mod, path);
      fileToModule.set(path, mod);
      break;
    }
  }
  return { roots: [...roots], moduleToFile, fileToModule };
}

export function isTypeCheckingGuard(ifNode: TSNode): boolean {
  const cond = ifNode.childForFieldName("condition");
  return cond !== null && /(^|\.)TYPE_CHECKING$/.test(cond.text);
}

/** Whether an import runs at module load, never runs, or runs later. */
export function contextOf(node: TSNode): EdgeKind {
  let typeOnly = false;
  for (let p = node.parent, child: TSNode = node; p !== null; child = p, p = p.parent) {
    if (p.type === "function_definition" || p.type === "lambda") return "deferred";
    // Only the consequence block. An `else:` under TYPE_CHECKING runs.
    if (p.type === "if_statement" && isTypeCheckingGuard(p)) {
      if (p.childForFieldName("consequence")?.id === child.id) typeOnly = true;
    }
  }
  return typeOnly ? "typeOnly" : "runtime";
}

export interface FileImports {
  sites: ImportSite[];
  /** Relative imports that climb above the top package. */
  unresolvedRelative: number;
}

/** Every import in one file that resolves to a module of the repository. */
export function importsOf(path: string, root: TSNode, index: ModuleIndex): FileImports {
  const { moduleToFile, fileToModule } = index;
  const self = fileToModule.get(path);
  const isPackage = path.endsWith("__init__.py");
  const sites: ImportSite[] = [];
  let unresolvedRelative = 0;

  const deepest = (dotted: string): string | undefined => {
    const parts = dotted.split(".");
    for (let i = parts.length; i > 0; i--) {
      const f = moduleToFile.get(parts.slice(0, i).join("."));
      if (f) return f;
    }
    return undefined;
  };
  const add = (line: number, target: string | undefined, kind: EdgeKind) => {
    if (target !== undefined && target !== path) sites.push({ line, target, kind });
  };

  const stack: TSNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    const line = n.startPosition.row + 1;
    if (n.type === "import_statement") {
      const kind = contextOf(n);
      for (const name of n.childrenForFieldName("name")) {
        if (!name) continue;
        const dotted = name.type === "aliased_import" ? name.childForFieldName("name")?.text : name.text;
        if (dotted) add(line, deepest(dotted), kind);
      }
      continue;
    }
    if (n.type === "import_from_statement") {
      const kind = contextOf(n);
      const modNode = n.childForFieldName("module_name");
      if (!modNode) continue;
      let base: string;
      if (modNode.type === "relative_import") {
        const level = modNode.namedChildren.find((c) => c?.type === "import_prefix")?.text.length ?? 0;
        const rest = modNode.namedChildren.find((c) => c?.type === "dotted_name")?.text;
        if (self === undefined) {
          unresolvedRelative++;
          continue;
        }
        const pkg = self.split(".");
        if (!isPackage) pkg.pop();
        if (level - 1 > pkg.length) {
          unresolvedRelative++;
          continue;
        }
        base = [...pkg.slice(0, pkg.length - (level - 1)), ...(rest ? [rest] : [])].join(".");
      } else {
        base = modNode.text;
      }
      const names = n.childrenForFieldName("name").filter((c): c is TSNode => c !== null);
      if (names.length === 0) {
        add(line, base === "" ? undefined : deepest(base), kind); // `from a import *`
        continue;
      }
      for (const nm of names) {
        const leaf = nm.type === "aliased_import" ? nm.childForFieldName("name")?.text : nm.text;
        const sub = leaf ? moduleToFile.get(base === "" ? leaf : `${base}.${leaf}`) : undefined;
        add(line, sub ?? (base === "" ? undefined : deepest(base)), kind);
      }
      continue;
    }
    for (const c of n.namedChildren) if (c) stack.push(c);
  }
  return { sites, unresolvedRelative };
}

// ------------------------------------------------------------------ compare
if (import.meta.main) {
  const { Language, Parser } = await import("web-tree-sitter");
  const { readdirSync, statSync } = await import("node:fs");
  const { relative, sep } = await import("node:path");
  const [repoArg, grimpArg, outArg] = process.argv.slice(2);
  const dropTypeOnly = process.argv.includes("--no-type-checking");
  const repo = resolve(repoArg!);
  const out = resolve(outArg!);
  mkdirSync(out, { recursive: true });

  const here = dirname(new URL(import.meta.url).pathname);
  await Parser.init();
  const parser = new Parser();
  parser.setLanguage(
    await Language.load(join(here, "..", "node_modules", "tree-sitter-python", "tree-sitter-python.wasm")),
  );

  const SKIP = new Set([".git", ".venv", "venv", "node_modules", "__pycache__", ".tox"]);
  const paths: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort(compareStrings)) {
      if (SKIP.has(name)) continue;
      const abs = join(d, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith(".py")) paths.push(relative(repo, abs).split(sep).join("/"));
    }
  };
  walk(repo);
  const index = indexModules(discoverRoots(repo, paths), paths);

  const grimp = JSON.parse(readFileSync(grimpArg!, "utf8")) as {
    modules: string[];
    edges: { importer: string; imported: string; line: number; text: string }[];
  };
  const inPackage = new Set(grimp.modules);

  const key = (a: string, b: string, line: number) => `${a}\u0000${b}\u0000${line}`;
  const ours = new Map<string, { importer: string; imported: string; line: number; kind: EdgeKind }>();
  const missingModules = grimp.modules.filter((m) => !index.moduleToFile.has(m));
  let unresolvedRelative = 0;
  for (const path of paths) {
    const importer = index.fileToModule.get(path);
    if (importer === undefined || !inPackage.has(importer)) continue;
    const tree = parser.parse(readFileSync(join(repo, path), "utf8"))!;
    const r = importsOf(path, tree.rootNode, index);
    unresolvedRelative += r.unresolvedRelative;
    for (const s of r.sites) {
      if (dropTypeOnly && s.kind === "typeOnly") continue;
      const imported = index.fileToModule.get(s.target)!;
      if (!inPackage.has(imported)) continue;
      ours.set(key(importer, imported, s.line), { importer, imported, line: s.line, kind: s.kind });
    }
    tree.delete();
  }
  const theirs = new Map(grimp.edges.map((e) => [key(e.importer, e.imported, e.line), e]));

  const onlyOurs = [...ours].filter(([k]) => !theirs.has(k)).map(([, v]) => v);
  const onlyTheirs = [...theirs].filter(([k]) => !ours.has(k)).map(([, v]) => v);
  const agree = ours.size - onlyOurs.length;
  // An edge pair can agree while its lines differ, e.g. on a multi-line import.
  const pair = (e: { importer: string; imported: string }) => `${e.importer}\u0000${e.imported}`;
  const ourPairs = new Set([...ours.values()].map(pair));
  const theirPairs = new Set(grimp.edges.map(pair));
  const summary = {
    roots: index.roots,
    grimpModules: grimp.modules.length,
    modulesGrimpHasAndWeDoNot: missingModules.length,
    sites: { grimp: theirs.size, thicket: ours.size, agree, onlyThicket: onlyOurs.length, onlyGrimp: onlyTheirs.length },
    pairs: {
      grimp: theirPairs.size,
      thicket: ourPairs.size,
      onlyThicket: [...ourPairs].filter((p) => !theirPairs.has(p)).length,
      onlyGrimp: [...theirPairs].filter((p) => !ourPairs.has(p)).length,
    },
    unresolvedRelative,
  };
  const textOf = (importer: string, line: number) => {
    const file = index.moduleToFile.get(importer);
    return file ? readFileSync(join(repo, file), "utf8").split("\n")[line - 1]?.trim() : undefined;
  };
  writeFileSync(
    join(out, "disagreements.json"),
    JSON.stringify(
      {
        summary,
        missingModules,
        onlyThicket: onlyOurs.map((e) => ({ ...e, text: textOf(e.importer, e.line) })),
        onlyGrimp: onlyTheirs,
      },
      null,
      1,
    ) + "\n",
  );
  console.log(JSON.stringify(summary, null, 2));
}
