import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Node as TSNode } from "web-tree-sitter";
import { compareStrings } from "../../order.js";
import { isTypeCheckingGuard } from "./syntax.js";

/**
 * Python import resolution by path logic alone, with no Python runtime (D7).
 *
 * Checked against grimp on four public repositories, site by site, with and
 * without `TYPE_CHECKING` imports. It agreed on every one of 10,661 import
 * sites once three rules were added: each name of a `from` import is decided
 * on its own, a module name may start with a digit, and a package directory
 * declared to the build backend is a root (multi-language plan, Task 1.2).
 *
 * The rules, each matching what CPython does at import time:
 *
 *  - An import root is a directory holding `pyproject.toml`, `setup.py` or
 *    `setup.cfg`, or the analyzed root when none does. Its `src/`, and any
 *    package directory it declares, is a root too, and wins for files under
 *    it.
 *  - A module is a `.py` file under a root. `__init__.py` names its package.
 *    A directory without one is still a package (PEP 420).
 *  - `import a.b.c` imports `a.b.c`, the module the code names.
 *  - `from a.b import c` imports `a.b.c` when that is a module, and `a.b`
 *    otherwise.
 *  - A relative import climbs from the importing module's package.
 *  - An import that resolves to nothing here is a third-party or standard
 *    library module, and is not an edge.
 */

export type EdgeKind = "runtime" | "typeOnly" | "deferred";

export interface ImportSite {
  /** Repo-relative path of the imported module's file. */
  target: string;
  kind: EdgeKind;
  /**
   * The name this import binds in the importing file. `m` in `import a.b as m`
   * and `a` in `import a.b`. Absent for `from a import *`, which binds names
   * thicket cannot list without reading the target.
   */
  local?: string;
  /**
   * The name taken from the target: `X` in `from a import X`. `*` when the
   * binding is the module itself, as in `import a.b` or a submodule named in
   * `from a import b`.
   */
  exported?: string;
  /** Offset of the imported name in the importing file. Orders the bindings. */
  at?: number;
}

export interface ModuleIndex {
  roots: readonly string[];
  moduleToFile: ReadonlyMap<string, string>;
  fileToModule: ReadonlyMap<string, string>;
}

const MARKERS = ["pyproject.toml", "setup.py", "setup.cfg"];

/**
 * Any of these, not only a Python identifier. `0001_initial.py` cannot be
 * named by an `import` statement, but Django loads such files through
 * importlib, and their own imports are real edges: 62 of one sample's.
 */
const MODULE_SEGMENT = /^[A-Za-z0-9_]+$/;

/**
 * Import roots under `root`. `paths` are the analyzed files, repo-relative and
 * POSIX. `read` returns a file's text, or undefined when it does not exist.
 */
export function discoverRoots(
  paths: readonly string[],
  read: (relPath: string) => string | undefined,
): string[] {
  const dirs = new Set<string>([""]);
  for (const p of paths) {
    for (let d = dirname(p); d !== "."; d = dirname(d)) dirs.add(d);
  }
  const join2 = (a: string, b: string) => [a, b].filter((x) => x !== "" && x !== ".").join("/");
  const roots = new Set<string>();
  for (const d of [...dirs].sort(compareStrings)) {
    if (!MARKERS.some((m) => read(join2(d, m)) !== undefined)) continue;
    roots.add(d);
    // `tests/` beside `src/` runs from the project directory, so the project
    // stays a root. `indexModules` prefers the deeper root for files under it.
    const src = join2(d, "src");
    if (dirs.has(src)) roots.add(src);
    for (const declared of declaredPackageDirs(d, read)) {
      const r = join2(d, declared);
      if (dirs.has(r)) roots.add(r);
    }
  }
  if (roots.size === 0) roots.add("");
  return [...roots].sort(compareStrings);
}

/**
 * Package directories a project declares to its build backend, relative to
 * the project. One sample keeps its code in `lib/` and says so only here.
 * Without this, none of its 6369 import sites resolved.
 *
 * Reads setuptools (`packages.find.where`, `package-dir`, and `package_dir`
 * in `setup.cfg`), Poetry (`packages[].from`) and Hatch (wheel `packages`).
 * `setup.py` is code, so a layout declared only there is missed.
 */
export function declaredPackageDirs(
  project: string,
  read: (relPath: string) => string | undefined,
): string[] {
  const found: string[] = [];
  const at = (name: string) => (project === "" ? name : `${project}/${name}`);
  const pyproject = read(at("pyproject.toml"));
  if (pyproject !== undefined) {
    let toml: Record<string, unknown> = {};
    try {
      toml = parseToml(pyproject) as Record<string, unknown>;
    } catch {
      // A broken pyproject declares nothing. The project still analyzes.
    }
    const tool = obj(toml.tool);
    const st = obj(tool.setuptools);
    for (const w of arr(obj(obj(st.packages).find).where)) if (typeof w === "string") found.push(w);
    const pd = obj(st["package-dir"])[""];
    if (typeof pd === "string") found.push(pd);
    for (const p of arr(obj(tool.poetry).packages)) {
      const from = obj(p).from;
      if (typeof from === "string") found.push(from);
    }
    for (const p of arr(obj(obj(obj(obj(tool.hatch).build).targets).wheel).packages)) {
      if (typeof p === "string" && p.includes("/")) found.push(dirname(p));
    }
  }
  const cfg = read(at("setup.cfg"));
  if (cfg !== undefined) {
    // `package_dir = =lib`, or the same with the value on the next line.
    const m = /^package_dir\s*=\s*(?:\n\s+)?=\s*(\S+)/m.exec(cfg);
    if (m) found.push(m[1]!);
  }
  return [...new Set(found.map((f) => f.replace(/\/+$/, "")))]
    .filter((f) => f !== "" && f !== ".")
    .sort(compareStrings);
}

function obj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Map dotted module names to files. The deepest root wins for a file, so
 * `src/pkg/x.py` is `pkg.x` and never `src.pkg.x`. When two files claim one
 * module name, the first in path order keeps it.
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
  return { roots, moduleToFile, fileToModule };
}

/** Whether an import runs at module load, never runs, or runs when called. */
function contextOf(node: TSNode): EdgeKind {
  let typeOnly = false;
  for (let p = node.parent, child: TSNode = node; p !== null; child = p, p = p.parent) {
    if (p.type === "function_definition" || p.type === "lambda") return "deferred";
    // Only the guarded block. An `else:` under the guard runs.
    if (isTypeCheckingGuard(p) && p.childForFieldName("consequence")?.id === child.id) {
      typeOnly = true;
    }
  }
  return typeOnly ? "typeOnly" : "runtime";
}

/** Every import in one file that resolves to a module of the repository. */
export function importSitesOf(path: string, root: TSNode, index: ModuleIndex): ImportSite[] {
  const { moduleToFile, fileToModule } = index;
  const self = fileToModule.get(path);
  const isPackage = path.endsWith("__init__.py");
  const sites: ImportSite[] = [];

  const deepest = (dotted: string): string | undefined => {
    const parts = dotted.split(".");
    for (let i = parts.length; i > 0; i--) {
      const f = moduleToFile.get(parts.slice(0, i).join("."));
      if (f !== undefined) return f;
    }
    return undefined;
  };
  const add = (
    target: string | undefined,
    kind: EdgeKind,
    bound?: { local: string; exported: string; at: number },
  ) => {
    if (target !== undefined && target !== path) sites.push({ target, kind, ...bound });
  };

  const stack: TSNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === "import_statement") {
      const kind = contextOf(n);
      for (const name of n.childrenForFieldName("name")) {
        if (name === null) continue;
        const aliased = name.type === "aliased_import";
        const dotted = aliased ? name.childForFieldName("name")?.text : name.text;
        if (dotted === undefined) continue;
        // `import a.b` binds `a`. `import a.b as m` binds `m`.
        const local = aliased ? name.childForFieldName("alias")?.text : dotted.split(".")[0];
        add(deepest(dotted), kind, local === undefined ? undefined : { local, exported: "*", at: name.startIndex });
      }
      continue;
    }
    if (n.type === "import_from_statement") {
      const kind = contextOf(n);
      const modNode = n.childForFieldName("module_name");
      if (modNode === null) continue;
      let base: string;
      if (modNode.type === "relative_import") {
        const level = modNode.namedChildren.find((c) => c?.type === "import_prefix")?.text.length ?? 0;
        const rest = modNode.namedChildren.find((c) => c?.type === "dotted_name")?.text;
        if (self === undefined) continue;
        const pkg = self.split(".");
        if (!isPackage) pkg.pop();
        // Climbing above the top package is an error at import time.
        if (level - 1 > pkg.length) continue;
        base = [...pkg.slice(0, pkg.length - (level - 1)), ...(rest ? [rest] : [])].join(".");
      } else {
        base = modNode.text;
      }
      const names = n.childrenForFieldName("name").filter((c): c is TSNode => c !== null);
      if (names.length === 0) {
        // `from a import *`
        if (base !== "") add(deepest(base), kind);
        continue;
      }
      for (const nm of names) {
        const aliased = nm.type === "aliased_import";
        const leaf = aliased ? nm.childForFieldName("name")?.text : nm.text;
        if (leaf === undefined) continue;
        const local = (aliased ? nm.childForFieldName("alias")?.text : undefined) ?? leaf;
        const sub = moduleToFile.get(base === "" ? leaf : `${base}.${leaf}`);
        // A submodule binds the module itself. Anything else is a name the
        // base module defines.
        if (sub !== undefined) add(sub, kind, { local, exported: "*", at: nm.startIndex });
        else if (base !== "") add(deepest(base), kind, { local, exported: leaf, at: nm.startIndex });
      }
      continue;
    }
    for (const c of n.namedChildren) if (c !== null) stack.push(c);
  }
  return sites;
}

/** Reads `relPath` under `root`, or undefined when it is not a file. */
export function fileReader(root: string): (relPath: string) => string | undefined {
  return (relPath) => {
    const abs = join(root, relPath);
    if (!existsSync(abs)) return undefined;
    try {
      return readFileSync(abs, "utf8");
    } catch {
      return undefined;
    }
  };
}
