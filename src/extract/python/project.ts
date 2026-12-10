import { readFileSync, readdirSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join, relative, sep } from "node:path";
import { hash } from "../../hash.js";
import { compareStrings, mostFrequent } from "../../order.js";
import { hasGeneratedHashBanner, isExcludedByPattern, isGeneratedPath } from "../exclude.js";
import type { ExcludedCounts, ImportDetail, Project } from "../ts-adapter.js";
import type { FileHandle, FileSymbols } from "../types.js";
import { pythonParser } from "./grammar.js";
import { discoverRoots, fileReader, importSitesOf, indexModules, type ImportSite } from "./resolve.js";
import { isReexportShim, pythonSymbols, topLevelNames } from "./symbols.js";
import { PythonSourceFile } from "./syntax.js";

export interface OpenPythonOptions {
  includeGenerated?: boolean;
  /** Detect generated files by a `#` banner. On by default. */
  bannerScan?: boolean;
  exclude?: readonly string[];
}

/**
 * Directories that hold installed or cached code, never a project's source.
 * Matched on whole segments. Every hidden directory is skipped too, which
 * covers `.venv`, `.tox`, `.mypy_cache` and `.git`.
 */
const NOT_SOURCE: ReadonlySet<string> = new Set([
  "__pycache__",
  "node_modules",
  "site-packages",
  "venv",
]);

const toPosix = (p: string) => (sep === "\\" ? p.split(sep).join("/") : p);

/**
 * Every `.py` file under a directory. `.pyi` stubs are left out, as `.d.ts`
 * files are: a stub declares, and there is nothing in it to refactor.
 */
export function pythonFilesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (!NOT_SOURCE.has(e.name)) walk(abs);
      } else if (e.isFile() && e.name.endsWith(".py")) {
        out.push(toPosix(relative(root, abs)));
      }
    }
  };
  walk(root);
  return out.sort(compareStrings);
}

/**
 * The Python files under `root`, as a `Project`.
 *
 * Exclusions apply in the TypeScript adapter's order, and count into the same
 * fields: generated directories, then `--exclude`, then a generator's banner.
 *
 * Not yet answered for Python, so the report says nothing rather than
 * something wrong (multi-language plan, §0.2):
 *
 *  - `reexportsOf` is empty, so no edge is offered as a dissolve.
 *  - `symbolsOf` has no package bindings and no re-exports. See
 *    `pythonSymbols`.
 */
export async function openPythonProject(root: string, opts: OpenPythonOptions = {}): Promise<Project> {
  const parser = await pythonParser();
  const excluded: ExcludedCounts = { directory: 0, name: 0, banner: 0, pattern: 0 };
  const exclude = opts.exclude ?? [];
  const files: FileHandle[] = [];

  for (const relPath of pythonFilesUnder(root)) {
    if (!opts.includeGenerated && isGeneratedPath(relPath)) {
      excluded.directory += 1;
      continue;
    }
    if (exclude.length > 0 && isExcludedByPattern(relPath, exclude)) {
      excluded.pattern += 1;
      continue;
    }
    const absPath = join(root, relPath);
    let text: string;
    try {
      text = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    if (!opts.includeGenerated && opts.bannerScan !== false && hasGeneratedHashBanner(text)) {
      excluded.banner += 1;
      continue;
    }
    files.push({
      path: relPath,
      absPath,
      contentHash: hash(text),
      sourceFile: new PythonSourceFile(absPath, text, parser),
    });
  }

  const byRel = new Map(files.map((f) => [f.path, f]));
  const index = indexModules(
    discoverRoots(
      files.map((f) => f.path),
      fileReader(root),
    ),
    files.map((f) => f.path),
  );

  // Resolved up front, one parse per file, as the TypeScript adapter resolves
  // every specifier before any walk runs (AGENTS.md §2).
  const sites = new Map<string, ImportSite[]>();
  const declaredIn = new Map<string, ReadonlySet<string>>();
  const shims = new Set<string>();
  for (const file of files) {
    const tree = parser.parse((file.sourceFile as PythonSourceFile).text);
    if (tree === null) throw new Error(`tree-sitter returned no tree for ${file.path}`);
    try {
      sites.set(file.path, importSitesOf(file.path, tree.rootNode, index));
      declaredIn.set(file.path, topLevelNames(tree.rootNode));
      if (isReexportShim(tree.rootNode)) shims.add(file.path);
    } finally {
      tree.delete();
    }
  }
  // A second pass, because a file's details need every target's forwarding.
  const forwards = new Map<string, Forwarding>();
  const forwardingOf = (path: string): Forwarding => {
    let hit = forwards.get(path);
    if (hit === undefined) {
      hit = forwardingTable(sites.get(path) ?? [], declaredIn.get(path) ?? new Set());
      forwards.set(path, hit);
    }
    return hit;
  };
  const details = new Map<string, ImportDetail[]>();
  for (const file of files) details.set(file.path, aggregate(sites.get(file.path) ?? [], forwardingOf));

  const reexportsOf = (path: string): string[] =>
    shims.has(path) ? [...new Set((sites.get(path) ?? []).map((s) => s.target))].sort(compareStrings) : [];

  const symbols = new Map<string, FileSymbols>();
  return {
    root,
    excluded,
    files: () => files,
    getSourceFile: (relPath) => byRel.get(relPath)?.sourceFile,
    resolveImport: () => {
      throw new Error("resolveImport is TypeScript-only; Python imports resolve when the project opens");
    },
    importsOf: (file) => (details.get(file.path) ?? []).map((d) => d.target),
    importDetailsOf: (file) => details.get(file.path) ?? [],
    reexportsOf: (file) => reexportsOf(file.path),
    // Built on first use and kept, as the TypeScript adapter does. Only the
    // files of a tangle are asked, so most files are never parsed again.
    symbolsOf: (file) => {
      const hit = symbols.get(file.path);
      if (hit !== undefined) return hit;
      const tree = parser.parse((file.sourceFile as PythonSourceFile).text);
      if (tree === null) throw new Error(`tree-sitter returned no tree for ${file.path}`);
      try {
        const found = pythonSymbols(tree.rootNode, sites.get(file.path) ?? [], reexportsOf(file.path));
        symbols.set(file.path, found);
        return found;
      } finally {
        tree.delete();
      }
    },
    close: async () => {},
  };
}

/** The names a file forwards, and where each one comes from. */
interface Forwarding {
  /** Local name -> the file it was imported from. */
  named: ReadonlyMap<string, string>;
  /** Targets of `from x import *`. */
  wildcard: readonly string[];
  /** Names the file declares itself. A wildcard never explains these. */
  declared: ReadonlySet<string>;
}

/**
 * What a file forwards. Any module-level import binds a name that another
 * file can import from this one. An import under `TYPE_CHECKING` binds nothing
 * at runtime, and one inside a function binds a local. Neither forwards. A
 * name the file declares itself is its own, whatever it also imports.
 */
function forwardingTable(sites: readonly ImportSite[], declared: ReadonlySet<string>): Forwarding {
  const named = new Map<string, string>();
  const wildcard: string[] = [];
  for (const s of sites) {
    if (s.kind !== "runtime") continue;
    if (s.local === undefined) wildcard.push(s.target);
    else if (s.exported !== "*" && !declared.has(s.local)) named.set(s.local, s.target);
  }
  return { named, wildcard: [...new Set(wildcard)].sort(compareStrings), declared };
}

/**
 * One detail per imported file. Every site binds a name, so `symbols` counts
 * sites. `erasable` is true only when every site is under `TYPE_CHECKING`.
 *
 * `passThrough` counts the names the target forwards rather than defines, as
 * the TypeScript adapter counts names re-exported through a barrel. A module
 * import (`exported` is `*`) takes the module whole, so it never counts.
 */
function aggregate(sites: readonly ImportSite[], forwardingOf: (path: string) => Forwarding): ImportDetail[] {
  const byTarget = new Map<string, { symbols: number; erased: number; deferred: number; origins: string[] }>();
  for (const s of sites) {
    const d = byTarget.get(s.target) ?? { symbols: 0, erased: 0, deferred: 0, origins: [] };
    d.symbols += 1;
    if (s.kind === "typeOnly") d.erased += 1;
    if (s.kind === "deferred") d.deferred += 1;
    if (s.exported !== undefined && s.exported !== "*") {
      const table = forwardingOf(s.target);
      const origin =
        table.named.get(s.exported) ??
        (table.wildcard.length === 1 && !table.declared.has(s.exported) ? table.wildcard[0] : undefined);
      if (origin !== undefined && origin !== s.target) d.origins.push(origin);
    }
    byTarget.set(s.target, d);
  }
  return [...byTarget.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([target, d]) => ({
      target,
      symbols: d.symbols,
      erased: d.erased,
      erasable: d.erased === d.symbols,
      passThrough: d.origins.length,
      ...(d.origins.length > 0 ? { origin: mostFrequent(d.origins) } : {}),
      ...(d.deferred > 0 ? { deferred: d.deferred } : {}),
    }));
}
