import type { Cluster, Level, Occurrence } from "../fingerprint/cluster.js";
import { profileFor } from "../lang/registry.js";
import { compareStrings } from "../order.js";
import type { FindingContext } from "./context.js";
import type { CoLocated, Variant } from "./variants.js";
import type { Variation } from "./variation.js";

export type Tag = "source" | "test" | "mixed";

const isTestPath = (path: string) => profileFor(path).isTestPath(path);

export interface Ranked {
  cluster: Cluster;
  score: number;
  tag: Tag;
  /** Median span of one copy, in lines. */
  linesPerCopy: number;
  /**
   * Lines a successful extraction would remove. Printed for the reader, who
   * can calibrate lines. The score measures size in nodes. See `sizeTerm`.
   */
  recoverableLines: number;
  /**
   * A few lines of the first occurrence's source. Attached after ranking, by
   * the caller that holds the file texts, and only for findings the report
   * will actually print.
   */
  excerpt?: string[];
  /**
   * What surrounds the cluster: the abstraction its copies already share, and
   * how much of the codebase reaches into it. Attached alongside the excerpt,
   * for emitted findings only.
   */
  context?: FindingContext;
  /**
   * Other emitted findings that are nearly this shape. Attached alongside the
   * excerpt, for emitted findings only.
   */
  variants?: Variant[];
  /**
   * Other emitted findings whose files nest with this one's, so that visiting
   * one finding's files reaches every copy of the other. Attached alongside
   * the excerpt, for emitted findings only. See `findCoLocated`.
   */
  coLocated?: CoLocated[];
  /**
   * What differs between the copies. Empty for an exact (L0) cluster, where
   * nothing does. Attached alongside the excerpt, for emitted findings only.
   */
  varies?: Variation[];
  /**
   * How much of the copies' field vocabulary differs, which is the difference
   * between one concept parameterized and several concepts sharing a syntax
   * template. Attached by the re-ranking pass, which has already applied
   * `driftWeight` to `score`.
   */
  fieldDrift?: { varying: number; total: number };
  /**
   * The file role every copy shares, when this cluster is one declaration per
   * file across files of one role -- `.stories.tsx`, `.config.ts`. Set by
   * `rankClusters`, which has already applied `CONVENTION_FLOOR` to `score`.
   */
  fileRole?: string;
}

/** A rational exponent, `num / den`. See `rationalPow`. */
interface Exponent {
  num: number;
  den: number;
}

// ---------------------------------------------------------------------------
// Ranking knobs
//
// Every constant that moves a duplication score lives in this block. The
// score of one cluster is
//
//   score = (copies - 1)^COUNT_EXPONENT[level] * nodes^SIZE_EXPONENT
//         * SPREAD_WEIGHT[reach]
//         * LEVEL_WEIGHT[level]
//         * test weight      TEST_FLOOR .. 1, by source share of the copies
//         * sibling weight   SIBLING_FLOOR .. 1, by distinct parent nodes
//         * CONVENTION_FLOOR when the copies are one per file of one role
//         * drift weight     FIELD_DRIFT_FLOOR .. 1, by field names that differ
//
// where `copies` is capped at MAX_COPIES_PER_FILE per file, `nodes` is the
// smallest copy's AST node count, and a shape of at most MAX_UNSCORED_LINES
// lines scores zero. The drift weight is applied later, by `reweight` in
// run.ts, to the top candidates of each section.
//
// The exponents are fractions, `{ num, den }`, because `**` with a fractional
// exponent is implementation-approximated: Bun and Node may disagree in the
// last bit of a score that is sorted and serialized. `rationalPow` computes
// them exactly instead. Any fraction works. Keep `den` small, since the cost
// grows with it.
//
// Only ratios matter. Every term multiplies. Doubling all three SPREAD_WEIGHT
// values changes no order, and neither does doubling both LEVEL_WEIGHT values.
// Scaling both exponents by one factor changes only how hard the other
// weights bite. The trade between size and count is the ratio
// COUNT_EXPONENT / SIZE_EXPONENT.
//
// Each constant's comment records how it was set and what it was measured
// against. Before moving one, re-rank real repositories and check the new
// order against judged findings. AGENTS.md section 4 describes that check.
//
// Knobs that decide what is printed rather than how it scores live in run.ts:
// RERANK_POOL, TEST_FINDINGS_SHARE, TYPE_FINDINGS_SHARE, and
// MAX_COPIES_COMPARED. Deduplication between findings is SUBSUME_OVERLAP,
// below `subsume`.
// ---------------------------------------------------------------------------

/**
 * How fast the score grows with the size of one copy, in AST nodes.
 *
 * Above 1, so one long clone outranks many short shapes. A linear score
 * ranked 50 copies of a 4-line shape above two copies of a 100-line function.
 * A short shape saves little per copy, and each copy still pays for an import
 * and a call. A long clone also drifts in more ways.
 *
 * Fitted against blind judgements of 243 candidates from two large codebases.
 * Each judge rated whether consolidating one finding was worth it, 0 to 3.
 * The linear score's top 40 had nDCG 0.48 against those ratings, and this curve
 * scores 0.73. Exponents from 1.5 to 2 and count ratios from 0.4 to 0.6 all
 * landed between 0.68 and 0.74, so the exact values are not load-bearing.
 */
const SIZE_EXPONENT: Exponent = { num: 3, den: 2 };

/**
 * How fast the score grows with the number of copies, by match level.
 *
 * Below 1, so repetition counts with diminishing returns. Lower at L1,
 * because a renamed copy needs parameters and an exact copy needs none. The
 * judges rated small L1 shapes 0.75 of 3, and half of them "leave it". They
 * rated small L0 shapes 1.27, and one in fifteen "leave it". A flat level
 * weight of 0.9 could not separate the two. A shared count exponent pushed
 * every small L0 shape out of the top 40, and the report is meant to keep
 * surfacing copy-paste.
 */
const COUNT_EXPONENT: Record<Level, Exponent> = {
  L0: { num: 9, den: 10 },
  L1: { num: 3, den: 5 },
};

/**
 * Copies at or below this many lines score zero, however often they repeat.
 *
 * Extracting a one-line shape replaces each copy with a call of the same
 * length and adds a definition, so the refactor is a strict loss. Do not
 * raise it to filter noise. AGENTS.md section 4 records why: raising
 * `--min-lines` from 4 to 10 deleted 29 of the top 40 findings and barely
 * touched the noise.
 */
const MAX_UNSCORED_LINES = 1;

/**
 * Repetitions of one shape within a single file that still count toward score.
 *
 * A shape repeated 99 times inside one file is a data table, not a missing
 * abstraction: on a real codebase a 99-copy, 21-node `PropertyAssignment` from
 * one config literal outscored an 8-copy, 109-node duplicated function spread
 * across eight route files by 12306 to 2612. Raw mass endorses the table
 * (2058 deletable nodes against 763), and no spread multiplier small enough to
 * be honest can overcome a 12x count difference -- so the count itself is
 * capped rather than the category being penalized.
 *
 * The cap binds on under 3% of candidates on every repository measured, which
 * is the point: it removes the pathology without reordering everything else.
 */
const MAX_COPIES_PER_FILE = 10;

/**
 * Multiplier by how far the copies reach. Cross-module beats cross-file beats
 * intra-file, because extracting duplication across modules also removes a
 * dependency between them.
 *
 * - `crossModule`: copies in two or more modules of the module graph, or two
 *   or more directories when no graph is given.
 * - `crossFile`: two or more files in one module.
 * - `intraFile`: every copy in one file.
 *
 * Intra-file repetition is down-weighted rather than excluded. It is 70-84%
 * of all candidates on every repository measured, so suppressing it would
 * empty the report of repeated handlers and repeated markup. These values
 * replaced 1.5 / 1.2 / 1.0, chosen from six weightings on three repositories.
 * A stronger variant scored better on a hand rubric only by deleting the
 * intra-file category: it moved an extractable repeated handler from rank 4
 * to rank 53.
 */
const SPREAD_WEIGHT = { crossModule: 2.5, crossFile: 1.4, intraFile: 0.8 } as const;

/**
 * Flat multiplier by match level. L0 copies are identical once formatting is
 * normalized; L1 copies match only after identifiers and literals are renamed.
 *
 * Nearly redundant since `COUNT_EXPONENT` became level-specific, and it now
 * moves L0 against L1 by at most 1.11x. Kept because the judged evaluation
 * that fitted the exponents ran with it in place. Removing it is a retune:
 * re-run that evaluation.
 */
const LEVEL_WEIGHT: Record<Level, number> = { L0: 1.0, L1: 0.9 };

/**
 * Weight of a cluster with no source occurrences at all. Duplication between
 * tests is frequently deliberate — parallel arrange/act/assert blocks read
 * better than a helper — so it is down-weighted rather than dropped.
 *
 * The weight runs linearly from this floor to 1 with the share of copies in
 * source files. It reorders findings within the test section. It does not
 * decide the section: `TEST_MAJORITY_SHARE` does.
 */
const TEST_FLOOR = 0.4;

/**
 * Source share at or below which a cluster belongs in the test section.
 *
 * A tie goes to the test section. A cluster half of whose copies are test
 * files is as much scaffolding as production duplication, and the point of
 * the split is that scaffolding cannot displace production work. This picks a
 * SECTION, not a weight, so it decides which list a finding competes in.
 */
const TEST_MAJORITY_SHARE = 0.5;

/**
 * How much of the score a cluster keeps when every copy is a sibling of every
 * other under one AST node.
 *
 * Such a cluster is a data literal — a config table, a code map, a list of
 * reference ranges — where the repetition IS the content and there is nothing
 * to extract. PRD §5.4 records this as the ranker's known blind spot, and
 * names exactly this signal as the fix. On the repository that motivated it,
 * ten of the top forty findings were entries of one biomarker config table.
 *
 * A weight rather than a filter, for the same reason intra-file repetition is
 * down-weighted rather than excluded: a run of sibling statements is sometimes
 * real logic that wants a loop.
 *
 * The weight runs linearly from this floor to 1 with the share of copies that
 * have a parent node of their own.
 */
const SIBLING_FLOOR = 0.2;

/**
 * How much of the score a cluster keeps when it is one declaration per file
 * across files of one role.
 *
 * Set beside `FIELD_DRIFT_FLOOR` and for the same reason: such a finding can
 * still be reported when nothing else competes, and never outranks duplication
 * that a reader could actually remove.
 */
const CONVENTION_FLOOR = 0.25;

/**
 * Weight of a cluster whose every field name differs between copies. Set so
 * such a cluster can still be reported when nothing else competes, but never
 * outranks duplication that actually consolidates.
 *
 * The weight runs linearly from 1 down to this floor with the share of field
 * names that drift. `driftWeight` computes it, and `reweight` in run.ts applies
 * it, after `rankClusters` and only to each section's top candidates.
 */
const FIELD_DRIFT_FLOOR = 0.25;

// ---------------------------------------------------------------------------

/** Share of a cluster's occurrences that are not test files, in [0, 1]. */
export function sourceShare(cluster: Cluster): number {
  const source = cluster.occurrences.filter((o) => !isTestPath(o.filePath)).length;
  return source / cluster.occurrences.length;
}

/**
 * Which of the report's two duplication sections a cluster belongs in.
 *
 * A tie goes to the test section. A cluster half of whose copies are test
 * files is as much test scaffolding as it is production duplication, and the
 * point of the split is that scaffolding cannot displace production work.
 *
 * Deliberately not keyed on `tag`. A cluster that is 95% test files and 5%
 * source is tagged `mixed`, and treating `mixed` as production is exactly how
 * 429 copies of `vi.mock` scaffolding took the top four slots of a real report.
 */
export function isTestMajority(cluster: Cluster): boolean {
  return sourceShare(cluster) <= TEST_MAJORITY_SHARE;
}

function tagOf(cluster: Cluster): Tag {
  const tests = cluster.occurrences.filter((o) => isTestPath(o.filePath)).length;
  if (tests === 0) return "source";
  if (tests === cluster.occurrences.length) return "test";
  return "mixed";
}

/**
 * Lines the extracted definition costs that the copies did not: a signature
 * and a closing brace.
 *
 * Not a ranking knob. It only adjusts the `~N lines recoverable` the report
 * prints. The score ignores it.
 */
const EXTRACTION_OVERHEAD = 2;

/**
 * The role a filename declares, as `.stories.tsx` for `Badge.stories.tsx`.
 *
 * A basename of three or more dotted parts, so a plain `.ts` is never a role:
 * `src/a.ts` and `src/b.ts` share an extension and play no common part, and
 * reading that as a role would down-weight most of the report. Lowercased with
 * `toLowerCase`, which is locale-independent, and not with
 * `toLocaleLowerCase`, which is not (AGENTS.md §1).
 */
export function fileRoleOf(path: string): string | undefined {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const parts = base.split(".");
  if (parts.length < 3) return undefined;
  return `.${parts.slice(1).join(".")}`.toLowerCase();
}

/**
 * The role shared by every file of a cluster that declares the shape once per
 * file, or `undefined` when the cluster is not that.
 *
 * Some duplication cannot be removed because a framework requires it. Storybook
 * CSF wants one `const meta` per story file. Twenty-two copies across
 * twenty-two `.stories.tsx` files are that framework's API, and deleting a copy
 * deletes a story. On a real application two such findings held production
 * slots against work that could actually be done.
 *
 * Deliberately blind to a role carried by a WHOLE basename rather than by a
 * dotted suffix, so Next.js `page.tsx` and `route.ts` are not covered. Reading
 * a bare basename as a role also makes every `types.ts` and `index.ts` in a
 * repository one role, and a measured finding over seven sibling
 * `resolver-types.ts` files -- genuine parallel implementations worth
 * consolidating -- was down-weighted by exactly that rule. Under-firing is the
 * safe direction for an opinion.
 *
 * Both halves are needed, and the occurrence count is the half that is easy to
 * leave out. A finding on the same application put a Drizzle `updatedAt` column
 * in 39 `.schema.ts` files -- one shared role suffix, 100% of them -- but 56
 * times, with seven in a single file. That shape is per TABLE, not per file, a
 * shared column helper absorbs every copy, and the role suffix alone calls it a
 * convention.
 *
 * One occurrence of slack, because a real `.stories.tsx` finding was 45 copies
 * across 44 files: one story file exports two metas. Demanding exactly one per
 * file misses it, and it is the same convention. The slack stays at one however
 * large the cluster grows, so it never becomes a loophole.
 *
 * Two files at least, because below that there is no "across files of one
 * role" to report. Two copies inside ONE `.stories.tsx` file pass the
 * occurrence test -- `files + 1` is 2 -- and the sentence the report prints
 * about them would be false. Intra-file repetition is already ranked down by
 * `siblingWeight` and by `spread`.
 *
 * No floor above two. Two files sharing a role is weak evidence of a
 * convention, and this is a weight rather than an exclusion for exactly that
 * reason -- a cluster it is wrong about can still be reported when nothing
 * better competes.
 */
export function fileRoleConvention(cluster: Cluster): string | undefined {
  const perFile = new Set<string>();
  for (const o of cluster.occurrences) perFile.add(o.filePath);
  if (perFile.size < 2) return undefined;
  if (cluster.occurrences.length > perFile.size + 1) return undefined;

  let role: string | undefined;
  for (const path of perFile) {
    const found = fileRoleOf(path);
    if (found === undefined) return undefined;
    if (role === undefined) role = found;
    else if (found !== role) return undefined;
  }
  return role;
}

export interface RankOptions {
  /**
   * Rank a shape declared once per file across files of one role below
   * duplication of the same size. On by default; `--no-file-conventions` turns
   * this one opinion off and leaves every other in force (AGENTS.md §4b).
   */
  fileConventions?: boolean;
}

/**
 * Ranking is the product. We surface perhaps 40 of ~500 candidates, so the
 * ordering matters far more than detection breadth. See PRD §1.1 / §5.4.
 */
export function rankClusters(
  clusters: readonly Cluster[],
  moduleOf?: Record<string, string>,
  opts: RankOptions = {},
): Ranked[] {
  return clusters
    .map((cluster) => {
      const tag = tagOf(cluster);
      // Exact copies only. Near copies were counted here at first. Judges
      // compared each finding that entered the top 40 because of them with
      // the finding it pushed out, on two repositories, and preferred the
      // entrant 5 times in 10. Several entrants were example scripts lifted
      // by their near copies. So near copies are shown, not scored.
      const files = new Set(cluster.occurrences.map((o) => o.filePath));
      // Prefer real module membership when the caller has a module graph;
      // fall back to the containing directory. PRD §5.4 weights cross-module
      // duplication highest because extracting it removes a real dependency.
      const groups = new Set(
        cluster.occurrences.map(
          (o) => moduleOf?.[o.filePath] ?? o.filePath.split("/").slice(0, -1).join("/"),
        ),
      );

      const spread =
        groups.size > 1
          ? SPREAD_WEIGHT.crossModule
          : files.size > 1
            ? SPREAD_WEIGHT.crossFile
            : SPREAD_WEIGHT.intraFile;
      // All-test duplication is often legitimate, and duplication that reaches
      // into production code is the case PRD §2.7 wants surfaced. Weight moves
      // continuously with the source share rather than switching on the tag:
      // exempting every `[mixed]` cluster let 429 copies of `vi.mock`
      // scaffolding take full weight because a couple of source files happened
      // to share the shape, and the top four findings of a real application
      // were all test setup. A cluster that is 95% test files is a test
      // cluster whatever its tag says.
      const testWeight = TEST_FLOOR + (1 - TEST_FLOOR) * sourceShare(cluster);

      const copies = Math.min(
        cluster.occurrences.length,
        MAX_COPIES_PER_FILE * files.size,
      );

      // The median, not the mean: one outsized member of an L1 cluster should
      // not speak for the rest, and the report quotes this number as "~N
      // lines" for every copy.
      const linesPerCopy = median(
        cluster.occurrences.map((o) => o.endLine - o.line + 1),
      );

      // Lines that actually disappear. Each copy collapses to a one-line call,
      // so a copy is worth `linesPerCopy - 1`, and the surviving definition
      // costs its own body plus a signature. The report prints this. It does
      // not rank by it: see `sizeTerm`.
      const recoverableLines = Math.max(
        0,
        (copies - 1) * (linesPerCopy - 1) - EXTRACTION_OVERHEAD,
      );

      // Never for a test-majority cluster. `.test.ts` is a role suffix like any
      // other, and one `vi.mock` block per test file passes every condition --
      // but that is not a framework mandate, it is scaffolding a setup file can
      // absorb, and it was a real finding worth 383 lines. Test duplication is
      // held out of production slots by a SECTION (AGENTS.md §4); stacking a
      // weight on top of the section re-penalizes it for being a test, and
      // reorders the test section itself on a rule that does not apply there.
      const fileRole =
        opts.fileConventions === false || isTestMajority(cluster)
          ? undefined
          : fileRoleConvention(cluster);

      const score =
        sizeTerm(cluster, copies, linesPerCopy) *
        spread *
        LEVEL_WEIGHT[cluster.level] *
        testWeight *
        siblingWeight(cluster) *
        (fileRole === undefined ? 1 : CONVENTION_FLOOR);

      return {
        cluster,
        score,
        tag,
        linesPerCopy,
        recoverableLines,
        ...(fileRole === undefined ? {} : { fileRole }),
      };
    })
    .sort((a, b) => b.score - a.score || compareStrings(a.cluster.id, b.cluster.id));
}

/**
 * The part of the score that depends on how big the duplication is.
 *
 * Size is in AST nodes, the cluster's smallest copy. Lines depend on
 * formatting, and a dense 4-line block can hold 40 nodes. Ranking on nodes
 * alone scored no better than lines: dense small shapes rose with it. The
 * gain came from the exponents. Lines still decide one thing. A one-line
 * shape scores zero however often it repeats, because the call that replaces
 * each copy is itself a line.
 *
 * Size and count no longer trade one for one. The previous score was
 * `(copies - 1) x (lines - 1)`, which counted lines removed and ignored what
 * the shared version adds back. Before that, count entered twice, and 25
 * copies of a 4-line block outscored a 22-line function duplicated across two
 * packages by 8.5x.
 */
function sizeTerm(cluster: Cluster, copies: number, linesPerCopy: number): number {
  if (linesPerCopy <= MAX_UNSCORED_LINES) return 0;
  return (
    power(copies - 1, COUNT_EXPONENT[cluster.level]) *
    power(cluster.nodeCount, SIZE_EXPONENT)
  );
}

function power(x: number, e: Exponent): number {
  return rationalPow(x, e.num, e.den);
}

/** Bits of fraction `rationalPow` keeps. A score is a sort key, not a measurement. */
const POWER_FRACTION_BITS = 32n;

/**
 * `x^(num/den)` for a non-negative integer `x`, truncated to a multiple of
 * 2^-32, and the same on every JavaScript engine.
 *
 * `x ** 0.9` is not. ECMAScript leaves fractional powers
 * implementation-approximated, so Bun and Node can return neighbouring
 * doubles for one input. A score is sorted and written to the JSON sidecar,
 * so one differing bit breaks the byte-identical report (AGENTS.md section 1).
 *
 * This uses only exact operations. It takes the integer `den`-th root of
 * `x^num * 2^(32 * den)` in BigInt arithmetic, which gives
 * `floor(x^(num/den) * 2^32)`. Converting that BigInt to a Number and
 * dividing by a power of two are both exactly specified.
 */
export function rationalPow(x: number, num: number, den: number): number {
  if (!Number.isInteger(x) || x < 0) throw new RangeError(`rationalPow needs a non-negative integer, got ${x}`);
  const k = BigInt(den);
  const scaled = BigInt(x) ** BigInt(num) << (POWER_FRACTION_BITS * k);
  return Number(integerRoot(scaled, k)) / 2 ** Number(POWER_FRACTION_BITS);
}

/**
 * `floor(n^(1/k))`, by Newton's method from a power of two above the root.
 *
 * Started above the root, the integer iteration falls monotonically to the
 * floor of the root and then stops falling, so the loop needs no tolerance.
 */
function integerRoot(n: bigint, k: bigint): bigint {
  if (n < 2n) return n;
  const bits = BigInt(n.toString(2).length);
  let x = 1n << ((bits + k - 1n) / k);
  for (;;) {
    const y = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (y >= x) return x;
    x = y;
  }
}

/**
 * Down-weight by how completely the copies are siblings of one another.
 *
 * `distinctParents / copies` is 1 when every copy hangs off a different node
 * — scattered code, the case worth reporting — and approaches 0 when they are
 * all entries of one literal. Keyed on the parent NODE rather than on the
 * file: two repeated handlers in one module are not a data table, and keying
 * on the file would sweep up every legitimate intra-file repetition, which is
 * 70-84% of all candidates.
 */
function siblingWeight(cluster: Cluster): number {
  const parents = new Set(cluster.occurrences.map((o) => `${o.filePath}\u0000${o.parentId}`));
  const scattered = parents.size / cluster.occurrences.length;
  return SIBLING_FLOOR + (1 - SIBLING_FLOOR) * scattered;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  // Lower median on even counts, so the result is always an observed span and
  // never a half-line the reader cannot find in the source.
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

/**
 * Weight a cluster keeps given how much of its field vocabulary drifts.
 *
 * Copy count measures how MUCH is duplicated; it says nothing about whether
 * merging the copies leaves the code better. Two L1 clusters on a real
 * application had almost no exactly-identical members and opposite verdicts:
 *
 * - 19 observation classes differing only in the strings `loincCode`, `unit`
 *   and `junctionKey` hold. Same fields, different values -- one concept with a
 *   parameter list. Two agents judged it worth doing, ~2200 lines.
 * - 193 three-field projections spanning 89 key-sets, 62 appearing exactly
 *   once. Different fields -- different objects that share a syntax template,
 *   and the only abstraction available is a generic `pick` nothing can ever
 *   benefit from. Two agents declined to do it, independently.
 *
 * Graded by the share of field names that drift rather than switched on any
 * drift at all: one renamed key among ten is a near-copy, ten among ten is ten
 * different objects. A weight and not a filter, for the same reason intra-file
 * repetition is down-weighted rather than excluded -- a drifting key sometimes
 * IS the thing to parameterize.
 */
export function driftWeight(drift: { varying: number; total: number }): number {
  if (drift.total === 0) return 1;
  const share = drift.varying / drift.total;
  return 1 - (1 - FIELD_DRIFT_FLOOR) * share;
}

/**
 * Drop a cluster when a larger one covers the same occurrences -- a fragment
 * and its parent are the same finding at two granularities, and each duplicate
 * costs a report slot. A budget optimization, not a correctness fix (PRD §5.4).
 */
export function subsume(clusters: readonly Cluster[]): Cluster[] {
  const sorted = [...clusters].sort(
    (a, b) => b.nodeCount - a.nodeCount || compareStrings(a.id, b.id),
  );
  // What survives, each paired with its occurrences grouped by file so a
  // containment test reads only the occurrences that could possibly match.
  const kept: KeptEntry[] = [];
  // file -> the kept clusters holding an occurrence in it, by index into
  // `kept` and therefore ascending. This is what stops the scan below being
  // quadratic; `containerOf` explains why it is also exhaustive.
  const holders = new Map<string, number[]>();
  // Occurrences of a dropped child that lie outside every occurrence of the
  // parent that swallowed it. Collected rather than discarded: they are the
  // same shape in different surroundings, which is the one place the report
  // can cheaply point at code that may already be the extraction.
  const elsewhere = new Map<string, Occurrence[]>();
  for (const candidate of sorted) {
    const container = containerOf(candidate, kept, holders);
    if (container === undefined) {
      const byFile = groupByFile(candidate.occurrences);
      const index = kept.push({ cluster: candidate, byFile }) - 1;
      for (const file of byFile.keys()) {
        const prior = holders.get(file);
        if (prior) prior.push(index);
        else holders.set(file, [index]);
      }
      continue;
    }
    const parent = container.cluster;
    // Only when the child matched at the SAME level. Containment deliberately
    // lets an L0 parent swallow an L1 child -- the coarser match subsumes the
    // finer one, which is right for deduplication. It is wrong here, because
    // this field is printed under a heading a reader interprets at the
    // FINDING's level: an L0 cluster of `{ info: vi.fn(), warn: vi.fn(), … }`
    // pointed at two Zod schemas that match it only at L1, where "four keys
    // whose values are calls" is a template shared by every four-field object
    // in TypeScript. An agent spent three tool calls disproving a bug before
    // it could trust the rest of the block.
    const outside =
      candidate.level === parent.level
        ? candidate.occurrences.filter((c) => !covers(container.byFile, c))
        : [];
    if (outside.length > 0) {
      const prior = elsewhere.get(parent.id);
      if (prior) prior.push(...outside);
      else elsewhere.set(parent.id, [...outside]);
    }
  }
  return kept.map(({ cluster: c }) => {
    const outside = elsewhere.get(c.id);
    if (outside === undefined) return c;
    // One entry per file: the reader opens files, and a shape nested
    // differently in twenty places in one file is still one place to look.
    const byFile = new Map<string, Occurrence>();
    for (const o of outside) {
      const prior = byFile.get(o.filePath);
      if (prior === undefined || o.line < prior.line) byFile.set(o.filePath, o);
    }
    return {
      ...c,
      // Shallowest path first. Only a few of these get named, and the one
      // worth naming is the one that might already BE the extraction -- which
      // lives higher in the tree than the copies do, because that is what
      // being shared means. Alphabetical order buried a project's Vitest setup
      // file under twenty test files nested six directories deeper.
      alsoAt: [...byFile.values()].sort(
        (a, b) =>
          depth(a.filePath) - depth(b.filePath) ||
          compareStrings(a.filePath, b.filePath) ||
          a.line - b.line,
      ),
    };
  });
}

function depth(path: string): number {
  let n = 0;
  for (const c of path) if (c === "/") n += 1;
  return n;
}

/** A kept cluster and its occurrences grouped by file, built once when kept. */
interface KeptEntry {
  cluster: Cluster;
  byFile: Map<string, Occurrence[]>;
}

function groupByFile(occurrences: readonly Occurrence[]): Map<string, Occurrence[]> {
  const byFile = new Map<string, Occurrence[]>();
  for (const o of occurrences) {
    const prior = byFile.get(o.filePath);
    if (prior) prior.push(o);
    else byFile.set(o.filePath, [o]);
  }
  return byFile;
}

/** Whether any of `byFile`'s occurrences spans `child` in `child`'s own file. */
function covers(byFile: ReadonlyMap<string, Occurrence[]>, child: Occurrence): boolean {
  const here = byFile.get(child.filePath);
  if (here === undefined) return false;
  return here.some((p) => p.start <= child.start && p.end >= child.end);
}

/**
 * The most occurrences a containing cluster may miss and still contain.
 *
 * Derived by applying the same comparison `containsChild` makes rather than by
 * rearranging it: `1 - SUBSUME_OVERLAP` is not exact in binary, so
 * `floor((1 - 0.8) * 10)` is 1 where the comparison it makes admits 2.
 * A bound one short of the truth makes the index below miss real parents,
 * which prints the same finding twice.
 */
function missableBy(copies: number): number {
  let missable = 0;
  while (missable < copies && (copies - (missable + 1)) / copies >= SUBSUME_OVERLAP) {
    missable += 1;
  }
  return missable;
}

/**
 * The first kept cluster -- in kept order, which is the ranked order the
 * report reads -- that contains `child`, or undefined.
 *
 * Exhaustive despite looking at a handful of files: a container may miss at
 * most `missableBy(n)` of the child's occurrences, so among any
 * `missableBy(n) + 1` of them at least one sits INSIDE the container, and the
 * container therefore holds an occurrence in that one's file. Probing the
 * first few occurrences' files reaches every cluster that could match --
 * including, crucially, when the child's leading occurrences are the ones
 * outside, which is the case a probe of only the first file gets wrong.
 */
function containerOf(
  child: Cluster,
  kept: readonly KeptEntry[],
  holders: ReadonlyMap<string, number[]>,
): KeptEntry | undefined {
  const probes = Math.min(missableBy(child.occurrences.length) + 1, child.occurrences.length);
  let candidates = holders.get(child.occurrences[0]?.filePath ?? "");
  if (probes > 1) {
    // Ascending and deduplicated, because the first match in kept order is
    // part of the answer: it decides which finding carries `alsoAt`.
    const union = new Set<number>();
    for (let i = 0; i < probes; i++) {
      const file = child.occurrences[i]?.filePath;
      if (file === undefined) continue;
      for (const index of holders.get(file) ?? []) union.add(index);
    }
    candidates = [...union].sort((a, b) => a - b);
  }
  for (const index of candidates ?? []) {
    const entry = kept[index];
    if (entry !== undefined && containsChild(entry, child)) return entry;
  }
  return undefined;
}

/**
 * Share of a candidate's occurrences that must sit inside the kept cluster
 * before the two count as one finding at two granularities.
 *
 * Exact equality — the original rule — is too strict to catch the case that
 * actually costs slots. One repeated test-setup block took seven of the top
 * eleven on a real application: a `Block` of 120 copies, the
 * `ExpressionStatement` inside it at 135, the enclosing `IfStatement` at 115,
 * plus L1 variants of each. A handful of sites have one extra statement, so no
 * two counts matched and nothing subsumed anything.
 *
 * Below 1.0 this necessarily discards a little: a child with a few occurrences
 * outside the parent loses those sites. That is the right trade under a budget
 * two orders of magnitude smaller than the candidate pool — the alternative
 * spent six slots restating one finding — but it is why the bar is high rather
 * than a simple majority.
 */
const SUBSUME_OVERLAP = 0.8;

/**
 * Whether a nested cluster at `inner`'s level restates one at `outer`'s, or
 * says something the outer one does not.
 *
 * The relation is deliberately asymmetric, because the two nestings mean
 * opposite things:
 *
 * - **Exact outside, fuzzy inside** (L0 containing L1) is one finding twice. A
 *   real report spent two of a section's five slots on an L0 `IfStatement` of
 *   115 copies and, at the same file and the same line, the L1 `Block` of 121
 *   that is its body with the guard normalized away. Nothing is learned from
 *   the second entry that the first did not already say.
 * - **Fuzzy outside, exact inside** (L1 containing L0) is two findings. In the
 *   sample fixture an L1 cluster unites three structurally identical functions
 *   while the L0 cluster inside it covers the two that match byte for byte,
 *   and those support different refactors -- the exact pair is trivially
 *   extractable, the fuzzy triple needs the differences reconciled first.
 *
 * Collapsing both directions deletes the second case; collapsing neither -- the
 * original rule -- pays for the first.
 */
function levelsCollapse(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  return outer === "L0" && inner === "L1";
}

function containsChild(parent: KeptEntry, child: Cluster): boolean {
  if (!levelsCollapse(parent.cluster.level, child.level)) return false;
  const copies = child.occurrences.length;
  const missable = missableBy(copies);
  // Directional: `child`'s occurrences must sit inside `parent`'s, so a small
  // fragment can never swallow the larger one it is nested in, whatever the
  // iteration order.
  let inside = 0;
  let missed = 0;
  for (const c of child.occurrences) {
    if (covers(parent.byFile, c)) inside += 1;
    else {
      missed += 1;
      if (missed > missable) return false; // cannot reach the floor
    }
  }
  return inside / copies >= SUBSUME_OVERLAP;
}
