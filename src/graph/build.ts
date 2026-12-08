import type { Project } from "../extract/ts-adapter.js";
import { profileFor } from "../lang/registry.js";
import { compareStrings, heaviestKey, mostFrequent } from "../order.js";
import {
  selectGranularity,
  selectGranularityAcross,
  workspaceGroups,
} from "./granularity.js";
import { groupByDepth, groupByDirectory } from "./grouping.js";

export interface ModuleEdge {
  from: string;
  to: string;
  /**
   * Import sites across the edge: one per symbol per importing file, with
   * `export … from` re-exports counted as the imports they are. NOT distinct
   * symbol names -- a symbol imported in eight files counts eight times, which
   * is the point, since it is a proxy for how many edits severing the edge
   * costs.
   *
   * Counting declarations instead would make nearly every weight 1 and lose
   * the difference between pulling one constant and pulling thirty (PRD §7.2).
   */
  weight: number;
  /**
   * Files in `from` that carry the edge, sorted. The weight counts symbols and
   * the work counts files, and the two differ by up to 2x on real edges -- 12
   * symbols across 7 files is seven edits, not twelve. A reader triaging a
   * tangle needs the second number and cannot derive it from the first.
   */
  files: string[];
  /**
   * How many of `weight` are erased at compile time.
   *
   * The count, not just the all-or-nothing verdict below it: a real 7-module
   * tangle carried an edge of 5 bindings that was four `import type`s and one
   * runtime import in a single file. Relocating that file erases the edge
   * entirely, and `typeOnly: false` alone gives the reader no reason to look.
   */
  erased: number;
  /**
   * The single file most of this edge's weight lands on, and how much.
   *
   * An edge is a bare number until you know whether it is one import or two
   * hundred spread over a package. On a real 12-module tangle `actions → app`
   * was 45 import sites ALL landing on one re-export file -- a single
   * specifier rewrite that deletes the edge outright -- while a 3-site edge
   * was three unrelated hooks and a redesign. The cut chooser, ranking by
   * weight, preferred the second.
   */
  topTarget: { path: string; weight: number };
  /**
   * How much of this edge is not a dependency on `to` at all, but on something
   * `to` re-exports.
   *
   * Such an edge can be DISSOLVED rather than cut: repoint the specifier at the
   * origin and it disappears, with no semantic change, because a re-export is
   * the same binding. That is strictly cheaper than any cut, which needs a
   * design decision. On a real 12-module tangle four inbound edges to one
   * module were 100% this.
   */
  passThrough: number;
  /** Where most of that forwarded weight actually comes from. */
  origin?: string;
  /**
   * True when every import making up this edge is erased at compile time.
   *
   * NOT `erased === weight`. A side-effect `import "./x.js"` binds no names, so
   * it contributes nothing to either count and vanishes from that comparison --
   * an edge carrying one of those beside one `import type` would report as
   * erasable, telling a reader a live module-init dependency can be cut by
   * moving a types file.
   * Such an edge is not a runtime dependency at all, so a cycle built from them
   * has no initialization hazard and is usually fixed by moving a types file.
   */
  /**
   * Bindings imported inside a function body, counted apart from `erased`.
   * Python only. Such an import runs when the function is called, not when
   * the module loads, so it cannot fail at import time. Absent when zero.
   */
  deferred?: number;
  typeOnly: boolean;
}

export interface ModuleGraph {
  granularity: string;
  modules: string[];
  edges: ModuleEdge[];
  adjacency: Map<string, string[]>;
  moduleOf: Record<string, string>;
}

export interface GraphOptions {
  /**
   * Which dependencies form the graph. `exclude` leaves only what survives
   * compilation; `only` leaves the conceptual structure. See
   * `RunOptions.types`.
   */
  types?: "include" | "exclude" | "only";
  /**
   * `dir` makes every directory a module at its own depth -- no collapsing.
   * `auto` selects per PRD §7.1; a number forces one fixed directory depth,
   * which erases every directory below it.
   */
  granularity?: "auto" | "file" | "dir" | number;
  /**
   * The monorepo this run is a slice of. Present only when workspace discovery
   * found the configs, and only then does `auto` target a module SIZE per
   * workspace instead of one directory depth for the tree.
   *
   * Confined to that path on purpose: module names are `THK-CYC-*` ids
   * (PRD §9.1), so re-cutting an ordinary single-project repo would churn the
   * ids of every existing user for no gain. Two workspaces are the threshold
   * because one workspace has no peer to be out of scale with.
   *
   * `dirs` is every DISCOVERED workspace, not the selected ones -- a `--filter`
   * must not move the threshold -- and `repoFileCount` is the tree's source
   * count on disk, which likewise does not move with the filter.
   */
  workspaces?: { dirs: readonly string[]; repoFileCount: number };
}

/**
 * Separator for the composite (from, to) map key. NUL cannot occur in a path
 * segment on any supported platform, so the key round-trips unambiguously even
 * for a module name containing spaces or slashes. Written as an escape: a raw
 * NUL byte in the source is invisible in every diff and editor.
 */
const KEY_SEP = "\u0000";

/** The heaviest imported file on an edge, under the field name `ModuleEdge` uses. */
function topTargetOf(targets: ReadonlyMap<string, number>): { path: string; weight: number } {
  const { key, weight } = heaviestKey(targets);
  return { path: key, weight };
}

export function buildModuleGraph(project: Project, opts: GraphOptions = {}): ModuleGraph {
  const paths = project.files().map((f) => f.path);

  const g = opts.granularity ?? "auto";
  const { moduleOf, label } = groupAcrossLanguages(paths, g, opts.workspaces);

  const weights = new Map<
    string,
    {
      weight: number;
      erased: number;
      files: Set<string>;
      typeOnly: boolean;
      /** Weight per imported FILE, so the edge can name where it concentrates. */
      targets: Map<string, number>;
      passThrough: number;
      origins: string[];
      deferred: number;
    }
  >();
  for (const file of project.files()) {
    const from = moduleOf[file.path]!;
    for (const detail of project.importDetailsOf(file)) {
      const { target, symbols, erased, erasable } = detail;
      const to = moduleOf[target];
      // An import of a file outside the analyzed set has no module.
      if (to === undefined) continue;
      // Intra-module imports are not tangle: grouping is precisely the claim
      // that those files belong together.
      if (to === from) continue;
      const key = `${from}${KEY_SEP}${to}`;
      const prior = weights.get(key);
      const targets = prior?.targets ?? new Map<string, number>();
      // A side-effect import binds no names yet is a real edge, so it must
      // still register as a target -- otherwise an edge made only of those has
      // no top target at all.
      targets.set(target, (targets.get(target) ?? 0) + Math.max(symbols, 1));
      weights.set(key, {
        weight: (prior?.weight ?? 0) + symbols,
        erased: (prior?.erased ?? 0) + erased,
        files: (prior?.files ?? new Set<string>()).add(file.path),
        targets,
        passThrough: (prior?.passThrough ?? 0) + detail.passThrough,
        origins:
          detail.origin === undefined
            ? (prior?.origins ?? [])
            : [...(prior?.origins ?? []), detail.origin],
        // One runtime import anywhere across the module pair makes the whole
        // edge real, however many type-only imports accompany it.
        typeOnly: (prior?.typeOnly ?? true) && erasable,
        deferred: (prior?.deferred ?? 0) + (detail.deferred ?? 0),
      });
    }
  }

  const modules = [...new Set(Object.values(moduleOf))].sort(compareStrings);
  // `include` (the default) keeps both halves. The other two restrict the
  // graph rather than annotate it, so every downstream number -- propagation
  // cost, SCCs, suggested cuts -- describes the half that was asked for.
  const wanted = opts.types ?? "include";
  const edges: ModuleEdge[] = [...weights.entries()]
    .filter(([, edge]) =>
      wanted === "include" ? true : wanted === "exclude" ? !edge.typeOnly : edge.typeOnly,
    )
    .map(([key, edge]) => {
      const [from, to] = key.split(KEY_SEP) as [string, string];
      return {
        from,
        to,
        weight: edge.weight,
        files: [...edge.files].sort(compareStrings),
        erased: edge.erased,
        topTarget: topTargetOf(edge.targets),
        passThrough: edge.passThrough,
        ...(edge.origins.length > 0 ? { origin: mostFrequent(edge.origins) } : {}),
        typeOnly: edge.typeOnly,
        ...(edge.deferred > 0 ? { deferred: edge.deferred } : {}),
      };
    })
    .sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));

  const adjacency = new Map<string, string[]>(modules.map((m) => [m, []]));
  for (const e of edges) adjacency.get(e.from)!.push(e.to);

  return { granularity: label, modules, edges, adjacency, moduleOf };
}

/** Files grouped into modules at one granularity, as `buildModuleGraph` labels it. */
function groupOneLanguage(
  paths: readonly string[],
  g: "auto" | "file" | "dir" | number,
  workspaces: GraphOptions["workspaces"],
): { moduleOf: Record<string, string>; label: string } {
  if (g === "file") return { moduleOf: Object.fromEntries(paths.map((p) => [p, p])), label: "file" };
  if (g === "dir") return { moduleOf: groupByDirectory([...paths]), label: "dir" };
  if (typeof g === "number") return { moduleOf: groupByDepth([...paths], g), label: `dir:${g}` };
  const chosen =
    workspaces !== undefined && workspaces.dirs.length > 1
      ? selectGranularityAcross(workspaceGroups([...paths], workspaces.dirs), workspaces.repoFileCount)
      : selectGranularity([...paths]);
  return { moduleOf: chosen.moduleOf, label: chosen.label };
}

/**
 * Modules for a run that may hold several languages.
 *
 * One language groups as it always has. With several, each language groups
 * on its own, and every module id outside TypeScript carries the language as
 * a prefix: `python:lib/shop`. Without the split, `src/` holding both `.ts`
 * and `.py` files would be one module, and a TypeScript file would seem to
 * depend on Python. Imports never cross languages, so the prefix keeps two
 * graphs apart under one report (multi-language plan, D3).
 *
 * File granularity needs no prefix, because a path already names its
 * language. Workspace grouping applies to TypeScript only, since workspaces
 * come from package manifests.
 *
 * With several languages the label is the TypeScript one, or the first
 * language's when there is no TypeScript.
 */
function groupAcrossLanguages(
  paths: readonly string[],
  g: "auto" | "file" | "dir" | number,
  workspaces: GraphOptions["workspaces"],
): { moduleOf: Record<string, string>; label: string } {
  const byLanguage = new Map<string, string[]>();
  for (const p of paths) {
    const name = profileFor(p).name;
    const list = byLanguage.get(name);
    if (list === undefined) byLanguage.set(name, [p]);
    else list.push(p);
  }
  if (byLanguage.size <= 1 || g === "file") {
    const only = [...byLanguage.keys()][0];
    return groupOneLanguage(paths, g, only === undefined || only === "typescript" ? workspaces : undefined);
  }
  const moduleOf: Record<string, string> = {};
  let label: string | undefined;
  for (const name of [...byLanguage.keys()].sort(compareStrings)) {
    const ts = name === "typescript";
    const grouped = groupOneLanguage(byLanguage.get(name)!, g, ts ? workspaces : undefined);
    if (ts || label === undefined) label = grouped.label;
    for (const [path, mod] of Object.entries(grouped.moduleOf)) {
      moduleOf[path] = ts ? mod : `${name}:${mod}`;
    }
  }
  return { moduleOf, label: label! };
}
