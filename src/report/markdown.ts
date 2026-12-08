import type { ExcludedCounts } from "../extract/ts-adapter.js";
import type { Scope } from "../extract/scope.js";
import { compareStrings } from "../order.js";
import type { Census } from "./census.js";
import type { Dependents } from "./context.js";
import type { AvoidHome, Placement } from "../graph/placement.js";
import { FEEDBACK_HEADING, guideText } from "./guide.js";
import type { ModuleEdge } from "../graph/build.js";
import type { FileCycles } from "../graph/file-cycles.js";
import type { Move, MoveHome } from "../graph/moves.js";
import { profileFor, profileForKind } from "../lang/registry.js";
import { isTestMajority, type Ranked } from "./rank.js";

/**
 * One dependency edge inside a tangle, with what it would cost to remove.
 *
 * The graph's own edge, under the name the report calls it -- an alias rather
 * than a restatement. The two were declared separately and structural typing
 * let `buildModuleGraph` output flow into a `CycleFinding` regardless, so the
 * copies drifted in the one way that never fails: `weight` was documented here
 * as import sites and there as "distinct symbols", which is the wrong name
 * AGENTS.md records an agent losing a tangle to.
 */
export type TangleEdge = ModuleEdge;

export interface CycleFinding {
  id: string;
  modules: string[];
  /**
   * Every dependency edge with both endpoints inside the SCC — the actual
   * shape of the tangle, which the module list alone cannot express. Carried
   * on the finding rather than recomputed at render time so the Markdown chart
   * and the JSON sidecar are guaranteed to describe the same graph.
   */
  edges: TangleEdge[];
  /**
   * Edges that are routing rather than dependency: nearly everything crossing
   * them is re-exported from outside `to`. Repointing those specifiers at the
   * origin removes the edge with no semantic change, which is strictly cheaper
   * than any cut — there is no design decision to make. Listed before cuts, and
   * a cut is only suggested for what survives them. Optional so a caller
   * assembling a finding by hand need not compute it.
   */
  dissolves?: TangleEdge[];
  cuts: TangleEdge[];
  /**
   * Modules still mutually dependent once `import type` edges are erased --
   * the size of this tangle in the graph that actually ships.
   *
   * A second number rather than a correction to the first: both graphs are
   * complexity. A runtime cycle can fail at module-init time; a cycle in the
   * type system is a knot a reader has to hold in their head, and untangling
   * it into shared types has real value. What a reader cannot do is DERIVE
   * this from the chart -- an edge printed `1352 (241 type)` still exists at
   * runtime, so per-edge counts do not compose into an erased graph. On a real
   * application the same component was 9 modules with all edges and 7 without.
   */
  runtimeModules?: number;
  /**
   * Modules still mutually dependent once deferred imports are dropped too.
   * Python only: an import inside a function body runs when the function is
   * called, so it cannot fail while the module loads. Present only when some
   * edge in the tangle carries a deferred import.
   */
  loadTimeModules?: number;
  /**
   * Modules still mutually dependent after the suggested cuts, i.e. the
   * largest SCC that survives. Equal to `modules.length` when nothing was
   * found. Stating it is what stops "suggested cuts (1)" reading as "apply
   * this and the tangle is gone" — the first cut on a real 7-module tangle
   * detached one leaf and left the other six knotted.
   */
  residual: number;
  /**
   * The smallest tangle any single edge cut could leave, when none cleared the
   * bar for being worth suggesting.
   *
   * Kept rather than discarded because it is the difference between "nothing
   * you remove helps" and "the best you can do removes one module of nine" --
   * two very different things to tell someone, and the search computed it
   * either way. An agent handed the bare refusal recomputed exactly this by
   * hand before it could decide the tangle was irreducible.
   */
  bestRejectedResidual?: number;
  /**
   * Declarations to move out of one file, and where to put them. Set in place
   * of `cuts` when the tangle's members are files and a move breaks it. See
   * `searchMoves`.
   */
  move?: CycleMove;
  /**
   * True when the members are directories, so the move search did not run.
   * A tangle with no fix then points the reader at `--granularity file`,
   * where the file cycles under it get the move search.
   */
  movesAtFileGranularity?: boolean;
  /**
   * Whether anything in the component is circular at FILE level, which decides
   * whether this finding is a defect or an artifact of how files were grouped.
   * Optional so a caller assembling a finding by hand need not compute it.
   */
  fileCycles?: FileCycles;
}

/** A move, and the file the moved code should go to. */
export interface CycleMove extends Move {
  home: MoveHome;
}

export interface ReportInput {
  version: string;
  configHash: string;
  fileCount: number;
  lineCount: number;
  granularity: string;
  moduleCount: number;
  metrics: {
    /**
     * Σ nodeCount × (copies − 1) over the reported clusters. Clusters overlap,
     * so this double counts and is NOT a fraction of anything — it is a trend
     * number. The coverage figure below is the one that means "how much of the
     * codebase is redundant".
     */
    duplicatedMass: number;
    /** Fraction in [0, 1] of source bytes covered by a redundant occurrence. */
    redundantByteFraction: number;
    propagationCost: number;
    cycleCount: number;
    largestScc: number;
  };
  /** How much of the tree on disk this program actually covered. */
  scope: Scope;
  /** What each exclusion rule dropped; omitted only by older callers. */
  excluded?: ExcludedCounts;
  /**
   * Set only when the run was restricted to one half of the codebase. Stated
   * in the header, because every number below is drawn from that half and a
   * reader comparing two reports has no other way to tell.
   */
  types?: "exclude" | "only";
  /**
   * Candidates dropped for being repeated calls to shared code rather than
   * duplication, counted across all three sections. See `isBareCall`.
   *
   * Findings the rule took off the page, not candidates it matched. The two
   * differ: the re-ranking pool is three times the slots, so most of what the
   * rule removes would have lost the final truncation anyway and cost the
   * reader nothing. `reweight` ranks the removed candidates against the
   * survivors and counts only those that reach a printed slot, which is the
   * number of slots this section's output would differ by.
   *
   * It is therefore not a count of how many such fragments exist in the
   * codebase, and it must never be printed as one.
   */
  bareCalls?: number;
  duplication: Ranked[];
  /**
   * Duplication in the type system -- interfaces, type aliases, the type
   * nodes inside them. Its own section for the same reason the test one has
   * one: a type declaration is small by nature, so it loses every contest
   * scored on recoverable lines, and consolidating three near-identical
   * interfaces is worth more than the line count says.
   */
  typeDuplication: Ranked[];
  /**
   * Duplication whose copies are mostly test files, kept in a section of its
   * own so it cannot displace production findings (see `isTestMajority`).
   */
  testDuplication: Ranked[];
  cycles: CycleFinding[];
  /** Candidate count BEFORE any truncation, so "N of M" is meaningful. */
  totalFindings: number;
  /** What is in the tail the report did not print. */
  census: Census;
  /** Hard ceiling on the whole report (PRD §9.3). Omit for no ceiling. */
  budgetTokens?: number;
  /**
   * Files one finding may name before the rest are counted. Omit to name every
   * one, which is the default: a location an agent cannot look up is not a
   * finding it can act on.
   */
  maxFilesPerFinding?: number;
  /**
   * Append the field guide to the report instead of linking it. The report
   * then works with no network access, for example under `claude -p`.
   */
  embedGuide?: boolean;
  /**
   * Tell the reading agent not to file issues against thicket. An embedded
   * guide also leaves out the section that asks it to.
   */
  private?: boolean;
  /** What the reading agent is asked to do. Omit to let the person's prompt decide. */
  task?: Task;
}

/**
 * Every `--task`, in the order the CLI lists them. The CLI validates against
 * this list, so a task added here and to `TASK_LINES` is accepted everywhere.
 */
export const TASKS = ["triage", "fix", "pr"] as const;

/** See `TASK_LINES`. */
export type Task = (typeof TASKS)[number];

/**
 * Where the field-by-field guide lives.
 *
 * Deliberately unversioned. A URL carrying the tool version would go stale in
 * every report ever written the moment the version moved, and the guide states
 * which version it documents at the top instead.
 */
const GUIDE_URL = "https://alecf.github.io/thicket/report-guide.md";

/**
 * Printed under the guide line by `--private`. The linked guide still holds
 * the feedback section, so a linked report has to name it to switch it off.
 * An embedded guide has lost the section, so naming it there would send the
 * agent looking for something cut.
 */
function privateNotice(input: ReportInput): string {
  const notice = "**Private report.** Do not file issues against thicket from this report.";
  if (input.embedGuide === true) return notice;
  return notice + ` Skip the guide's section "${FEEDBACK_HEADING.replace(/^## /, "")}".`;
}

/**
 * The job `--task` hands the reading agent, stated at the top of the report.
 *
 * A report with no task still gets acted on. Handed an embedded report under
 * `claude -p` and nothing else, an agent decided on "the usual job" and edited
 * eight files to fix two findings, with no test run. Each line is complete on
 * its own, so a linked report works without fetching the guide. The guide's
 * "Your task" section gives the detail.
 */
const TASK_LINES: Record<Task, string> = {
  triage:
    "**Task: triage.** Judge every finding. Say whether each one is worth acting" +
    " on, and why. Do not edit any file. If a person can answer, end by asking" +
    " which finding to fix.",
  fix:
    "**Task: fix.** Fix one finding only. Pick the one most worth fixing. Then run" +
    " the project's tests and its typecheck. Re-run thicket with the same command," +
    " and confirm the finding is gone. Leave the change uncommitted. Report what" +
    " you changed and what you passed over.",
  pr:
    "**Task: pr.** Fix one finding only. Then run the project's tests and its" +
    " typecheck, and re-run thicket with the same command to confirm the finding" +
    " is gone. Then create a branch, commit, and open a pull request. If the tests" +
    " did not run or did not pass, stop before the pull request and say why.",
};

/**
 * The guide, after the findings, for `--embed`. Last rather than first, so
 * the report header stays the first thing in the file. The guide ends with a
 * newline and the report adds one, so the final line is dropped here.
 */
function embeddedGuide(input: ReportInput): string[] {
  if (input.embedGuide !== true) return [];
  const text = guideText({ private: input.private === true });
  return ["---", "", ...text.replace(/\n$/, "").split("\n")];
}

/**
 * A `--budget-tokens` that cannot hold what the report must print. Its own
 * class so the CLI states it as a usage error, not as a failed analysis.
 */
export class BudgetError extends Error {}

/**
 * Chars/4. A deliberate approximation: exact tokenization would mean shipping
 * a tokenizer per consuming model, and the budget only has to be close enough
 * that a report sized for a context window fits it. Code tokenizes slightly
 * denser than 4 chars, so this errs toward over-counting, which is the safe
 * direction for a ceiling.
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** One finding rendered as its own block, plus the section it belongs under. */
interface Block {
  section: string;
  lines: string[];
}

/**
 * What `L0` and `L1` mean, stated where the findings are.
 *
 * Two characters, no legend, and the most load-bearing field on a duplication
 * finding: the level decides cluster membership and therefore whether the
 * location list is complete. An agent handed a 115-copy L0 finding took 115 for
 * the total; it was 115 of ~130 occurrences of that literal shape, the rest
 * differing only in the order of two object keys. Saying so turns the location
 * list from a claimed inventory into what it is — one exact shape's copies.
 */
const LEVEL_LEGEND =
  "`L0` matches copies that are identical once formatting is normalized;" +
  " `L1` also ignores what identifiers are called. Each finding is the copies of" +
  " one exact shape. **Near copies** change a line or a field, and are listed" +
  " apart. A less similar variant is a separate finding, marked **see also**.";

/**
 * Text printed once under a section heading, before its findings.
 *
 * The tangle charts carried an unlabelled number on every arrow and no legend
 * anywhere in a 2,600-line report. A reader guesses it means imports or files;
 * it means neither, and on a real edge the difference between 12 symbols and
 * the 7 files you would actually edit is most of the estimate.
 *
 * "Import sites", not "distinct symbols", because that is what it counts: one
 * per symbol per importing file, re-exports included. The wrong name was worse
 * than no name — an agent computed distinct symbol names, mismatched the report
 * on every edge of a 26-edge tangle, and concluded the tool was broken before
 * working out what the number really was.
 */
const SECTION_PREAMBLE: Record<string, string> = {
  "## Module tangle":
    "Arrows run importer → imported. The number is import sites — one per" +
    " symbol per importing file, `export … from` re-exports included; `type`" +
    " marks an edge erased at compile time and so not a runtime dependency at" +
    " all.",
  "## Duplication": LEVEL_LEGEND,
  "## Duplicated types":
    "Duplication in the type system: interfaces, type aliases, and the shapes"
    + " inside them. Listed apart from code duplication because a type"
    + " declaration is small even when what it repeats is a whole concept, so"
    + " it loses any ranking decided on how many lines an extraction removes."
    + " " + LEVEL_LEGEND,
  "## Duplication in tests": LEVEL_LEGEND,
};

/**
 * Appended only when a chart in the section actually has one. A legend that
 * explains a dotted arrow no arrow is drawn as reads, on a section whose only
 * verdict is "no single edge is worth cutting", as a promise the report then
 * fails to keep.
 */
const CUT_LEGEND = " A dotted arrow is an edge the suggested cut or move removes.";

/**
 * Printed only when some tangle edge carries a deferred import. Only Python
 * has them, so a TypeScript report never carries the sentence.
 */
const DEFERRED_LEGEND =
  " `deferred` counts Python imports inside a function body. They run when" +
  " the function is called, so they cannot fail while the module loads.";

const anyDeferred = (input: ReportInput): boolean =>
  input.cycles.some((c) => c.edges.some((e) => (e.deferred ?? 0) > 0));

function sectionHeader(section: string, extra = ""): string[] {
  const preamble = SECTION_PREAMBLE[section];
  // Blank line after the heading: without it the first body line becomes a
  // lazy continuation of nothing in some parsers and a paragraph glued to
  // the heading in others.
  return preamble === undefined ? [section, ""] : [section, "", preamble + extra, ""];
}

export function renderMarkdown(input: ReportInput): string {
  return renderReport(input).markdown;
}

/**
 * The rendered report plus how many findings actually survived the budget.
 * The count is not derivable from the input — a JSON sidecar that claimed the
 * Markdown showed everything it was handed would be the same silent-truncation
 * lie the omitted-count line exists to prevent.
 */
export function renderReport(input: ReportInput): { markdown: string; shown: number } {
  const blocks: Block[] = [
    ...input.duplication.map((r) => ({
      section: "## Duplication",
      lines: duplicationBlock(r, input.maxFilesPerFinding),
    })),
    ...input.typeDuplication.map((r) => ({
      section: "## Duplicated types",
      lines: duplicationBlock(r, input.maxFilesPerFinding),
    })),
    ...input.cycles.map((c) => ({ section: "## Module tangle", lines: cycleBlock(c) })),
    // Last, so a token budget spends itself on production work first. Test
    // duplication is real -- 231 copies of a mock logger wants a helper -- but
    // it is not what the report exists to rank.
    ...input.testDuplication.map((r) => ({
      section: "## Duplication in tests",
      lines: duplicationBlock(r, input.maxFilesPerFinding),
    })),
  ];

  const emitted = selectWithinBudget(input, blocks);
  const shown = emitted.length;

  // Only promise the dotted arrow when a chart actually draws one.
  const anyCut = input.cycles.some((c) => c.cuts.length > 0 || (c.move?.removes.length ?? 0) > 0);
  const lines = [...headerLines(input, shown)];
  let section: string | undefined;
  for (const block of emitted) {
    if (block.section !== section) {
      section = block.section;
      lines.push(
        ...sectionHeader(
          section,
          section === "## Module tangle"
            ? (anyCut ? CUT_LEGEND : "") + (anyDeferred(input) ? DEFERRED_LEGEND : "")
            : "",
        ),
      );
    }
    lines.push(...block.lines);
  }
  const shownIn = (section: string) => emitted.filter((b) => b.section === section).length;
  lines.push(
    ...omittedSection(input, {
      duplication: shownIn("## Duplication"),
      typeDuplication: shownIn("## Duplicated types"),
      testDuplication: shownIn("## Duplication in tests"),
      cycles: shownIn("## Module tangle"),
    }),
  );

  lines.push(...embeddedGuide(input));

  return { markdown: lines.join("\n") + "\n", shown };
}

/**
 * Findings are already rank-ordered, so the budget takes a prefix of them:
 * skipping an expensive finding to fit a cheaper lower-ranked one would put
 * the report out of rank order for a handful of tokens.
 *
 * Header and summary are unconditional -- a report that states its metrics and
 * no findings is useful; a report that states nothing is not -- and room for
 * the omitted-count line is reserved up front so truncation is never silent.
 */
function selectWithinBudget(input: ReportInput, blocks: readonly Block[]): Block[] {
  if (input.budgetTokens === undefined) return [...blocks];

  // Priced against the largest count any of these lines can carry, so the
  // reservation cannot be undershot once the real counts are known.
  const fixed = [
    ...headerLines(input, input.totalFindings),
    ...omittedSection(input, {
      duplication: input.census.duplication,
      typeDuplication: input.census.typeDuplication,
      testDuplication: input.census.testDuplication,
      cycles: input.census.cycles,
    }),

    ...embeddedGuide(input),
  ];
  let used = estimateTokens(fixed.join("\n") + "\n");
  // The header and summary print whatever the budget, because a report that
  // states nothing is useless. A 6000-token guide is not in that class: it
  // would break the ceiling by itself, so the run is refused instead.
  if (input.embedGuide === true && used > input.budgetTokens) {
    const guideTokens = estimateTokens(embeddedGuide(input).join("\n"));
    throw new BudgetError(
      `--budget-tokens ${input.budgetTokens} cannot fit the embedded guide` +
        ` (about ${guideTokens} tokens). Raise it, or drop --embed.`,
    );
  }

  const out: Block[] = [];
  let section: string | undefined;
  for (const block of blocks) {
    const text = (
      block.section === section
        ? block.lines
        : [
            ...sectionHeader(block.section, CUT_LEGEND + (anyDeferred(input) ? DEFERRED_LEGEND : "")),
            ...block.lines,
          ]
    ).join("\n");
    const cost = estimateTokens(text) + 1; // +1 for the joining newline
    if (used + cost > input.budgetTokens) break;
    used += cost;
    section = block.section;
    out.push(block);
  }
  return out;
}

/**
 * The summary as a table rather than aligned plaintext.
 *
 * The aligned form was two-space indented, which CommonMark folds into the
 * paragraph above: all six metrics rendered as one run-on line. A table is the
 * construct that actually means "label and value", and it survives being
 * pasted anywhere Markdown is rendered.
 */
/**
 * The erased-graph size for the largest tangle, appended to the headline
 * metric. Same rule as the per-finding label: silent when erasure changes
 * nothing, so the number means something wherever it appears.
 */
function summaryRuntimeLabel(input: ReportInput): string {
  const largest = input.cycles.find((c) => c.modules.length === input.metrics.largestScc);
  const runtime = largest?.runtimeModules;
  let label = "";
  if (runtime !== undefined && runtime < input.metrics.largestScc) {
    label = runtime <= 1 ? ", none at runtime" : `, ${runtime} at runtime`;
  }
  const loadTime = largest?.loadTimeModules;
  const before = runtime ?? input.metrics.largestScc;
  if (loadTime !== undefined && loadTime < before && before > 1) {
    label += loadTime <= 1 ? ", none at load time" : `, ${loadTime} at load time`;
  }
  return label;
}

function headerLines(input: ReportInput, shown: number): string[] {
  const metrics: [string, string][] = [
    [
      "analyzed",
      `${input.scope.analyzed} of ${input.scope.onDisk} source files` +
        ` (${percent(input.scope.analyzed, input.scope.onDisk)})`,
    ],
    ["duplicated mass", `${input.metrics.duplicatedMass} redundant nodes (overlapping; trend only)`],
    [
      "duplicated coverage",
      `${(input.metrics.redundantByteFraction * 100).toFixed(1)}% of source bytes`,
    ],
    ["propagation cost", input.metrics.propagationCost.toFixed(2)],
    [
      "dependency cycles",
      `${input.metrics.cycleCount} (largest SCC: ${input.metrics.largestScc} modules` +
        `${summaryRuntimeLabel(input)})`,
    ],
    ["findings", `${shown} of ${input.totalFindings} shown`],
  ];

  return [
    "# thicket report",
    "",
    `thicket ${input.version} · config ${input.configHash} · ` +
      `${input.fileCount} files / ${input.lineCount} LOC · ` +
      `granularity: ${input.granularity} (${input.moduleCount} modules)` +
      (input.types === undefined ? "" : ` · types: ${input.types}`),
    "",
    // The report's primary reader is a model that was handed this file and
    // told to clean something up, with no other context. One line makes it
    // self-describing: every field, and the question of whether a finding is
    // worth acting on at all, is explained at a stable URL. Pure Markdown at
    // the other end, so fetching it costs nothing to parse.
    input.embedGuide === true
      ? "**How to read this report:** the field guide is at the end of this file," +
        " after the findings."
      : `**How to read this report:** ${GUIDE_URL}`,
    "",
    ...(input.private === true ? [privateNotice(input), ""] : []),
    ...(input.task === undefined ? [] : [TASK_LINES[input.task], ""]),
    "## Summary",
    "",
    "| metric | value |",
    "| --- | --- |",
    ...metrics.map(([label, value]) => `| ${label} | ${value} |`),
    "",
    ...excludedLine(input.excluded),
    ...scopeWarning(input.scope),
  ];
}

/**
 * What was deliberately not analyzed. Printed whenever it is non-zero, because
 * the numbers above are drawn from what is left and a reader has to be able to
 * see that -- the same reason `scopeWarning` exists. On a sample monorepo the
 * banner rule alone accounted for 51% of the files in the program.
 */
function excludedLine(excluded: ExcludedCounts | undefined): string[] {
  if (excluded === undefined) return [];
  const parts: string[] = [];
  if (excluded.directory > 0) parts.push(`${excluded.directory} in generated directories`);
  if (excluded.name > 0) parts.push(`${excluded.name} named \`*.gen.ts\``);
  if (excluded.banner > 0) parts.push(`${excluded.banner} marked generated by a banner comment`);
  if (excluded.pattern > 0) parts.push(`${excluded.pattern} matching --exclude`);
  if (parts.length === 0) return [];
  const total = excluded.directory + excluded.name + excluded.banner + excluded.pattern;
  return [
    `**Not analyzed:** ${total} generated files — ${parts.join(", ")}.` +
      ` Re-run with \`--include-generated\` to include them.`,
    "",
  ];
}

/** Gaps listed before the report is believed, capped so it stays a warning. */
const MAX_GAPS_SHOWN = 5;

/**
 * The block that says the report is partial, and how to make it whole.
 *
 * Placed above the findings rather than below them because it changes what
 * every number beneath it means. A run over 2.8% of a monorepo reported zero
 * dependency cycles and a propagation cost of 0.05; both were artifacts of the
 * missing 97%, and nothing in the report said so.
 */
function scopeWarning(scope: Scope): string[] {
  if (scope.complete) return [];
  const missing = scope.onDisk - scope.analyzed;
  // A blockquote, because this is an aside that qualifies everything above it
  // rather than a section of its own -- and because it renders as one visually
  // set-apart unit wherever the report is read.
  const lines = [
    `> **⚠ ${missing} source files are outside this program.** Every number` +
      ` above is drawn from the ${percent(scope.analyzed, scope.onDisk)} that is inside it.`,
    ">",
  ];
  for (const gap of scope.gaps.slice(0, MAX_GAPS_SHOWN)) {
    // Nothing at all when there is nothing left to try, rather than an empty
    // list or a repeat of a config already on the command line. On a sample
    // monorepo at 98.4% coverage, 8 of 9 gaps named a config the run had
    // already opened -- advice that cannot work, printed as if it could.
    //
    // "untried", not "fix": this is a list of candidates nobody has opened, in
    // path order. Which of them covers the gap needs a program load that the
    // scan does not do, so naming one would be a guess in the voice of an
    // instruction.
    const untried =
      gap.configs.length === 0
        ? ""
        : ` — untried: ${gap.configs.map((c) => `\`--config ${c}\``).join(", ")}`;
    lines.push(`> - \`${gap.dir}\` — ${gap.fileCount} files${untried}`);
  }
  const rest = scope.gaps.length - MAX_GAPS_SHOWN;
  if (rest > 0) lines.push(`> - … and ${rest} further directories`);
  lines.push("");
  return lines;
}

function percent(part: number, whole: number): string {
  if (whole === 0) return "100%";
  return `${((part / whole) * 100).toFixed(1)}%`;
}

/**
 * What did not fit, and what it consists of.
 *
 * This replaced a single line — `… 18768 further findings omitted` — which was
 * true, unreadable, and the only thing standing between the reader and three
 * incompatible conclusions: that the codebase is a mess of cycles, that one
 * tangle is being restated thousands of times, or that the thresholds admit
 * mostly noise. A bare five-digit number argues weakly for all three. The
 * category split settles the first two in one line each, and the size
 * histogram settles the third.
 *
 * The histogram covers every candidate rather than only the omitted ones: the
 * question being answered is what kind of pile the printed findings came off,
 * and a distribution with its top forty cut out is a worse answer to that.
 */
function omittedSection(
  input: ReportInput,
  shown: { duplication: number; typeDuplication: number; testDuplication: number; cycles: number },
): string[] {
  const printed =
    shown.duplication + shown.typeDuplication + shown.testDuplication + shown.cycles;
  const omitted = input.totalFindings - printed;
  if (omitted <= 0) return [];
  const c = input.census;
  const bareCalls = input.bareCalls ?? 0;

  const rows: [string, number, number][] = [
    ["duplication", c.duplication, shown.duplication],
    ["duplicated types", c.typeDuplication, shown.typeDuplication],
    ["duplication in tests", c.testDuplication, shown.testDuplication],
    ["module tangle", c.cycles, shown.cycles],
  ];

  const lines = [
    "## Omitted",
    "",
    `${omitted} of ${input.totalFindings} findings are not shown above.` +
      (bareCalls === 0
        ? ` They rank below the ones that are.`
        : // Truncation and suppression are different things, and saying only
          // the first makes the report contradict itself. A bare call site is
          // removed by a rule whatever it scored, and on a real fixture one
          // outranked the genuine duplication beneath it.
          ` Most rank below the ones that are. A rule removed ${bareCalls} of them` +
          ` instead, whatever they scored.`) +
      ` This is what they consist of.`,
    "",
    "| category | candidates | shown |",
    "| --- | --- | --- |",
    ...rows.map(([label, total, seen]) => `| ${label} | ${total} | ${seen} |`),
    "",
  ];

  if (input.embedGuide === true && input.budgetTokens !== undefined) {
    // An embedded guide is about 6000 tokens. Under a small budget it leaves
    // room for no findings, and an empty report reads as a clean codebase.
    const guideTokens = estimateTokens(embeddedGuide(input).join("\n"));
    lines.push(
      `The embedded guide is about ${guideTokens} tokens, and it counts against the` +
        ` budget of ${input.budgetTokens}. Raise \`--budget-tokens\`, or drop` +
        " `--embed`, to see more findings.",
      "",
    );
  }

  if (c.bands.length > 0) {
    lines.push(
      "Duplication candidates by the lines a successful extraction would remove" +
        " — the same number every finding above is ranked on:",
      "",
      "| recoverable lines | candidates |",
      "| --- | --- |",
      ...c.bands.map((b) => `| ${b.label} | ${b.count} |`),
      "",
    );
  }

  if (bareCalls > 0) {
    // Stated rather than silently dropped, for the same reason truncation
    // always is. The rule is an opinion about someone else's codebase, and a
    // reader who disagrees needs to know it ran before they can turn it off.
    const n = bareCalls;
    lines.push(
      `The ${n} rule-removed candidate${n === 1 ? " is" : "s are"} repeated calls to` +
        ` shared code rather than duplication. The whole fragment is one call, so` +
        ` nothing shorter can replace it. Re-run with \`--include-call-sites\` to` +
        ` see ${n === 1 ? "it" : "them"}.`,
      "",
    );
  }

  if (c.singleFile > 0) {
    // Down-weighted by the ranker rather than dropped (PRD §5.4), so this is
    // most of the tail and almost none of the top. Saying so is what stops the
    // totals reading as untouched work.
    //
    // "each within one file" rather than "inside a single file": the latter
    // reads as one particular file the report is coyly withholding the name
    // of, when what it states is a per-candidate property that holds across
    // thousands of different files.
    lines.push(
      `${c.singleFile} of those candidates repeat each within one file rather than` +
        ` across files — a different file for each — which is ranked down rather` +
        ` than excluded, so they fill the tail and rarely reach the report.`,
      "",
    );
  }

  return lines;
}

/**
 * `12 copies × ~34 lines · ~370 lines recoverable`.
 *
 * Lines, not the AST node count the ranker used to print. A reader cannot
 * calibrate "17 nodes" — it is 4 lines here and 11 lines two findings down —
 * and calibration is the whole question they are asking: three duplicated
 * lines are not worth a refactor and thirty are. `recoverable` states the
 * prize directly, so the reader never has to multiply anything to compare two
 * findings.
 */
function duplicationBlock(r: Ranked, maxFiles?: number): string[] {
  const c = r.cluster;
  const tag = r.tag === "source" ? "" : ` · **[${r.tag}]**`;
  return [
    // The heading carries what a reader scans for -- the id to cite and the
    // size to judge by. Level and kind go on a line beneath it rather than
    // inflating the heading past a line's width.
    //
    // The ranker's score is not printed. It is an internal sort key, the
    // report is already emitted in score order, and two of three agents asked
    // to act on a finding named it as noise -- one noting that on an all-test
    // cross-module cluster the weights multiply to 1.0, so it silently
    // reprints the recoverable-lines figure and reads as a bug.
    `### ${c.id} · ${c.occurrences.length} copies${nearCount(r)} × ~${r.linesPerCopy} lines · ` +
      `~${r.recoverableLines} lines recoverable`,
    "",
    `${c.level} · \`${profileForKind(c.kind).canonicalKind(c.kind)}\`${tag}`,
    "",
    ...contextLines(r),
    // An AST kind alone does not say whether a finding is worth acting on;
    // deciding meant opening files, and a cluster can span a hundred of them.
    ...excerptBlock(r),
    ...(new Set(r.cluster.occurrences.map((o) => o.filePath)).size > SPREAD_SUMMARY_THRESHOLD
      ? spreadLine(r)
      : []),
    ...formatOccurrences(r, maxFiles),
    ...nearBlock(r, maxFiles),
    "",
  ];
}

/**
 * Floored, so 0.996 does not print as 100%. A similarity of exactly 1 is a
 * fragment that differs only in which names are bound where, and saying so
 * keeps "100%" from reading as a copy the clustering missed.
 */
function alike(similarity: number): string {
  if (similarity === 1) return "the same shape, with names bound differently";
  return `${Math.floor(similarity * 100)}% the same shape`;
}

function nearCount(r: Ranked): string {
  const n = r.cluster.near?.length ?? 0;
  return n === 0 ? "" : ` + ${n} near`;
}

/**
 * Near copies, after the exact ones and under their own label.
 *
 * Apart, because the level and `varies` describe the exact copies alone. The
 * percentage is there because 82% and 98% call for different edits: the
 * first has a line or a field the abstraction must take as an option.
 */
function nearBlock(r: Ranked, maxFiles?: number): string[] {
  const near = r.cluster.near ?? [];
  if (near.length === 0) return [];
  const shown = maxFiles === undefined ? near : near.slice(0, maxFiles);
  const items = shown.map((o) => `- \`${o.filePath}:${o.line}\` · ${alike(o.similarity)}`);
  const hidden = near.length - shown.length;
  if (hidden > 0) items.push(`- … and ${hidden} more near copies`);
  return ["", "**near copies** (the same shape with a line or a field changed):", "", ...items];
}

/**
 * Locations named for the same-shape-elsewhere line.
 *
 * A pointer, not an inventory. One of these is usually enough — the reader is
 * being told "go look at this, it may already be the abstraction" — and the
 * count carries the rest.
 */
const MAX_ALSO_AT_NAMED = 3;

/**
 * What sits around the cluster.
 *
 * Given a report and asked whether its top finding was actionable, three
 * independent agents named the same missing fact: the finding says "here are
 * 19 identical things" and nothing about the code around them. One of those
 * clusters turned out to share a base class that already had the exact generic
 * factory methods all 19 copies reimplement -- the difference between
 * designing an abstraction and deleting overrides -- and the report knew every
 * one of them imported it.
 */
function contextLines(r: Ranked): string[] {
  const lines: string[] = [];

  if (r.fileRole !== undefined) {
    // First, because it is the fact that decides whether to read the rest. A
    // reader who sees a large copy count sitting oddly low has no way to tell a
    // deliberate weight from a ranking bug, and the two call for opposite
    // responses.
    const files = new Set(r.cluster.occurrences.map((o) => o.filePath)).size;
    // `fileRoleConvention` allows one file to declare the shape twice, so
    // "once in each" is not always true and a reader cannot see which case
    // they have. A field named for something it does not hold costs more than
    // no field, because it is believed (AGENTS.md).
    const twice = r.cluster.occurrences.length > files ? ", and twice in one of them" : "";
    lines.push(
      `- **declared once in each of ${files} \`${r.fileRole}\` files${twice}:**` +
        ` a convention of that file role, so it is ranked below duplication of the same size`,
    );
  }

  // Everything below is drawn from the cluster's surroundings, which the
  // caller resolves only for findings the report will print.
  const context = r.context;
  if (context === undefined) return lines.length === 0 ? [] : [...lines, ""];


  if (context.sharedImports.length > 0) {
    // `shim.ts` → `packages/models/Base.ts` when the copies import a re-export
    // that stands in front of the real thing. Naming only the first sent an
    // agent to a nine-line `export * from` when what it needed -- the base
    // class with the factory methods all 19 copies reimplement -- was one hop
    // further on.
    const named = context.sharedImports.map((s) =>
      s.forwardsTo === undefined ? `\`${s.path}\`` : `\`${s.path}\` → \`${s.forwardsTo}\``,
    );
    lines.push(`- **every copy imports:** ${named.join(", ")}`);
  }

  const placement = placementLine(context.placement);
  if (placement !== undefined) lines.push(placement);
  // The directory for a new file. Judged right 56 times in 56 when the copies
  // share one package, which is the only case `placementOf` sets it for.
  if (context.placement?.newFileDir !== undefined) {
    lines.push(
      `- **extract into:** a new file under \`${context.placement.newFileDir}/\`, with a name of your choosing`,
    );
  }

  // Before the near-variant links: what varies inside THIS finding decides
  // the shape of the abstraction, and the links decide its scope.
  if (r.varies !== undefined && r.varies.length > 0) {
    // Backticks on a real identifier, none on the prose fallback: `an unnamed
    // literal` reads as code that does not exist.
    const named = r.varies
      .map((v) => (/^[A-Za-z_$][\w$]*$/.test(v.label) ? `\`${v.label}\`` : v.label))
      // `≥` when every compared copy differed: the count is a floor, and a
      // bare number there reads as a measured total and inverts the reading.
      .map((label, i) => {
        const v = r.varies![i]!;
        return `${label} (${v.saturated ? "≥" : ""}${v.values})`;
      })
      .join(", ");
    lines.push(`- **varies across copies:** ${named}`);
  }

  const alsoAt = r.cluster.alsoAt ?? [];
  if (alsoAt.length > 0) {
    // The cheapest pointer the report has at code that may already BE the
    // extraction. On a real application 115 copies of a `matchMedia` stub were
    // dead code -- the identical block sat in the project's configured Vitest
    // setup file behind one extra guard -- and an agent, told only that 115
    // files were duplicated, planned to import a new helper into all 115. The
    // right move was to delete them.
    const shown = alsoAt.slice(0, MAX_ALSO_AT_NAMED);
    const rest = alsoAt.length - shown.length;
    const named = shown.map((o) => `\`${o.filePath}:${o.line}\``).join(", ");
    const more = rest > 0 ? `, and ${rest} more file${rest === 1 ? "" : "s"}` : "";
    lines.push(`- **same shape in other surroundings:** ${named}${more}`);
  }

  for (const variant of r.variants ?? []) {
    // The percentage, not just the link: 81% alike is "the same template with
    // a field added", and a reader deciding whether to fold the two together
    // needs to know which end of the range they are looking at.
    lines.push(
      `- **see also \`${variant.id}\`:** ${Math.round(variant.similarity * 100)}% the same shape,` +
        ` ${variant.copies} more cop${variant.copies === 1 ? "y" : "ies"}`,
    );
  }

  for (const near of r.coLocated ?? []) {
    // Two sentences rather than one symmetric phrasing, because the direction
    // is what the reader acts on. "Everything here is also there" sends you to
    // the bigger picture; "that is confined to a few of these files" tells you
    // one visit clears both.
    const copies = `${near.copies} cop${near.copies === 1 ? "y" : "ies"}`;
    lines.push(
      near.within
        ? `- **all ${near.files} of these files also carry \`${near.id}\`:** ${copies} there`
        : `- **\`${near.id}\` lives only in ${near.files} of these files:** ${copies} there`,
    );
  }

  const dependents = dependentsLine(r, context.dependents);
  if (dependents !== undefined) lines.push(dependents);
  lines.push("");
  return lines;
}

/**
 * How much of the codebase reaches into the cluster.
 *
 * The direct count alone was a floor presented as a total. On a real 19-file
 * cluster it read `5 files outside the cluster` — four co-located tests and an
 * `index.ts` — while 17 further files reached the cluster through that index.
 * An agent checked, could not reconcile 5 with what it found, and concluded the
 * number was a bug. It was not; it was half the sentence.
 *
 * Suppressed entirely for a test-majority cluster, where it is a constant
 * dressed as evidence: nothing imports a test file, so `nothing outside the
 * cluster` is guaranteed for all 115 members and says nothing about any of them.
 */
function dependentsLine(r: Ranked, d: Dependents): string | undefined {
  if (isTestMajority(r.cluster)) return undefined;
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  if (d.direct === 0) return `- **directly imported by:** nothing outside the cluster`;

  const barrels = d.barrels.map((b) => `\`${b}\``).join(", ");
  const hidden =
    d.throughBarrels === 0
      ? ""
      : `, and ${files(d.throughBarrels)} more through ${barrels}`;
  return `- **directly imported by:** ${files(d.direct)} outside the cluster${hidden}`;
}

/**
 * The excerpt as a fenced block, tagged with the language of the file it came
 * from.
 *
 * Fenced rather than indented: an indented code block cannot interrupt a
 * paragraph, so the four-space form was being absorbed into the location list
 * above it instead of rendering as code at all.
 */
function excerptBlock(r: Ranked): string[] {
  const excerpt = r.excerpt ?? [];
  if (excerpt.length === 0) return [];
  const firstPath = r.cluster.occurrences[0]?.filePath ?? "";
  const language = profileFor(firstPath).fenceLanguage(firstPath);
  const fence = fenceFor(excerpt);
  return [`${fence}${language}`, ...excerpt, fence, ""];
}

/**
 * A fence at least one backtick longer than the longest run inside the
 * content, per CommonMark. Source code contains template literals, and a
 * fragment holding a Markdown snippet would otherwise close its own block and
 * spill the rest of the report onto the page as prose.
 */
function fenceFor(lines: readonly string[]): string {
  let longest = 0;
  for (const line of lines) {
    for (const run of line.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * One list item per file — `` - `src/alpha.ts:4,16` `` — rather than per
 * occurrence. A reader following up on a cluster opens files, not offsets.
 *
 * A list rather than a run of space-separated paths on one line: six of these
 * paths is already several hundred characters, and Markdown renders that as a
 * single justified paragraph in which no individual location can be picked
 * out. Backticks keep the punctuation in a path from being read as emphasis.
 *
 * Every location, by default. These lists were capped at six files, which cost
 * fewer tokens and made the finding unusable: "… and 13 more files" tells an
 * agent that work remains and gives it no way to find the work, so the only
 * move left is to grep for the shape by hand — which is the job the report was
 * supposed to have already done. `maxFiles` exists for callers that would
 * rather truncate than lose a whole finding to a token budget.
 */
/**
 * Files in one finding before its location list gets a summary above it.
 *
 * Below this the list IS the summary — a reader takes in eight paths at a
 * glance. Above it they cannot, and an agent handed a 115-file list said so:
 * it wanted to know whether this was one app's convention or a cross-package
 * problem, and counting directories by hand was the only way to find out.
 */
const SPREAD_SUMMARY_THRESHOLD = 12;

/** Directories named in that summary before the rest are counted. */
const MAX_SPREAD_DIRS = 3;

/**
 * `apps/web/components/calendar ×18, apps/web/models/vitals ×19, … and 40 more
 * directories` — the shape of the location list, above the location list.
 *
 * Deliberately additive. One agent called the full file list "the finding's
 * backbone" and used every entry of it; another, holding a 115-file list,
 * wanted nine tenths of it replaced by exactly this. Both are right about
 * their own finding, so the list stays and gains a header.
 */
function spreadLine(r: Ranked): string[] {
  const counts = new Map<string, number>();
  for (const path of new Set(r.cluster.occurrences.map((o) => o.filePath))) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  if (counts.size === 0) return [];

  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]));
  const shown = ordered.slice(0, MAX_SPREAD_DIRS);
  const rest = ordered.length - shown.length;
  const named = shown.map(([dir, n]) => `\`${dir}\` ×${n}`).join(", ");
  const more = rest > 0 ? `, … and ${rest} more director${rest === 1 ? "y" : "ies"}` : "";
  return [`- **spread across ${ordered.length} director${ordered.length === 1 ? "y" : "ies"}:** ${named}${more}`];
}

function formatOccurrences(r: Ranked, maxFiles?: number): string[] {
  const byFile = new Map<string, number[]>();
  for (const o of r.cluster.occurrences) {
    const lines = byFile.get(o.filePath);
    if (lines) lines.push(o.line);
    else byFile.set(o.filePath, [o.line]);
  }
  const sorted = [...byFile.entries()].sort((a, b) => compareStrings(a[0], b[0]));
  const shown = maxFiles === undefined ? sorted : sorted.slice(0, maxFiles);
  const items = shown.map(([path, lines]) => {
    const unique = [...new Set(lines)].sort((a, b) => a - b);
    return `- \`${path}:${unique.join(",")}\``;
  });
  const hidden = sorted.length - shown.length;
  // Stated, never silent — the same rule the omitted-findings line follows.
  if (hidden > 0) items.push(`- … and ${hidden} more files`);
  return items;
}

function cycleBlock(cycle: CycleFinding): string[] {
  // A shared prefix is the one part of every module name that distinguishes
  // nothing. On a real 7-module tangle every node began `apps/mobile/`, seven
  // times over and again on both ends of 26 edges, crowding the part that
  // does distinguish. Lifted into the heading, where it is said once.
  const prefix = commonModulePrefix(cycle.modules);
  const scoped = prefix === "" ? cycle : relativize(cycle, prefix);
  const under = prefix === "" ? "" : ` under \`${prefix}\``;
  const lines = [
    `### ${cycle.id} · SCC of ${cycle.modules.length} modules${under}${runtimeLabel(cycle)}`,
    "",
  ];
  // The chart when it fits, the member list when it does not — never both, and
  // never a chart with edges left out.
  lines.push(...(mermaidCycle(scoped) ?? memberFallback(scoped)));
  lines.push(...fileCycleLines(cycle));
  // Dissolves first: they cost a find-and-replace, and a cut costs a decision.
  lines.push(...dissolveLines(scoped));
  lines.push(...cutLines(scoped));
  lines.push("");
  return lines;
}

/**
 * Longest shared directory prefix of every module in the component, with its
 * trailing slash, or `""` when there is none.
 *
 * Whole segments only. `apps/mobile` and `apps/mobile-web` share the STRING
 * `apps/mobile` and share the DIRECTORY `apps` — stripping the string would
 * leave a node named `-web/lib`.
 */
function commonModulePrefix(modules: readonly string[]): string {
  if (modules.length < 2) return "";
  // See MIN_PREFIX_SEGMENTS.
  let common = modules[0]!.split("/").slice(0, -1);
  for (const module of modules.slice(1)) {
    const segments = module.split("/");
    let i = 0;
    while (i < common.length && i < segments.length - 1 && common[i] === segments[i]) i++;
    common = common.slice(0, i);
    if (common.length === 0) return "";
  }
  return common.length < MIN_PREFIX_SEGMENTS ? "" : `${common.join("/")}/`;
}

/**
 * Path segments a shared prefix must have before it is worth lifting.
 *
 * One segment is the source root — `src/`, `app/`, `lib/` — which is short and
 * orients the reader; removing it churns the chart to save four characters.
 * Two or more is monorepo nesting, where the same `apps/mobile/` appears
 * fourteen times on a seven-node chart and is the only part of every name that
 * distinguishes nothing.
 */
const MIN_PREFIX_SEGMENTS = 2;

/** The same finding with `prefix` removed from every module name. */
function relativize(cycle: CycleFinding, prefix: string): CycleFinding {
  const strip = (m: string) => (m.startsWith(prefix) ? m.slice(prefix.length) : m);
  const edge = (e: TangleEdge) => ({ ...e, from: strip(e.from), to: strip(e.to) });
  return {
    ...cycle,
    modules: cycle.modules.map(strip),
    edges: cycle.edges.map(edge),
    dissolves: cycle.dissolves?.map(edge),
    cuts: cycle.cuts.map(edge),
    ...(cycle.move === undefined
      ? {}
      : {
          move: {
            ...cycle.move,
            owner: strip(cycle.move.owner),
            removes: cycle.move.removes.map((e) => ({ from: strip(e.from), to: strip(e.to) })),
            home: { ...cycle.move.home, file: strip(cycle.move.home.file) },
          },
        }),
  };
}

/**
 * Whether the tangle is circular in the code or only in the grouping.
 *
 * The single most decision-relevant fact about a module SCC, and it was
 * missing. Handed a 7-module tangle, an agent rebuilt the import graph at file
 * granularity and found three cycles across 417 files, every one inside a
 * single directory and none crossing a boundary the finding drew — so nothing
 * circular executes, and the "fix" the report suggested removes zero real
 * cycles. Learning that cost it a Tarjan implementation and reversed its
 * recommendation. Had the answer been forty instead of zero, the same line
 * would have made this the most urgent finding in the report.
 */
function fileCycleLines(cycle: CycleFinding): string[] {
  const fc = cycle.fileCycles;
  if (fc === undefined) return [];
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  // `a ↔ b ↔ c` when the list IS the cycle; `including a, b, c` when it is a
  // sample of one. Joining four names of a 77-file cycle with ↔ asserts a
  // four-file ring that does not exist.
  const named = (s: { largest: number; example: string[] }) => {
    const quoted = s.example.map((p) => `\`${p}\``);
    return s.example.length === s.largest
      ? `${files(s.largest)}: ${quoted.join(" ↔ ")}`
      : `${files(s.largest)}, including ${quoted.join(", ")}`;
  };

  if (fc.crossing.count > 0) {
    const verb = fc.crossing.count === 1 ? "crosses" : "cross";
    return [
      `- **file cycles:** ${fc.crossing.count} ${verb} these modules` +
        ` (largest ${named(fc.crossing)}).`,
    ];
  }

  // The whole point of the line: no file in these modules imports its way back
  // to itself across a boundary, so the SCC is a statement about directories.
  const inside =
    fc.within.count === 0
      ? ""
      : ` ${fc.within.count} cycle${fc.within.count === 1 ? "" : "s"} exist` +
        ` inside individual modules (largest ${named(fc.within)}),` +
        ` which this grouping already claims belong together.`;
  return [
    `- **file cycles:** none cross these modules, so nothing here is circular at` +
      ` runtime — the SCC is a product of grouping files into directories.${inside}`,
  ];
}

/**
 * Files named individually before an edge is summarized by count.
 *
 * A one-symbol edge is one line of one file, and printing that line is the
 * whole difference between acting on the suggestion and going to grep for it.
 * Past a few files the list stops being a location and starts being a wall.
 */
const MAX_CUT_FILES_NAMED = 3;

/**
 * Edges named as dissolvable before the rest are counted. These are the cheap
 * wins and a reader will act on all of them, but a wall of them is still a wall.
 */
const MAX_DISSOLVES_NAMED = 4;

/**
 * Edges that are routing rather than dependency, and what to repoint them at.
 *
 * Printed above the cut because it is a different kind of act: a cut is a
 * design decision, a dissolve is a find-and-replace that changes nothing. A
 * re-export is the same binding, so importing the origin directly is the same
 * program.
 */
function dissolveLines(cycle: CycleFinding): string[] {
  const dissolves = cycle.dissolves ?? [];
  if (dissolves.length === 0) return [];

  const shown = dissolves.slice(0, MAX_DISSOLVES_NAMED);
  const lines = shown.map((e) => {
    const all = e.passThrough >= e.weight;
    const how = all ? `all ${e.weight}` : `${e.passThrough} of ${e.weight}`;
    const via = `\`${e.topTarget.path}\``;
    const to = e.origin === undefined ? "elsewhere" : `\`${e.origin}\``;
    return (
      `- **dissolve \`${e.from}\` → \`${e.to}\`:** ${how} imports pass through` +
      ` ${via} to ${to}. Repointing the specifier removes the edge —` +
      ` a re-export is the same binding, so nothing changes but the path.`
    );
  });
  const rest = dissolves.length - shown.length;
  if (rest > 0) {
    lines.push(
      `- **and ${rest} further edge${rest === 1 ? "" : "s"}` +
        ` that dissolve${rest === 1 ? "s" : ""} the same way.**`,
    );
  }
  return lines;
}

/**
 * The erased-graph size, printed only when erasure changes the answer. Saying
 * "9 modules, 9 at runtime" on every ordinary tangle would be noise, and noise
 * on a heading is what stops the interesting case being noticed.
 */
function runtimeLabel(cycle: CycleFinding): string {
  const runtime = cycle.runtimeModules;
  let label = "";
  if (runtime !== undefined && runtime < cycle.modules.length) {
    // A tangle with no runtime cycle at all is the case most worth naming: it
    // is entirely conceptual, and nothing in it can fail at module-init time.
    label = runtime <= 1 ? " · nothing at runtime" : ` · ${runtime} at runtime`;
  }
  // The same rule one step further: printed only when dropping deferred
  // imports changes the answer the runtime count already gave.
  const loadTime = cycle.loadTimeModules;
  const before = runtime ?? cycle.modules.length;
  if (loadTime !== undefined && loadTime < before && before > 1) {
    label += loadTime <= 1 ? " · nothing at load time" : ` · ${loadTime} at load time`;
  }
  return label;
}

function cutLines(cycle: CycleFinding): string[] {
  if (cycle.move !== undefined) return moveLines(cycle, cycle.move);
  if (cycle.cuts.length === 0) {
    // Nothing is circular, so there is nothing to cut. Saying "no single edge
    // breaks this cycle" here would assert a cycle the line above just denied.
    if (cycle.fileCycles?.crossing.count === 0) return [];
    return [...noCutLines(cycle), ...fileGranularityHint(cycle)];
  }

  const out = cycle.cuts.map((cut) => {
    const kind = cut.typeOnly ? " type-only" : "";
    const symbols = `${cut.weight}${kind} symbol${cut.weight === 1 ? "" : "s"}`;
    const where =
      cut.files.length <= MAX_CUT_FILES_NAMED
        ? ` in ${cut.files.map((f) => `\`${f}\``).join(", ")}`
        : ` across ${cut.files.length} files`;
    return `- **suggested cut:** \`${cut.from}\` → \`${cut.to}\` — ${symbols}${where}`;
  });

  out.push(leavesLine(cycle));
  return out;
}

function noCutLines(cycle: CycleFinding): string[] {
  const best = cycle.bestRejectedResidual;
  // Two different facts, and they need different sentences. Claiming nothing
  // helps, when one edge does shrink the tangle by a module, is the kind of
  // overstatement a reader checks once and then stops trusting.
  if (best !== undefined && best < cycle.modules.length) {
    return [
      `- **no single edge is worth cutting** — the best available removes` +
        ` ${cycle.modules.length - best} of ${cycle.modules.length} modules and leaves` +
        ` the other ${best} mutually dependent.`,
    ];
  }
  return [
    `- **no single edge breaks this cycle** — all ${cycle.modules.length} modules stay` +
      ` mutually dependent whichever runtime edge you remove.`,
  ];
}

/**
 * Where to look next when a tangle of directories has no fix.
 *
 * Tangles of directories are large on big repositories, and a single edge
 * rarely leaves two thirds of one standing. The file cycles under them are
 * where a move can work, and the move search runs only on files.
 */
function fileGranularityHint(cycle: CycleFinding): string[] {
  if (cycle.movesAtFileGranularity !== true) return [];
  return [
    "- **at file granularity:** run with `--granularity file` to search the file cycles" +
      " under this tangle for declarations to move.",
  ];
}

/** What is left after every fix listed, always. */
function leavesLine(cycle: CycleFinding): string {
  // What is left, always. A cut that detaches one leaf and a cut that
  // dissolves the tangle read identically without this line.
  //
  // "all of the above" when dissolves precede it, because the residual is
  // measured after every fix listed -- a reader would otherwise attribute the
  // whole remainder to the cut alone.
  const after = (cycle.dissolves?.length ?? 0) > 0 ? " after all of the above" : "";
  return cycle.residual <= 1
    ? `- **leaves:** nothing${after} — this breaks the cycle completely.`
    : `- **leaves:**${after} ${cycle.residual} of ${cycle.modules.length} modules still` +
        ` mutually dependent.`;
}

/** Names past this many are counted, not listed. */
const MAX_MOVE_NAMES = 4;

const HOME_KIND: Record<CycleMove["home"]["kind"], string> = {
  shared: "which every user already imports",
  dependency: "which the moved code already imports",
  user: "which uses it",
  new: "a new file",
};

/**
 * The declarations to move, where to put them, and what is left.
 *
 * The home line is a suggestion, and judges rated it good 71% of the time.
 * The move itself is the stronger claim: the search checked that it breaks
 * or shrinks the tangle.
 */
function moveLines(cycle: CycleFinding, move: CycleMove): string[] {
  const list = (names: readonly string[]) =>
    names.length <= MAX_MOVE_NAMES
      ? names.map((n) => `\`${n}\``).join(", ")
      : `${names.slice(0, MAX_MOVE_NAMES).map((n) => `\`${n}\``).join(", ")} and ${names.length - MAX_MOVE_NAMES} more`;
  const helpers =
    move.helpers.length === 0
      ? ""
      : ` with ${move.helpers.length === 1 ? "its helper" : "the helpers"} ${list(move.helpers)}`;
  const lines = `${move.lines} line${move.lines === 1 ? "" : "s"}`;
  const home =
    move.home.kind === "new"
      ? `${HOME_KIND.new}, \`${move.home.file}\``
      : `\`${move.home.file}\`, ${HOME_KIND[move.home.kind]}`;
  const out = [
    `- **suggested move:** ${list(move.seeds)}${helpers} out of \`${move.owner}\` — ${lines}`,
    `- **move to:** ${home}`,
    leavesLine(cycle),
  ];
  const runtime = move.runtimeResidual;
  if (cycle.residual > 1 && runtime < cycle.residual) {
    out[2] += runtime <= 1 ? " None of them is circular at runtime." : ` ${runtime} of them stay circular at runtime.`;
  }
  return out;
}

/**
 * Modules in one SCC before its chart stops being worth drawing.
 *
 * Above this a flowchart is a hairball: nothing about which edge to cut is
 * legible, and the layout costs more tokens than the module list it replaced.
 */
const MAX_CHART_MODULES = 20;

/**
 * Edges in one SCC before its chart stops being worth drawing.
 *
 * Set by token cost, not by legibility: the reader is a model, for which the
 * chart text simply is the adjacency list, so a dense graph is harder to lay
 * out but no harder to consume. 120 edges is roughly 600 tokens — a few
 * duplication findings' worth — and it is comfortably above the 61 a real
 * 12-module tangle carried. A complete digraph on `MAX_CHART_MODULES` would be
 * 380, which is where the ceiling earns its keep.
 */
const MAX_CHART_EDGES = 120;

/**
 * The tangle as a mermaid flowchart, or `undefined` when it is too large.
 *
 * All-or-nothing on purpose. Every other list in this report truncates and says
 * so, but a partial dependency chart is not a smaller true statement — drop
 * arrows from a cycle and what remains may be acyclic, so a reader would draw
 * exactly the wrong conclusion from a picture that looks complete.
 *
 * Nodes are named by their module path wherever mermaid's grammar allows it —
 * `apps/web/lib -->|2273| apps/web/models` says what the chart means without a
 * legend. Only when some name in the component is not a legal bare identifier
 * does the whole chart fall back to slugs with the true path as a label.
 */
function mermaidCycle(cycle: CycleFinding): string[] | undefined {
  if (cycle.modules.length > MAX_CHART_MODULES) return undefined;
  if (cycle.edges.length > MAX_CHART_EDGES) return undefined;

  // Sorted for the id assignment and the declaration block, so the chart is a
  // pure function of the graph rather than of the order Tarjan returned the
  // component in (AGENTS.md §1).
  const modules = [...cycle.modules].sort(compareStrings);
  const id = nodeIds(modules);
  const cuts = new Set(
    [...cycle.cuts, ...(cycle.move?.removes ?? [])].map((c) => `${c.from} -> ${c.to}`),
  );
  const cutWord = cycle.move === undefined ? "cut" : "move";

  const edges = [...cycle.edges].sort(
    (a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to),
  );

  // A path used as its own id already reads as itself, so declaring it again
  // would be the same string twice on two lines.
  const declarations = modules.every((m) => id.get(m) === m)
    ? []
    : modules.map((m) => `  ${id.get(m)}["${mermaidLabel(m)}"]`);

  const body = [
    "flowchart LR",
    ...declarations,
    ...edges.map((e) => {
      const from = id.get(e.from);
      const to = id.get(e.to);
      // A dotted, labelled arrow for the edge `suggestCuts` verified breaks the
      // cycle: the one thing the reader is meant to do with this picture.
      const label = edgeLabel(e);
      return cuts.has(`${e.from} -> ${e.to}`)
        ? `  ${from} -. "${mermaidLabel(`${cutWord} · ${label}`)}" .-> ${to}`
        : `  ${from} -->|"${mermaidLabel(label)}"| ${to}`;
    }),
  ];

  const fence = fenceFor(body);
  return [`${fence}mermaid`, ...body, fence, ""];
}

/**
 * `148`, `12 type`, or `5 (4 type)`.
 *
 * The middle form is the whole edge erased; the third says most of it is, which
 * is where the cheap fixes are. A real 7-module tangle printed a bare `5` for an
 * edge that was four `import type` bindings plus one runtime import in a single
 * file — relocate that file and the edge disappears, but nothing on the chart
 * suggested looking. An edge with nothing erased stays bare rather than
 * carrying `(0 type)`: annotating the majority to flag the minority is noise.
 */
function edgeLabel(e: TangleEdge): string {
  if (e.typeOnly) return `${e.weight} type`;
  // A deferred import is a Python import inside a function body. It is a
  // real dependency, but it cannot fail while the module loads.
  const notes = [
    ...(e.erased > 0 ? [`${e.erased} type`] : []),
    ...((e.deferred ?? 0) > 0 ? [`${e.deferred} deferred`] : []),
  ];
  return notes.length > 0 ? `${e.weight} (${notes.join(", ")})` : `${e.weight}`;
}

/**
 * Characters mermaid accepts in a bare flowchart node id.
 *
 * Deliberately narrower than what its grammar really takes. The set was fixed
 * by running candidate names through mermaid's own parser: everything here is
 * confirmed to parse, and the characters left out (`[`, `(`, `<`, `=`, `|`,
 * `@`, space) are confirmed to break it. `[` is not hypothetical — a Next.js
 * dynamic route directory is literally `app/[id]`, so at file granularity the
 * unguarded form would emit a chart that fails to render.
 */
const SAFE_BARE_ID = /^[A-Za-z0-9/_.-]+$/;

/**
 * Words mermaid's flowchart grammar claims for itself. `end`, `graph`,
 * `subgraph`, `click`, `style`, `class`, `classDef`, `linkStyle` and
 * `flowchart` were each confirmed to fail as a bare id; `direction`, `default`,
 * `o`, `x` and `v` parsed but are listed anyway because they are meaningful in
 * link syntax (`--o`, `--x`) and the only cost of being wrong here is a slug.
 */
const MERMAID_KEYWORDS = new Set([
  "end",
  "graph",
  "subgraph",
  "flowchart",
  "click",
  "style",
  "class",
  "classdef",
  "linkstyle",
  "direction",
  "default",
  "o",
  "x",
  "v",
]);

function isSafeBareId(name: string): boolean {
  return SAFE_BARE_ID.test(name) && !MERMAID_KEYWORDS.has(name.toLowerCase());
}

/**
 * Module name -> node id.
 *
 * All-or-nothing per chart: one unsafe name puts every node in the component on
 * slugs, because a chart that named some nodes by path and others by slug would
 * read as though the two kinds of node were different kinds of thing.
 */
function nodeIds(modules: readonly string[]): Map<string, string> {
  if (modules.every(isSafeBareId)) return new Map(modules.map((m) => [m, m]));

  const ids = new Map<string, string>();
  const taken = new Set<string>();
  for (const module of modules) {
    // Legible even in the fallback: `app/[id]/page.tsx` becomes
    // `app/_id_/page.tsx`, which a reader can still match to the label.
    let slug = module.replaceAll(/[^A-Za-z0-9/_.-]/g, "_");
    if (!isSafeBareId(slug)) slug = `_${slug}`;
    // Distinct modules can slug alike (`a/b` and `a:b` both give `a_b`), and
    // two nodes sharing an id would silently merge into one, turning a cycle
    // into a self-loop. `modules` is sorted, so the suffix is deterministic.
    const base = slug;
    for (let n = 2; taken.has(slug); n++) slug = `${base}_${n}`;
    taken.add(slug);
    ids.set(module, slug);
  }
  return ids;
}

/**
 * Mermaid reads a bare `"` as the end of a label. `#quot;` is its own escape
 * for one, so a module whose name contains a quote renders instead of breaking
 * the rest of the chart.
 *
 * Applied to EVERY label, node and edge alike, because every label this report
 * emits is quoted. Measured against mermaid 11.16.1: an unquoted edge label
 * breaks the parse on any of `(`, `)`, `[`, `]`, `{`, `}`, `|` or `"`, while a
 * quoted one survives all of them and breaks only on a raw `"`. Quoting
 * unconditionally is therefore the whole rule, and it is why the `59 (4 type)`
 * form shipped broken: the label gained parentheses and nothing re-checked it
 * against a parser.
 */
function mermaidLabel(module: string): string {
  return module.replaceAll('"', "#quot;");
}

/** Members named before the rest are counted, when no chart is drawn. */
const MAX_MEMBERS_SHOWN = 8;

function memberFallback(cycle: CycleFinding): string[] {
  const shown = [...cycle.modules].sort(compareStrings).slice(0, MAX_MEMBERS_SHOWN);
  const hidden = cycle.modules.length - shown.length;
  // Joined with commas, not arrows: these are the mutually reachable modules in
  // sorted order, which is not in general an edge path, and rendering them as
  // one would assert edges that may not exist.
  const members =
    shown.map((m) => `\`${m}\``).join(", ") + (hidden > 0 ? `, … and ${hidden} more` : "");
  return [
    `- **members (${cycle.modules.length}):** ${members}`,
    `- **chart omitted:** ${cycle.modules.length} modules, ${cycle.edges.length} edges` +
      ` is past what a flowchart shows usefully`,
  ];
}

/** Homes one `do not extract into` line names before it counts the rest. */
const MAX_AVOID_NAMED = 4;

const packageName = (p: string) => (p === "" ? "the repository root package" : `\`${p}\``);

/**
 * Which copies' files must not hold the shared version, and why. See
 * `placementOf`: this names wrong homes and never suggests one, because a
 * suggested home was rated right only 55% of the time.
 */
function placementLine(p: Placement | undefined): string | undefined {
  if (p === undefined || p.avoid.length === 0) return undefined;
  // Every copy's file is behind a package boundary: one sentence about the
  // packages says more than a list of files that all fail the same way.
  const allBlocked =
    p.checked === p.files &&
    p.avoid.length === p.files &&
    p.avoid.every((a) => a.reason.kind === "package");
  if (allBlocked && p.packages.length > 1) {
    const names = p.packages.map(packageName);
    const list =
      names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
    return (
      `- **across packages:** the copies are in ${list},` +
      ` and no copy's file is in a package all the others can import.` +
      ` A shared version needs a package they all depend on`
    );
  }
  const why = (a: AvoidHome): string => {
    switch (a.reason.kind) {
      case "cycle":
        return `closes a cycle with \`${a.reason.with}\``;
      case "module-cycle":
        return `closes a cycle between modules \`${a.reason.from}\` and \`${a.reason.to}\``;
      case "package":
        return `${packageName(a.reason.from)} cannot import its package`;
    }
  };
  const shown = p.avoid.slice(0, MAX_AVOID_NAMED).map((a) => `\`${a.file}\` (${why(a)})`);
  const rest = p.avoid.length - shown.length;
  const more = rest > 0 ? `, and ${rest} more file${rest === 1 ? "" : "s"}` : "";
  const partial = p.checked < p.files ? `. Checked ${p.checked} of ${p.files} files` : "";
  return `- **do not extract into:** ${shown.join(", ")}${more}${partial}`;
}
