# Lean 4 Support: Feasibility and Design

**Goal:** Decide whether thicket can analyze Lean 4 projects, and how.

**Status:** Investigation. All three measurements are done. Nothing here is
approved for building.

**Read first:** `docs/plans/2026-10-01-multi-language.md`. This note uses its
frontend and profile split, and its decisions D1 to D11. AGENTS.md §1, §3, §4,
§5 and §7 apply in full.

**Evidence:** The scripts and the judged data are in `prototypes/lean/`.
Measurements ran on Mathlib at `f3b3c8d` (2026-12-06, Lean `v4.37.0-rc2`) and
Batteries at `647da92` (2026-12-04). Both are public.

---

## 1. Summary

| Question | Answer |
|---|---|
| Can a tree-sitter grammar parse Lean? | No. It parses 0.7% of Mathlib files without error. 74% of bytes fall inside error nodes. |
| Is repeated proof code worth reporting? | Yes, moderately. Blind judges rated 21 of the top 40 groups worth consolidating. The mean rating was 1.45 of 3. |
| Does the module graph carry over? | Partly. Lean forbids file-level import cycles. Directory grouping yields one tangle of 949 of 1215 Mathlib directories. |
| Which parser should a frontend use? | Lean itself. The elaborator is also the only source of the local-versus-global split that L1 needs. |
| What does an elaborating frontend cost? | 2.6 s per Mathlib file at the median, 3.1 s on average. Loading imports is 59% of that. All of Mathlib would take about 3 hours on 4 cores. |
| Does real syntax change the findings? | Slightly. 37 of the 40 judged groups survive. Real syntax finds groups the text scan cannot see, but judges rated those lower: 0.80 of 3. |
| Is the output deterministic? | Yes. Ten files dumped twice gave byte-identical output once timing was removed. |

The recommendation: build the frontend only if thicket can afford one `lake
build` per loop iteration. Section 6.5 explains why that, not elaboration, is
the real cost.

---

## 2. Why Lean is different

### 2.1 Syntax is defined by the code being parsed

Lean lets any file add syntax with `notation`, `syntax`, `macro` and `elab`.
The parser stores those rules in the environment. A file's imports supply the
environment. So a file cannot be parsed correctly until its imports are loaded.

Mathlib depends on this heavily. `Type*` and `∑ i ∈ s, f i` are Mathlib
notation. They are not core Lean.

### 2.2 Imports are acyclic and transitive

Lean rejects an import cycle between files. Before the module system, every
import was also a re-export: importing `A` brought in everything `A` imported.

The module system changes that. It arrived as experimental in Lean 4.22.
`public import` re-exports. A plain `import` inside a `module` file does not.
`meta import` makes code available to metaprograms at elaboration time.

### 2.3 A proof can be replaced by any other proof

Lean treats two proofs of one statement as interchangeable. So a refactor that
still compiles is correct. The agent loop gets a complete checker for free.
TypeScript has nothing that strong.

---

## 3. Measurement 1: tree-sitter coverage

**Question:** Is an approximate parser good enough for fragment extraction?

**Method:** `prototypes/lean/errscan.c` parses every file with the
`wvhulle/tree-sitter-lean` grammar (version 0.2.2, ABI 15). It reports the
bytes covered by `ERROR` nodes and the count of `MISSING` nodes. The grammar
predates the module system. So `demodule.py` first rewrites `module`,
`public import` and `@[expose] public section` into older syntax. That gap is
fixable and should not count against the grammar.

**Results:**

| Corpus | Files | Parsed without error | Bytes inside error nodes | Median file |
|---|---|---|---|---|
| Mathlib, as written | 8754 | 53 (0.6%) | 73.7% | 53.0% |
| Mathlib, module syntax rewritten | 8754 | 65 (0.7%) | 73.7% | 52.9% |
| Batteries, module syntax rewritten | 199 | 46 (23.1%) | 36.1% | 4.1% |

Rewriting the module syntax changed almost nothing. The first error in each file
sits early. In a sample of 300 files it was most often a block comment (116) or a `variable` line (78). Errors then
cascade: one failure takes the rest of the declaration, and often the file.

Minimal probes isolate the causes:

- `variable {R : Type*}` fails. `Type*` is Mathlib notation.
- `variable {R : Type u}` parses.
- `(∑ i ∈ s, i)` fails. Big-operator notation is Mathlib notation.

Batteries uses little custom notation, and still fails on core syntax:
`| 0 | 1 => rfl`, `termination_by`, and structure updates with `..`.

**Conclusion:** tree-sitter is ruled out for Lean. An error node does not fail
loudly. It hashes as a shape. Two unrelated declarations that both fail at
`Type*` would match. This is the silent-wrong-output class AGENTS.md §3 exists
to prevent.

---

## 4. Measurement 3: is repeated proof code worth consolidating?

**Question:** Do repeated tactic blocks make worthwhile findings? Would a judge
act on the top of a thicket-style ranking?

### 4.1 Method

`prototypes/lean/tactic_dups.py` finds candidates with no parser:

1. **Fragments.** A fragment is the indented run after a line ending in `by`,
   or after a `·` bullet. It needs at least two lines and 15 tokens.
2. **L0.** Fragments match when their whitespace-normalized token streams match.
3. **L1.** Local-looking names are α-renamed: `h…`, `this`, and single letters
   with subscripts or primes. Lemma names are kept. This approximates the
   elaborator's local-versus-global split (§5.2).
4. **Score.** `tokens^1.5 × (copies − 1)^k`, with `k` 0.9 at L0 and 0.6 at L1.
   This mirrors `src/report/rank.ts`, with tokens in place of AST nodes.
5. **Subsume.** A group is dropped when every copy sits inside a copy of a
   higher-ranked group.

The scan found 649 L0 groups and 139 L1-only groups across 8754 files.
Subsumption left 752. One of the top 41 was a scanner artifact: a docstring line
that ended in the word "by". It was dropped, leaving 40.

Four blind judges rated ten groups each. Each judge played an experienced
Mathlib reviewer. Each read the cited code and its context, and rated it on
the 0–3 scale the TypeScript judgments used. Each judge also named the
refactor. The judges saw no scores and no hypothesis.

### 4.2 Results

| Slice | Groups | Mean rating |
|---|---|---|
| All | 40 | 1.45 |
| L0 | 33 | 1.42 |
| L1 | 7 | 1.57 |
| Copies in one declaration | 6 | 1.83 |
| Copies in different files | 8 | 1.12 |
| Dual pairs (op/unop, upper/lower, inl/inr) | 8 | 1.00 |
| `coe_injective` boilerplate | 3 | 0.67 |

The ratings were 1 group at 3, 20 at 2, 15 at 1 and 4 at 0. So 21 of 40 rated
2 or higher. Of those 21, 18 named "extract a lemma" as the refactor.

For comparison, the TypeScript judgments rated small L0 shapes 1.27 and small
L1 shapes 0.75 (AGENTS.md §4). The Lean top 40 compares well. The comparison is
loose: one judge per group, and a text scanner rather than thicket.

### 4.3 What the judgments say

- **The missing lemma is the common finding.** The one group rated 3 is a
  `Real.smul_max` fact proved locally in three files. The judge noted that the
  local `have` naming hack shows the lemma is missing from the library.
- **Copies in one declaration need a different suggestion.** Six groups were two
  branches of one proof. Five of them rated 2. The fix is one `have` hoisted
  above the case split. thicket has no such suggestion today. It would print
  these as ordinary findings.
- **Dual pairs are mostly intended.** Mathlib states parallel APIs on purpose:
  `op`/`unop`, upper and lower sets, Jacobian and projective coordinates. It
  already generates some of them with `@[to_dual]` and `@[to_additive]`. A
  profile rule could discount them. Plan D9's policy applies: measure first.
- **The commonest shape is an idiom, and count-based ranking lifts it.** The two
  groups with the most copies, 9 and 13, are the `obtain ⟨⟨_, _⟩, _⟩ := f`
  step of `coe_injective` proofs. Judges rated them 0 and 1. This is the Lean
  version of Go's `if err != nil`. It is a filter candidate under D9.
- **Most duplication stays in one file.** 32 of the 40 groups do. Mathlib
  review catches copies across files more often than copies within one.

---

## 5. Design

### 5.1 The frontend runs Lean

The frontend is a small Lean program. It elaborates each file with the
project's own toolchain and writes JSON. For each file it writes:

- The syntax tree: each node's `SyntaxNodeKind`, byte range and children.
- For each identifier, whether it resolved to a local or to a global constant,
  and which constant.
- Each declaration's name, kind, range and statement.
- The header imports, with `public` and `meta` flags.

The frontend must elaborate with the package's own Lean options. Section 6.4
shows what happens when it does not.

Two delivery options, both version-matched by construction:

- **A Lake dependency.** The user adds a `thicket-lean` package to their
  lakefile, and thicket runs `lake exe thicket-dump`. Lake builds it with the
  project's toolchain. `jixia` shows the cost of the alternative: it must be
  built with the exact Lean version of the code it reads.
- **The Lean REPL.** thicket sends commands to `repl` and reads info trees. It
  saves a package, but it means more round trips.

### 5.2 The profile answers

| Member | Lean answer |
|---|---|
| `kindName` | The `SyntaxNodeKind` with a `lean.` prefix, such as `lean.Lean.Parser.Tactic.simp`. |
| `isIdentifier` | An `ident` that resolved to a local. A global constant keeps its name at L1, so `rw [mul_comm]` never matches `rw [add_comm]`. |
| `isLiteral` | `num`, `scientific`, `str` and `char` atoms. |
| `isIgnored` | Comments, docstrings, `set_option` and `#adaptation_note`. |
| `isTypeKind` | `structure`, `class` and `inductive`. A theorem statement is a candidate too (§7). |
| `nameHolders` | Structure-instance fields (`toFun := …`) and `where` fields. |
| `nearExcluded` | Open. Measure on judged near copies. |
| `callSites` | Application nodes. A proof that is one `exact f h` is correct reuse already. |
| `isTestPath` | A `test/`, `tests/` or `MathlibTest/` directory. Lean has no test filename convention. |
| `fenceLanguage` | `lean`. |

The `isIdentifier` row is why this frontend must elaborate. The text scanner in
§4 guessed locals from their spelling. Section 6.2 measures the guess: it was
wrong on 11% of identifiers in the judged blocks.

Two details of the identifier rule came from the dumps:

- **A dotted name takes its verdict from its head.** The elaborator records
  `ν` in `ν.singularPart` alone. So L1 renames the head and keeps the field.
- **Field projections and case tags get no verdict.** `.mp` and `| zero` are
  names, not values. They stay verbatim at both levels.

### 5.3 The module graph

Imports come from the file header. The header grammar is fixed, so this part
needs no Lean toolchain. `prototypes/lean/lean_imports.py` reads it.

| Corpus | Files | Internal edges | File-level cycles |
|---|---|---|---|
| Mathlib | 8754 | 24055 | 0 |
| Batteries | 199 | 224 | 0 |

Mathlib is fully on the module system: 8633 of 8754 files declare `module`. Its
imports are 19657 `public`, 4343 private, 697 `public meta` and 35 private
`meta`.

Grouping files by directory produces tangles in Mathlib:

| Grouping | Modules | Tangles | Largest |
|---|---|---|---|
| Depth 2 | 33 | 1 | 29 |
| Depth 3 | 1447 | 3 | 996 |
| Depth 4 | 6247 | 16 | 3047 |
| Each directory (`--granularity dir`) | 1215 | 4 | 949 |

Batteries has one tangle of 8 of 10 modules at depth 2, and none below.

So the tangle section applies to Lean at directory granularity, and only there.
A 949-directory tangle is too large to act on whole. Whether the cut search can
break it was not measured. Files directly under `Mathlib/`, such as
`Mathlib/Tactic.lean`, import whole subtrees. Such umbrella files may be what
glues the tangle together. That is the barrel case AGENTS.md §4 handles with
dissolves. A `public import` is a forward, so dissolves map onto it.

Plan D6 applies as well. With no file-level cycles, propagation cost and the
most depended-on files are the coupling measures. Mathlib already tracks this
with `shake` and `#min_imports`. Finding which imported declarations a file uses
needs the elaborator's constant references from §5.1.

The open question is the edge split. TypeScript splits edges into runtime and
type-only. Lean has public and private imports, and `meta` imports, which serve
metaprograms. Which split matters to a reader is unknown.

### 5.4 Determinism and the cache

- **The toolchain joins the config hash.** The project pins it in
  `lean-toolchain`. Hash that file and `lake-manifest.json`. This replaces D5's
  "no toolchain is an input" for Lean. The pin keeps the report a pure function
  of the checked-in tree.
- **A file's cache key covers its imports.** A file's parse depends on the
  notation its imports define. So the key must include the content hashes of
  every file it imports, directly or not. The header scan computes that closure
  cheaply. A key on the file alone would let the warm path change the answer
  (AGENTS.md §5).

### 5.5 Distribution

thicket cannot ship a Lean toolchain. Each project pins its own, and elan
installs it. So the Lean frontend depends on the user's environment, unlike
tsgo, which ships beside the binary (AGENTS.md §7). The frontend also needs the
project built, or its build cache fetched. For Mathlib that is
`lake exe cache get`.

---

## 6. Measurement 2: an elaborating frontend

**Question:** What does a frontend that runs Lean cost, and does its output
change the findings?

**Method:** `prototypes/lean/Dump.lean` is the frontend sketched in §5.1. It
loads a file's imports, elaborates the file, and writes the syntax tree and
each identifier's verdict as JSON. It runs under `lake env lean --run`, with
Mathlib's prebuilt cache in place. It elaborates one command at a time, so
per-file times are single-threaded.

The sample is 200 Mathlib files, ordered by the SHA-1 of their path
(`prototypes/lean/sample-200.txt`). The run also dumped the 54 files holding
the judged groups, for 254 in all. `analyze_dumps.py` reads the output.

### 6.1 Cost

| Per file, over the 200-file sample | Median | p90 | Max |
|---|---|---|---|
| Loading imports | 1.8 s | 2.2 s | 2.8 s |
| Elaborating the file | 0.7 s | 3.4 s | 10.5 s |
| Total | 2.6 s | 5.2 s | |

The mean is 3.1 s per file, and elaboration costs 129 ms per KiB of source.
Loading imports takes 59% of the total time. All 254 files took 5.5 minutes
with four running at once. At that rate all of Mathlib takes about 3 hours on
4 cores.

For one file, the dump took 6.2 s and plain `lean` took 3.3 s. Plain `lean`
elaborates commands in parallel. The dump does not.

### 6.2 The local-versus-global split

Inside the judged blocks, the elaborator classified 2058 identifiers. The
spelling guess from §4.1 disagreed on 234 of them, or 11%:

| Guess | Elaborator | Count |
|---|---|---|
| global | global | 588 |
| local | local | 1221 |
| global | local | 232 |
| local | global | 2 |

Nearly every error was a local with a longer name, such as `hf_int` or `lls`.
The guess kept those names, so L1 under-matched. Another 133 identifiers got no
verdict: field projections such as `.mp`, and case tags such as `| zero`.
These are names, so §5.2 keeps them verbatim.

### 6.3 The judged groups under real syntax

| Outcome | Groups | Judges' mean |
|---|---|---|
| Match at L0 | 30 | |
| Match at L1 only | 7 | |
| Split by the real parse | 2 | 0.5 |
| Not located | 1 | 0 |

The two split groups are C09 and C31. Their text is identical, but each file
defines its own private `Z` notation and `map_simp` tactic. The syntax kinds
name the defining module, so the copies parse differently. They really do
mean different things, and judges rated them 1 and 0. The group not located
is C33, whose `by` sits mid-term. That is a gap in the locator, not in Lean.

Over all tactic blocks in the 254 files, the two methods compare like this:

- The text scan has 97 groups wholly inside those files. Real syntax has 121
  after subsumption.
- 30 real-syntax groups overlap no text-scan group. Most are blocks with no
  `by` at the end of a line: `calc` steps, `case … =>` arms, and inner runs
  of tactics.
- 3 text-scan groups have no real-syntax counterpart. Two fall under the
  15-token floor, because a doc comment and `<;>` are one token each in real
  syntax. The third, in `Cardinal.lean`, matched only because the scan renamed
  universe names, which are not locals.

Two blind judges rated the top 20 new groups. The mean was 0.80 of 3, and 4 of
20 rated 2 or higher. Six of the eight zeros were the parallel Jacobian and
projective coordinate files. Real syntax surfaces more of that mirror than the
text scan did. So the dual-pair discount in §4.3 matters more, not less. The
ratings are in `prototypes/lean/judged-new20.tsv`.

### 6.4 A silent hazard: the package's options

4 of the 254 dumps reported elaboration errors. Plain `lake env lean` gave the
same errors on 2 of them. `lake lean` gave none. The difference is Mathlib's
lakefile options, such as `maxSynthPendingDepth 3`. `lake env` does not apply
them, and neither did the dump.

The failure is silent. The dump still writes a tree, with fewer verdicts in
the failed declarations. The fix is to elaborate with the package's options.
`lake lean` shows they are available. The frontend should get them from Lake
rather than carry its own. This joins the AGENTS.md §3 table if Lean support is
built.

### 6.5 Determinism and the real cost of a loop

Ten files dumped twice gave byte-identical output, apart from the timing
fields. Timing never reaches a report.

The cache in §5.4 hides most elaboration cost on a warm run. Elaboration is not
the binding cost. A file's imports must be compiled before the file can be
elaborated. After an agent edits a file, every file that imports it needs that
file rebuilt first. So each loop iteration needs a `lake build` of the edited
files. In Mathlib's import graph the median file has 30 dependents, counting
indirect imports. One file in ten has more than 4119, and 2290 files have at
least 1000. An edit to one of those rebuilds thousands of files. The agent needs the same build anyway, to check that the refactor
compiles. thicket should run after that build and reuse it. It should never
build on its own.

---

## 7. Open questions

- **Duplicate statements.** Two theorems with the same statement under
  different names are exact duplicates. The elaborator can compare statements
  up to definitional unfolding. That is a semantic check, beyond the structural
  ladder. It may fit `## Duplicated types`, or need its own section.
- **The same-declaration suggestion.** Should a finding whose copies sit in one
  declaration say "hoist a `have`"? §4.3 suggests it would help. The TypeScript
  report would benefit too, so judge it there first.
- **Where Lean sits in the order.** D1 keeps new frontends out of the
  TypeScript codebase. A frontend that writes JSON does not care which language
  reads it. So the Lean frontend could be built and measured on its own before
  the rewrite.
