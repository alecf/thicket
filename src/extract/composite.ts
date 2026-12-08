import { compareStrings } from "../order.js";
import type { ExcludedCounts, Project } from "./ts-adapter.js";
import type { FileHandle } from "./types.js";

/**
 * Several projects over one root, read as one.
 *
 * Each language opens its own project. The report needs one file list, one
 * import graph and one set of exclusion counts (multi-language plan, D3).
 * Every per-file question goes to the project that owns the file.
 *
 * Imports never cross projects. A TypeScript file cannot import a Python
 * one, so the graph stays two graphs under one roof.
 *
 * One project comes back unchanged. A TypeScript-only run then has exactly
 * the file order it had before Python existed, and its report stays
 * byte-identical.
 */
export function combineProjects(projects: readonly Project[]): Project {
  if (projects.length === 0) throw new Error("combineProjects needs at least one project");
  if (projects.length === 1) return projects[0]!;
  const root = projects[0]!.root;
  for (const p of projects) {
    if (p.root !== root) throw new Error(`projects disagree on the root: ${root} and ${p.root}`);
  }

  const owner = new Map<string, Project>();
  const files: FileHandle[] = [];
  for (const p of projects) {
    for (const f of p.files()) {
      if (owner.has(f.path)) throw new Error(`two projects claim ${f.path}`);
      owner.set(f.path, p);
      files.push(f);
    }
  }
  files.sort((a, b) => compareStrings(a.path, b.path));

  const ownerOf = (path: string): Project => {
    const p = owner.get(path);
    if (p === undefined) throw new Error(`no project owns ${path}`);
    return p;
  };

  const excluded: ExcludedCounts = { directory: 0, name: 0, banner: 0, pattern: 0 };
  for (const p of projects) {
    excluded.directory += p.excluded.directory;
    excluded.name += p.excluded.name;
    excluded.banner += p.excluded.banner;
    excluded.pattern += p.excluded.pattern;
  }

  return {
    root,
    excluded,
    files: () => files,
    getSourceFile: (relPath) => owner.get(relPath)?.getSourceFile(relPath),
    resolveImport: (from, specifier) => ownerOf(from.path).resolveImport(from, specifier),
    importsOf: (file) => ownerOf(file.path).importsOf(file),
    importDetailsOf: (file) => ownerOf(file.path).importDetailsOf(file),
    reexportsOf: (file) => ownerOf(file.path).reexportsOf(file),
    symbolsOf: (file) => ownerOf(file.path).symbolsOf(file),
    close: async () => {
      // Every project closes, even when one fails, because an unclosed tsgo
      // connection keeps the process alive after the report prints.
      const results = await Promise.allSettled(projects.map((p) => p.close()));
      const failed = results.find((r) => r.status === "rejected");
      if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
    },
  };
}
