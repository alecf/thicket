import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { hash } from "../../hash.js";
import { compareStrings } from "../../order.js";
import { hasGeneratedHashBanner, isExcludedByPattern, isGeneratedPath } from "../exclude.js";
import type { ExcludedCounts, ImportDetail, Project } from "../ts-adapter.js";
import type { FileHandle, FileSymbols } from "../types.js";
import { pythonParser } from "./grammar.js";
import { discoverRoots, fileReader, importSitesOf, indexModules, type ImportSite } from "./resolve.js";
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
    let entries;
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

const NO_SYMBOLS: FileSymbols = {
  bindings: [],
  packageBindings: [],
  decls: new Map(),
  typeNames: new Set(),
  typesOnly: false,
  reexports: [],
  uses: [],
};

/**
 * The Python files under `root`, as a `Project`.
 *
 * Exclusions apply in the TypeScript adapter's order, and count into the same
 * fields: generated directories, then `--exclude`, then a generator's banner.
 *
 * Not yet answered for Python, so the report says nothing rather than
 * something wrong (multi-language plan, §0.2):
 *
 *  - `symbolsOf` is empty, so the move search proposes no move.
 *  - `reexportsOf` is empty, so no edge is offered as a dissolve.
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
  const details = new Map<string, ImportDetail[]>();
  for (const file of files) {
    const tree = parser.parse((file.sourceFile as PythonSourceFile).text);
    if (tree === null) throw new Error(`tree-sitter returned no tree for ${file.path}`);
    try {
      details.set(file.path, aggregate(importSitesOf(file.path, tree.rootNode, index)));
    } finally {
      tree.delete();
    }
  }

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
    reexportsOf: () => [],
    symbolsOf: () => NO_SYMBOLS,
    close: async () => {},
  };
}

/**
 * One detail per imported file. Every site binds a name, so `symbols` counts
 * sites. `erasable` is true only when every site is under `TYPE_CHECKING`.
 */
function aggregate(sites: readonly ImportSite[]): ImportDetail[] {
  const byTarget = new Map<string, { symbols: number; erased: number; deferred: number }>();
  for (const s of sites) {
    const d = byTarget.get(s.target) ?? { symbols: 0, erased: 0, deferred: 0 };
    d.symbols += 1;
    if (s.kind === "typeOnly") d.erased += 1;
    if (s.kind === "deferred") d.deferred += 1;
    byTarget.set(s.target, d);
  }
  return [...byTarget.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([target, d]) => ({
      target,
      symbols: d.symbols,
      erased: d.erased,
      erasable: d.erased === d.symbols,
      passThrough: 0,
      ...(d.deferred > 0 ? { deferred: d.deferred } : {}),
    }));
}
