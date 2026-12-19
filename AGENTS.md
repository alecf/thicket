# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## What this is

`thicket` is a CLI that analyzes a TypeScript or Python codebase and emits a deterministic plaintext complexity report for an LLM to consume inside a refactoring loop. It reports **candidates**; something else does the judging and the editing.

**Read [`docs/PRD.md`](docs/PRD.md) before making design decisions.** Nearly every choice in it is backed by a measurement, and several of those measurements overturned the obvious answer. If you find yourself about to argue for Go, tree-sitter, or embeddings, the PRD already covers why each was rejected.

Work is tracked in [`docs/plans/2026-08-09-thicket-v1.md`](docs/plans/2026-08-09-thicket-v1.md).

## Layout

```
src/extract/     TS API adapter, fragment extraction, import resolution
src/extract/python/  tree-sitter parsing, the Python project, the grimp-checked resolver
src/lang/        language profiles: the rules that name syntax kinds, one directory per language
src/fingerprint/ normalization ladder (L0/L1), hashing, clustering
src/graph/       module grouping, Tarjan SCC, propagation cost
src/cache/       node:sqlite content-addressed store
src/report/      ranking, budget truncation, Markdown + JSON emission
tests/fixtures/  small TypeScript projects with known-correct answers
prototypes/      research scripts (NOT the implementation — see prototypes/README.md)
```

## Commands

```bash
bun install
bun run thicket --config <tsconfig>   # runs src/cli.ts live; no build step
bun install --frozen-lockfile --os='*' --cpu='*'   # every platform's tsgo
bun run build          # compile a binary for THIS platform into dist-bin/
bun run build:all      # ...and for all four; one host builds the whole matrix
bun run build:npm      # stage the npm packages (needs build:all first)
bun run build:formula  # emit the Homebrew formula from dist-bin/checksums.txt
bun run lint           # Biome; errors fail, warnings do not
bun run typecheck      # tsc -p tsconfig.test.json -- the ONLY thing that reads test-file types
bun run test           # vitest run
bun run test:watch
bunx vitest run tests/path/to/one.test.ts   # single file
```

`bun install` runs husky, which installs the hooks in `.husky/`. After that,
every `git worktree add` runs `bun install` in the new worktree. The hook is
`.husky/post-checkout`. It skips ordinary branch switches.

Bun ≥1.4 is required. The cache uses `node:sqlite`, which Bun implements; the
bundled JS fallback shipped in the npm package still runs under Node ≥24.

## Dependency updates

Dependabot updates workflow actions only. `.github/dependabot.yml` configures
that one ecosystem. Minor and patch bumps arrive as one weekly PR. Majors arrive
individually.

### Bun dependencies are updated by hand

Dependabot cannot read this repo's lockfile. Its bun updater supports
`lockfileVersion` up to 1. Bun >=1.4 writes version 2, and the updater fails the
job:

```
Dependabot::DependencyFileNotSupported
Unsupported bun.lock 'lockfileVersion' 2 in /bun.lock.
The bun version Dependabot runs supports up to 1.
```

So bump `xxhash-wasm`, `@types/node`, `vitest` and `husky` by hand. A vitest or
`@types/node` major deserves a read, not a merge. `.github/dependabot.yml`
carries the entry to restore once Dependabot reads version 2.

The entry is removed rather than commented in place. A weekly job that always
fails teaches readers to ignore a red mark.

### Never let Dependabot bump `typescript`

Three reasons make that bump deliberate rather than routine. The version is
pinned exactly. Analysis talks to `typescript/async`. The 7.1 release gives that API no stability guarantee.
The tsgo version joins the config hash that keys the cache, so a new compiler can
change the report. Bump it by hand, then re-run the determinism job.
Regenerate the golden report and read its diff. The move from `7.1.1-rc` to
`7.1.2` changed one line, the config hash.

## Releasing

A release is one merge. Merge the release PR, and the workflows do the rest.

- `release-please.yml` keeps one release PR open against main. Each push to
  main updates it. It bumps `package.json` and `src/version.ts`, and it writes
  `CHANGELOG.md` from the conventional commits since the last release.
- `feat:` raises the minor version and `fix:` raises the patch. While the
  version is below 1.0, a breaking change raises the minor version too.
- Merging the PR creates the `v*` tag and the GitHub release. The tag starts
  `release.yml`. It builds every target, runs each artifact, uploads the
  tarballs and pushes the formula to the tap.
- `tests/version.test.ts` fails if `src/version.ts` and `package.json`
  disagree. Keep the `x-release-please-version` comment on the `VERSION` line,
  because release-please finds the line by it.

### Two tokens

- `RELEASE_TOKEN` lets release-please open the PR and push the tag. The main
  ruleset requires CI checks. A PR opened with `github.token` starts no
  workflows, so the checks never report and the PR cannot merge. A tag pushed
  with `github.token` does not start `release.yml` either. The token is a
  fine-grained token on `alecf/thicket`. It has Contents and Pull requests set
  to read and write.
- `TAP_TOKEN` lets `release.yml` push `Formula/thicket.rb`. It is a
  fine-grained token on `alecf/homebrew-tap` with Contents set to read and
  write.

Both expire. Nothing tests `TAP_TOKEN` before a real release, because the
dry run skips the tap push. If the tap push fails, renew the token and re-run
the publish job.

### The release is public before the build

release-please publishes the GitHub release when the release PR merges.
`release.yml` builds and runs the artifacts after that, then uploads them into
the existing release. So a failed build leaves a public release with notes and
no tarballs. The tap is safe, because the formula push runs last. This is a
deliberate trade for a one-merge release. A failure outside the code, such as
an expired token, needs only a re-run of the failed jobs. A code fix needs a
new release.

### Dry run

Run `release.yml` from the Actions tab with `dry_run` checked. It builds and
runs every artifact and publishes nothing.

### The golden report pins its own version

`tests/golden.test.ts` mocks `VERSION`. The version appears in the report
header and feeds the config hash. Without the mock, every release PR would
fail the golden test.

## Non-negotiables

### 1. Determinism is a correctness property

The report must be a pure function of `(source content, config, thicket version)`. Two runs over the same tree must produce byte-identical output, because the whole point is diffing reports across loop iterations.

- Sort every collection before emitting; break ties explicitly (`score desc, id asc`).
- **Never use `localeCompare`.** Sort strings with `compareStrings` from `src/order.ts`. `localeCompare` depends on the host's ICU data and `LANG`/`LC_ALL`, and it disagrees with code-unit order on inputs we handle constantly — under `en-US`, `"src/Util.ts"` sorts *after* `"src/alpha.ts"` because collation folds case. Any repo with a capitalized filename hits this on the first sort, and two machines then emit differently-ordered reports from identical source.
- **Ordering data must be adversarial, or the assertion is decorative.** A sort is pinned only by input that can *fail* it, and that needs two properties: a name whose **code-unit order differs from collation order** (`Util.ts` before `alpha.ts`; `-` 0x2D, `.` 0x2E and `_` 0x5F straddling the letters), and a path whose **sorted position differs from any plausible insertion order** (`a/c.ts` between `a.min.ts` and `a_c.ts`, so no walk that finishes one directory before starting another emits the sorted list by luck). Four sorts reached review with data that had neither, and swapping `compareStrings` for `localeCompare` left all of them green. `ORDERING_PROBE` in `tests/helpers.ts` carries both — reference it rather than rederiving one; where the data has to be domain-shaped (tsconfig basenames, directory names), say which property it carries and point back at the probe. CI greps `src/` for the banned call, which is a floor, not a substitute: it cannot see a sort that is merely unpinned.
- Never rely on `Map`/`Set` iteration order reflecting anything meaningful.
- Fixed hash seeds. No `Math.random()`, no timestamps, no absolute paths, no wall-clock durations anywhere in the diffable body.
- **No fractional `**`, `Math.pow`, `Math.exp` or `Math.log` on anything that is sorted or emitted.** ECMAScript leaves them implementation-approximated, so Bun and Node may return neighbouring doubles for one input. Addition, multiplication and division are exactly specified. A rank score needs fractional powers, so `rationalPow` in `src/report/rank.ts` computes them with exact BigInt roots.
- Paths are POSIX-normalized and repo-relative.
- Clustering is union-find over a threshold graph — never k-means or anything else with a random start.

### 2. All TypeScript API contact goes through the adapter

The 7.1 entry points dropped the `unstable/` prefix in the beta. Neither the beta post nor the 7.1 release post gives a stability guarantee. The API still changes between nightlies. Everything downstream consumes the `SourceModel` interface (PRD §4.1), so an API change touches one file. The `typescript` dependency is **pinned exactly**, not caret-ranged.

**One exception: the TypeScript language profile.** `src/lang/typescript/` imports `SyntaxKind` from `typescript/ast`. It needs the enum values, because rules must match kinds by value (§3). It makes no client calls. Before it existed, `fingerprint/` and `report/` imported `SyntaxKind` in two files and spelled kind names in two more. Now the profile holds every rule that names a kind. A compiler migration changes the adapter and the profile, and nothing else. The move from the August nightly to `7.1.0-beta` proved this: the only source edits were in `ts-adapter.ts` and the two profile files. The move to `7.1.1-rc` needed no source edits at all, and neither did the move to the stable `7.1.2`. `bun run check:boundary` enforces this in CI. It fails on any import of `typescript` outside `src/extract/` and `src/lang/typescript/`, type-only imports included.

**Python has the same seal.** Only `src/extract/python/` imports `web-tree-sitter` or a `tree-sitter-*` grammar, and `check:boundary` enforces that too. Python kinds are interned strings with a `py.` prefix, and `src/lang/python/` names them. Shared code asks `profileFor(path)` or `profileForKind(kind)` for the rules. It never asks which language it is looking at. The plan is `docs/plans/2026-10-01-multi-language.md`.

The seal earned its keep when the runtime moved to Bun. `typescript/sync` cannot run there at all: it spawns the `tsgo` server and does blocking RPC over `child.stdout._handle.fd`, a Node internal Bun does not expose, and its client refuses the alternative (`"Socket connections are not yet supported in the sync client"`). The fix was `typescript/async`, which talks over the child's *streams* — six awaits in `ts-adapter.ts` and nothing else in the repository changed. The sync API is auto-generated from the async one, so the two are the same surface with `Promise` wrappers, and AST materialization makes no client calls at all: a source file arrives as one payload and the tree materializes locally, which is why `walk`, `forEachChildSafe` and fragment extraction stayed synchronous.

Two consequences worth keeping:

- **`resolveImport` must stay synchronous.** It is called from inside AST walks, so making it `async` is the one change that *would* go viral. Every module specifier is instead resolved up front, one batched `getSymbolAtLocation(nodes[])` per file — which is also strictly fewer round trips than the sync API made. A specifier that arrives at `resolveImport` unresolved is a bug, not a missing module, and it throws rather than answering `undefined`.
- **Declare the batch overload first.** `unknown` accepts an array, so with the single-node signature ahead of it every batch call silently resolves to the scalar overload and the result type is a lie.

### 3. Four API hazards, each of which fails silently

These produced plausible-but-wrong output rather than errors, which is what makes them dangerous. Each is sealed in the adapter and each has a regression test. Do not remove the guards.

| Hazard | What it looks like when you get it wrong |
|---|---|
| `forEachChild` aborts if the callback returns anything truthy | Only the first statement of each file is visited; counts look merely "low" |
| `Path` is case-canonicalized; `getSourceFileNames()` is not | **Zero** import edges resolve, which reads as "this repo has no imports" |
| A file in N tsconfig projects is visited N times | Shared packages appear as phantom identical clones |
| Directory depth collapses in monorepos | Every path starts `packages/`, so depth-1 grouping yields one module |
| `SyntaxKind[k]` returns range-marker aliases | `NumericLiteral` reverse-maps to `"FirstLiteralToken"`, `VariableStatement` to `"FirstStatement"` — so matching on kind *names* silently misses cases. Match by enum value. |
| A foreign project's checker throws on an unowned node | Not `undefined` — a blanket `catch` turns it into "this repo has no imports" |
| The API holds an open connection to its `tsgo` child | Nothing — the report is printed, correct and complete, and then the process never exits. `run.ts` closes it in a `finally`; `tests/process-exit.test.ts` is the only test that spawns a real subprocess, because an in-process `main()` call cannot see this |
| A side-effect `import "./x.js"` binds no names | So "every binding on this edge is erased" is *vacuously true* for it, and a live module-init dependency is reported as type-only — telling a reader a cycle breaks by moving a types file. Erasability is vetoed per import, never derived from `erased === weight`. |

A fifth, in fuzzy matching: a fragment and its own ancestor overlap at ~0.99 similarity and are **not** duplication. Exact hashing is immune; MinHash is not.

### 4. Ranking is the product

A 48-file repo yields ~495 duplication candidates against a report budget of 20–50. Recall is not the constraint — selection is. Before adding a new detector, ask whether the ranker is already discarding good candidates. The PRD's re-entry criterion for embeddings applies to any new detection technique.

Two corollaries, both learned the expensive way:

- **Per-copy size is only part of the value.** An exact 6-line shape repeated 231 times outranks a 30-line clone repeated twice, and it is *right* to. Filtering on lines-per-copy therefore does not remove noise — on a real application, raising `--min-lines` from 4 to 10 deleted 29 of the top 40 findings and 32% of the recoverable lines while barely denting the noise it was aimed at.
- **But size and count do not trade one for one.** The score was `(copies − 1) × (linesPerCopy − 1)`, the lines an extraction removes. It ignored what the extraction adds back: an import and a call at every copy, and a parameter for everything that varies. So 50 copies of a renamed 4-line shape outranked two copies of a 100-line function. Blind judges rated small L1 shapes 0.75 of 3, and half of them "leave it". The score is now `nodes^1.5 × (copies − 1)^k`, with `k` 0.9 at L0 and 0.6 at L1. Fitted against 243 judged candidates from two large codebases, it moved nDCG@40 from 0.48 to 0.73. Two things about that fit. **Size and count exponents are one knob.** Raising size to a power and damping count rank identically, apart from how hard the other weights bite, so argue about their ratio. **A single count exponent overshoots.** The best shared one pushed every small L0 shape out of the top 40. The judges rated those 1.27, and copy-paste is what the report exists to surface. Every constant that moves a score is in the "Ranking knobs" block at the top of `src/report/rank.ts`, with the formula they feed. Re-run a judged evaluation before moving any of them. Agreement with a judge only counts when every finding in the compared top 40 is judged, because an unjudged finding scores as zero.
- **A finding is not actionable without its surroundings.** Three agents handed a report and asked whether its top finding was actionable independently named the same gap: "here are 19 identical things" and nothing about the code around them. What decided feasibility every time was context the report already had — the base class every copy imports, how many files reach into the cluster, and whether another printed finding is the same shape with a field added. Cheap lookups, all of them.
- **Rank on whether consolidating buys anything, not on how much is duplicated.** Two L1 clusters can be indistinguishable by size and opposite in worth: 19 classes differing only in the *values* of `loincCode`/`unit` are one concept parameterized (a base class absorbs them), while 193 three-field projections differing in every *key* are 89 different objects sharing a syntax template, whose only abstraction is a generic `pick` nothing can ever benefit from. The second ranked #2 in the report and two agents independently refused to do it. The discriminator is field-name drift; renamed locals do not count, because that is what an L1 match already means.
- **Prefer dissolving a dependency to cutting it.** An import resolving through a re-export is a dependency on the origin, not on the file it names, so an edge that is mostly forwarded can be repointed at the origin and disappears with no semantic change. That is a find-and-replace where a cut is a design decision, so dissolves are offered first and a cut only covers what survives. The rule is keyed on the origin living in *another module* — a package's own entry point is 100% forwarded too, and dissolving it would reach past a boundary that exists on purpose. Keeping the test on that distinction is what stops it becoming an opinion about barrel files.
- **A proposed fix that changes nothing at all is worse than no proposal — but check which property actually makes it worthless.** A cut for an SCC no file-level cycle underlies removes no cycle that exists, and is refused outright. Type-only edges were once *preferred* as cuts on the reasoning that moving a types file is cheap, produced a two-symbol cut an agent executed in ten minutes and correctly called a no-op, and were then banned. That ban was aimed at the wrong property: what made that cut worthless was that it shaved one module off a tangle and left the rest, which `MAX_RESIDUAL_SHARE` rejects whether the edge is erased or not. Type-only cuts are now *demoted*, not excluded — a runtime edge wins any tie, because only a runtime cycle can fail at module-init time, but a type-only cut that breaks a conceptual cycle completely is proposed and labelled. A cycle in the type system is real complexity: a reader cannot understand either module without the other.
- **A tie-break carries its reason, so check the reason holds before applying it.** "A runtime edge wins any tie, because only a runtime cycle can fail at module-init time" was applied to tangles with no runtime cycle at all. The commonest shape is a parent that imports a child component and a child that imports a props type back. Both edges break the cycle, and the rule picked the component import. On four public repositories at file granularity, 51 of 129 cuts had this shape. Each told the reader to move a child component out of its own file, where moving one type would do. The demotion now applies only when erasing type-only edges leaves a cycle. Otherwise the type-only edge wins the tie.
- **Search for the move, not the edge.** A cut names an edge, and the reader moves every symbol on it. Judges kept naming a smaller move. One edge carried a 6-line logger and a 371-line class, and only the logger had to go. Several edges into one file often import one declaration, so moving it removes all of them, where any single cut leaves a cycle. In a tangle of files, the search now tries each imported declaration alone and each edge's declarations together. Blind judges preferred its pick 19 times to 8. Two details decided whether a move worked at all. **Helpers move too.** Before they did, 52 of 111 judged moves freed nothing, because the new file imported the old one for a helper and the cycle came back. **A name can have several declarations.** A `const` and an `interface` share a name, and so do overloads. Moving only the first span left the cycle in place.
- **Refusing a bad fix is only half the rule; the fallback has to be allowed to refuse too.** Once type-only edges and non-circular SCCs were rejected as cuts, the chooser rejected the pointless candidate and then reached for the next-cheapest one instead of concluding it had nothing to say. On a real 9-module tangle every available cut left 8 of the 9 mutually dependent, and the report printed one directly above the line admitting it changed almost nothing. A cut must now leave at most two thirds of the tangle standing, or eliminate the cycle outright. And the refusal has to carry the number it rejected: "nothing you remove helps" and "the best available removes 1 of 9" are different answers, the search computes both, and an agent handed only the first recomputed the second by hand before it would believe the tangle was irreducible. Same rule for the legend — the section stopped promising a dotted arrow on charts that no longer draw one.

- **A weight is only as wide as the node kinds it knows about, and a blind spot looks like agreement.** `fieldNameDrift` decides whether copies are one concept parameterized or several sharing a template. `NAME_HOLDERS` listed seven kinds with no JSX among them. A JSX attribute name is an `Identifier` leaf, so L1 α-renames it, and `<p role= className=>` matches `<Badge variant= className=>`. On a 5540-file application all sixteen JSX findings scored `total: 0` and kept full weight. Ten of them took the top of the report. The number said "no drift" where it meant "nothing to measure". Adding `JsxAttribute` removed four findings and moved nothing else. The tag name is excluded deliberately. Four dialog-header primitives around one Title-plus-Description shape are parallel components. `<div>` beside `<TabsList>` and `<SelectContent>` is a syntax template. Both are four or five distinct tag names, and three normalizations failed to separate them.
- **Walking an AST spine, follow what you are looking for, not what you are not.** `isBareCall` descends through wrappers to find the call, and it first selected "the one child that is not an identifier". A `VariableDeclaration` holds the binding name, the **type annotation**, and the initializer, so `const matter: Matter = await f(…)` had two candidate children and was rejected. That is most annotated call sites in a TypeScript codebase. Enumerating type node kinds is a list to keep in step with the language. Asking which child contains the call needs no list.
- **Correct reuse has the same AST as copy-paste, and only arithmetic tells them apart.** A finding read "43 copies · ~208 lines recoverable" over 43 route handlers. Each one opens with a single call to a shared helper. A reader who checks that finding and finds it already done discounts the other 58. The test is not a judgement: the shortest thing that can replace a call is a call. It holds only at L0, where every copy is the same text. It never holds for a fragment carrying a body, a literal, a template, or a second call. Twenty identical `useEffect(() => { … })` blocks are a hook waiting to be written, and the body is what makes them extractable. It took 2 of 165 candidates. Two things about wiring a *filter* into a ranker, both of which reached review broken. **A filter placed after a truncation costs slots.** The re-ranking pool is the top `slots × 3` candidates, and suppressing inside it silently shrinks it. On a fixture whose three highest candidates are all bare calls, one slot emitted an empty report with real duplication one place below the cut. Fill the pool to *survivors*. **And the report has to say which mechanism removed what.** The Omitted preamble said every unshown finding ranks below the shown ones. A rule-removed candidate can rank above them, and the same test proves it, so the report contradicted itself. **A count taken from the pool is not a count taken from the page.** The pool is three times the slots, so most of what a filter removes there would have lost the truncation anyway. Printing the pool count tells a reader that `--include-call-sites` will show them that many more findings, and it will not. Rank the removed candidates against the survivors and count only those that reach a printed slot.
- **"The L0 stream is the text" is only true for kinds whose text the stream keeps, and the exceptions do not announce themselves.** `isBareCall` rests on it: at L0 every copy is the same text, so there is nothing to parameterize. `TemplateHead` and `JsxText` are not literal kinds, so their content never enters the stream at all, and `render(<div>a</div>)` matches `render(<div>b</div>)` with no literal token between them. Both were found by review, one after the other. Match on the kind PREFIX rather than on a list, because the next such kind will not be on the list either.
- **A guard meant to be conservative can delete the feature it protects.** `true`, `false` and `null` carry no text, so a colon test cannot see them, and treating every one of them as configuration is the obvious conservative fix. It also un-suppressed the 43-copy finding the whole module exists for, whose last argument is `userRole: user.role ?? null`. That `null` is an operand of `??`, not a configured value. Position decides it, not presence: a keyword under a `PropertyAssignment` or a call argument is data, a keyword inside an expression is not. Re-run the motivating case after every tightening, because a rule with nothing left to fire on still passes its unit tests.
- **Some duplication is a framework's API, and the filename says so.** Storybook CSF wants one `const meta` per story file. Two such findings held production slots on a real report. A cluster is a file-role convention when every file shares a dotted role suffix. It must also carry at most one more occurrence than it has files. That second half is the one that is easy to leave out. A Drizzle `updatedAt` column sat in 39 `.schema.ts` files, one role suffix and 100% of them, but 56 times with seven in one file. That shape is per table, and a shared column helper absorbs every copy. Never for test-majority clusters. `.test.ts` passes every condition, and one `vi.mock` block per test file is scaffolding a setup file can absorb. Tests are held out of production slots by a **section**. Stacking a weight on top re-penalizes them, and reorders the test section on a rule that does not apply there. Two files at least: two copies in ONE role-suffixed file pass `files + 1` and there is no "across files" to report. And print the slack the rule actually allows. "Declared once in each of 44 files" is false for the 45th copy. A field named for something it does not hold is worse than no field, because it is believed. The role must be a **dotted** suffix. Reading a whole basename as a role makes every `types.ts` in a repository one role, and it down-weighted a real finding over seven sibling `resolver-types.ts` files. That is why `page.tsx` and `route.ts` are not matched, and why the docs must not claim they are.
- **Two findings over the same files are one job, and nothing in the report was saying so.** Ten of 59 findings described one structure. Seven sibling files repeated eight shapes between them, and two findings covered the identical seven files. The reader rebuilt the grouping by hand. `subsume` cannot see it, because it drops a fragment covered at the same location. These are different shapes side by side. Keyed on set **containment**, not similarity. File-set Jaccard over those 59 findings decayed smoothly from 1.0 with no empty band, so every threshold was arbitrary. Containment needs no number and says something actionable. Visiting the covering finding's files reaches every copy of the covered one. 23 of the 174 overlapping pairs nest. **A symmetric field cannot order a two-directional relation.** Both sides report the *contained* set's size, because both sentences need it. Sorting the cap on that number leaves the id as the only tie-break for a finding contained by several others, which drops the broadest relative. That is the one holding the most context. Order on the other finding's size and keep the shared count for the text.
- **Report the variation, not just the sameness.** "19 classes are identical" and "19 rows of a config table, parameterized by `loincCode`, `unit`, `junctionKey`" are the same finding; only the second hands you the abstraction. Every agent asked to act on the first rebuilt the second by hand — and one of them found a live bug doing it (two of the nineteen declared the same LOINC code, which the report now shows as *19 copies, 18 distinct values*).
- **A pointer must resolve to the thing, not to a signpost.** `every copy imports` named a nine-line `export * from` shim and stopped; the 1012-line base class the refactor turned on was one hop further. `directly imported by` said 5 and meant 5-plus-17-behind-a-barrel. Both were *technically true* and both sent an agent to the wrong place — one concluded the number was a bug.
- **A cross-reference must be computed at the level the reader will read it at.** `contains` deliberately lets an L0 parent subsume an L1 child — the coarser match swallows the finer one, which is correct for deduplication. `alsoAt` inherited those children, so a finding labelled `L0` pointed at locations that matched it only at L1. On a real report an L0 cluster of `{ info: vi.fn(), warn: vi.fn(), … }` named two Zod schemas, `z.object({ questionId: z.string(), … })` — they share nothing but "four keys whose values are calls", a template every four-field object in TypeScript matches. The reader has no way to see the level changed, so the field reads as evidence; an agent spent three tool calls disproving a tool bug before it could trust the rest of the block. Subsume across levels, cross-reference within one.

- **A field that is structurally constant for a category is noise dressed as evidence.** Nothing imports a test file, so `directly imported by: nothing outside the cluster` held for all 115 members of a test finding and distinguished none of them.
- **The runtime graph and the type graph are two different objects, and a reader cannot derive one from the other.** `import type` is erased, so the same component was 9 modules with all edges and 7 once type-only edges were dropped — a figure an agent recomputed by hand before it would trust the finding. It cannot be read off the chart: an edge printed `1352 (241 type)` still exists at runtime, so partial per-edge counts do not compose into an erased graph. Both numbers are reported, and both matter. Erasing types to find "the real answer" is the wrong instinct — a runtime cycle can fail at module-init time, a type cycle is a knot a reader must hold in their head, and untangling the second into shared types is exactly the complexity reduction this tool exists to find. The second number is printed only when erasure changes it, so its presence always means something.

- **Directory DEPTH is not a property of a codebase, and nothing should treat it as one.** PRD §2.6 picks one depth N and makes every directory at that depth a module, erasing all structure below it. Measured on 48- and 140-file samples, it concluded that "file granularity finds zero cycles… grouping-induced cycles ARE the tangle signal". That does not survive scale. On a 3298-file application, depth 4 made `src/lib` (1586 files) and `src/stores` (4 files) peers while `src/lib/services` (328 files) was not a module at all — and file granularity found **13** cycles, not zero, including a 22-file ring inside `src/lib` with 21 files circular at runtime. A tangle seven directories down is the same tangle as one two directories down. `--granularity dir` makes every directory a module at its own depth, no collapsing; the common prefix is still stripped, because a monorepo whose every module is named `packages/…` is a different failure.

- **The cheapest new signal is usually one you are already computing and discarding.** The top request across three agents — "is the deduplicated version already somewhere?" — was answered by keeping what `subsume` throws away. Whether a module tangle is a real cycle or an artifact of directory grouping was the same Tarjan run one granularity down. Neither needed a new technique; check for this before reaching for one.
- **Exclusion rules must match on both sides of the coverage figure, and a file's own banner is the only portable way to spot generated code.** A sample monorepo analyzed 6626 files, of which **3411 self-declared as machine-generated** — 3407 re-export shims named `Icon3d.ts` and one 5016-line route table. `GENERATED_DIR_SEGMENTS` caught none of them: it matches directory segments only. A filename pattern (`*.gen.ts`) is the obvious fix and reaches 1 of the 3408, because naming conventions vary and *the generator's banner does not* — `@generated`, "auto-generated" and "Code generated by …" are cross-ecosystem. So the banner sniff is the general mechanism and `--exclude` is the escape hatch; a hardcoded name list would be tuning to one repo. One name rule was added later, beside the banner: `*.gen.ts`. Some generators write no banner, and the move search picked such files as homes for moved code. It is a supplement for generators the banner misses. Two consequences justified the work on their own: the sole cut the tangle section proposed was 191 symbols inside the generated route table, a file stamped "you should NOT make any changes," and that one file glued a **701-file** cycle together that was really **14**. And when the sniff first landed, `scanSourceFiles` still counted those 3408 on disk — so the report blamed the package they lived in for being outside the program and printed the `--config` that was already passed. The rules have to run on the denominator too, or the fix invents a gap no flag can close.

- **A number computed from a sample must not be printable as a total.** `varies across copies` counts distinct values among the first `MAX_COPIES_COMPARED` copies. On a real finding of 103 copies it printed `description (20)`, which by this file's own doctrine reads *a small enumerable parameter set — build a table*; the truth was 101 distinct descriptions, which says the opposite, that it must stay a free parameter. An agent designed the wrong abstraction on it. Saturation is now rendered `≥20` — but only when copies were actually left out, because comparing all four copies of a four-copy cluster and finding four values is exact, and `≥4` would understate what we know. The comment justifying the bare number said the sample was as good as the whole; that was true of *which* constants vary and false of *how many values* they take.

- **Type duplication is complexity too, and volume-based ranking can never surface it.** Ranked on `recoverableLines`, four copies of a five-line interface scored 13 against a duplicated function's 43. A type declaration is small *by nature* even when what repeats is an entire concept, so it loses every contest decided on volume — not sometimes, structurally. Measured on a real application: 33 groups of structurally identical declarations (`SimpleLogger`/`OpsLogger`/`SlackLogger` among them, and a 31-line `WebhookConversationData` declared byte-identically in two files), and the report surfaced **zero** of them at any depth setting. `## Duplicated types` is its own section with its own cap, which took that repo from 0 shown to 10 of 173 candidates. The general lesson is the one above it — incomparable kinds of work get sections, not weights — but the specific trap is assuming "reduce complexity" means "reduce code". Three interfaces that should be one are complexity, and consolidating them removes a concept rather than a line count.

- **When a weight has to arbitrate between two incomparable kinds of work, split the sections instead.** Test scaffolding held 10 of the top 40 slots; sweeping the test weight from 0.4 to 0 moved that count smoothly to 0 with no natural break, meaning every threshold was arbitrary. `## Duplication in tests` is a separate section with its own cap, so nothing has to be scored against it.

- **Near copies attach to a fixed center. They are never grouped transitively.** PRD §5.3 planned union-find over near pairs. On a 2,509-file sample at Jaccard ≥ 0.8, that put 26,318 of 65,150 shapes into one group, because A is near B and B is near C across the whole codebase. `attachNear` lets a printed finding take only fragments near its own shape, and folds a smaller finding into a larger one. Judges rated 74% of the near copies it attaches worth covering with the finding's abstraction. Embeddings were tried as a candidate source and found nothing the structural sketch missed.
- **A signal can be worth showing and not worth scoring.** Counting near copies in the score moved 5 of the top 40 on each of two repositories. Judges compared each entrant with the finding it displaced and preferred the entrant 5 times in 10. So near copies are printed and the score ignores them. Check a new signal for both uses separately.
- **A pass that removes findings must account for every one it removed.** Folding visited clusters in the order `subsume` returned them. A 3-copy finding folded in a 34-copy finding ranked third, and was itself not printed, so the report silently lost its third-best finding. Every unit test passed. Sorting by mass was not the fix either: the score weighs size and count by level, so an L0 finding can outrank a heavier L1 one and still be folded into it. `attachNear` takes the ranker's order from `run.ts`. The check that caught it compares the printed set with and without the pass, and requires each departed finding to appear somewhere printed.
- **Judge the shipped output, not only the prototype.** The prototype measured near copies at 70% useful. Judging what the real pipeline attached found five bugs the prototype could not have: a lookup with no candidates for medium fragments, a finding listing its own bodies, two findings printed over the same code, a rule that hid most near copies, and the lost finding above.
- **A claim that fails as a suggestion can pass as a warning.** The import graph was asked where a finding's shared code should go. Blind judges rated its pick right 55% of the time, in two rounds on four public repositories, against a 70% bar. They wanted a purpose-named new file, and a graph cannot name one. The same judgments rated 88% of the homes the graph flagged wrong: 35 of 38 that close a cycle, and 63 of 72 across a package boundary. So the report says `do not extract into:`. Asking for less also passed: a new file under the copies' deepest common directory, with the name left to the reader, was rated right 56 times in 56 when the copies shared one package. A vague "a shared location of your choosing" was rated acceptable every time and `yes` 2% of the time, which is what a true but empty claim scores. Before dropping a detector that fails its bar, score the opposite claim and the narrower claim on the judgments already collected. It costs nothing.

### 4b. Every opinion that hides something gets its own off switch

The tool is opinionated on purpose — it decides from a prose banner that a
machine wrote a file, it refuses cuts it judges pointless, it excludes
directories by name. Opinions are what make the report short enough to act on.
But an opinion that drops a file or a finding is a guess about someone else's
codebase, so each gets a flag that turns off **only** that guess: `--no-banner-scan` must not drag the directory
rule back on with it, and `--include-generated` must not cancel `--exclude`,
which is an instruction rather than a guess. Anything that changes the finding
set also joins the config hash, or a warm cache serves an answer from settings
the reader cannot see.

An addition that only adds a line needs no flag. The move search and its
`move to:` line have none. They replace one suggestion with a better-judged
one, and a reader who disagrees ignores the line. A flag per line is a setting
nobody turns off, and every flag is another input to the config hash.

### 5. The cache may never change the answer

`.thicket/cache.db` stores whole fragments — position, size, kind, **and both
normalization hashes on one row** — because clustering decides whether an L1
finding is genuinely coarser than L0 by asking which L0 shape each member had.
Split the levels into separate rows and that question becomes unanswerable, so
the warm path invents findings the cold path suppresses (114 of them on a
146-file test repository). Two rules follow:

- Anything added to the cache must be verified by `tests/cache-pipeline.test.ts`,
  which asserts the cold and warm **cluster lists** are deeply equal. Assert on
  clusters, not on the Markdown: the report is truncated to the top findings and
  will happily hide a cache that lost 6% of its fragments.
- The cache is an optimization, never a dependency. A corrupt, foreign-version
  or unwritable database degrades to "analyze everything" — it must never be the
  reason a report cannot be produced.

### 6. Never reference specific private codebases

Analysis and benchmarking happen against real private repositories. **Do not name them, path them, or quote their source in code, comments, docs, commit messages, or test fixtures.** Refer to "a sample project," "test repositories," or the anonymized "Sample A"/"Sample B" used in the PRD. Fixtures live in `tests/fixtures/` and are written by hand.

Anonymizing is not enough on its own. A figure from a private repository has to
**earn its place by justifying a decision**: "raising `--min-lines` from 4 to 10
dropped 29 of the top 40 findings" is why a threshold is where it is, and it
stays. A figure that only decorates an argument the reader already accepts does
not: "one real application here is 5,798 files and 1.5M lines" was there to make
"reading a repo costs tokens" sound stronger, and a reader cannot check it. Cut
those. A reviewer reads them as showing off with someone else's codebase.

### 6b. Write in Technical Standard English

This applies to everything: the README, the site, `docs/`, code comments, commit
messages, PR descriptions, CLI output, and what you say to the person you are
working with. One voice, everywhere.

The rules:

- **One idea per sentence.** Twenty words is the ceiling. Fifteen is better.
- **Subject, verb, object, in that order.** Active voice. Present tense.
- **No chained clauses.** No em dash carrying the meaning, no semicolon joining
  two balanced halves, no "not X but Y", no trailing "instead of Z", no
  appositive stacked on an appositive. If a sentence needs a dash to hold
  together, it is two sentences.
- **Plain words.** Write "thicket does the searching", not "a deterministic
  pass finds". Write "the agent decides", not "the model spends its judgement".
  Say the thing. Do not narrate it.
- **Name the actor.** "thicket follows a re-export shim" beats "a re-export shim
  is followed through".
- **One term per concept, reused.** A finding is a finding on every page. Do
  not reach for a synonym to vary the prose.
- **Put the point first.** State the fact, then the evidence for it. Do not
  build to it.
- **No figures of speech, and no closing flourish.** A cost is a cost, not a
  bill that arrives. A tangle is a tangle, not a knot the reader holds in their
  head. This is the tic that survives every other rule, because it shows up in
  the last sentence of a paragraph that was otherwise fine, where it reads as
  style rather than as padding. Two of them got past a rewrite whose whole point
  was to remove them, and the person reading the page caught both.

What this does NOT license:

- **Deleting the evidence.** Every measurement in this repository is here
  because someone got the answer wrong without it. Rewrite the sentence, keep
  the number. When a section is dense with facts, break it into subheadings
  rather than cutting it down.
- **Dropping precision.** "α-renamed" and "strongly connected component" are
  the right words and there is no simpler one. Plain means plainly built, not
  vague.

The failure mode this exists to stop is prose that reads as though a model wrote
it. A real reader hit a five-clause sentence about symlink resolution, and gave
up on the page before the install command. Measure the result rather than
trusting your ear: a rewritten page should come in around 10 words per sentence
with almost no em dashes. `README.md` went from 19.3 words and 101 em dashes to
13.2 and 6, and the six that remain are quoting the report's own output.

### 7. What ships is a directory, and the binary must be run to be tested

Analysis goes through `typescript/async`, which spawns a **native tsgo
child process**. That is the fact the whole distribution story is downstream of,
and it cannot be engineered away from this side.

- **`bun build --compile` succeeding proves nothing.** The bundle compiled
  cleanly long before anyone ran it; the binary died on first invocation with
  `ENOENT: no such file or directory, open '/$bunfs/package.json'`. The
  `typescript` package finds tsgo by reading its own package.json relative to
  `import.meta.url`, which inside a bundle is `file:///$bunfs/root/cli` — a
  virtual path with no filesystem under it. Only an *extracted artifact, run
  from a directory with no `node_modules`*, can see this, which is why the
  `package` CI job exists and why it `cd`s out of the checkout first. Inside the
  checkout a stray `node_modules` satisfies the resolution the packaged layout
  is supposed to satisfy alone, and the job goes green while the artifact is
  broken for everyone.
  **And one reference report cannot see it.** Every `new API` is a place that
  fault can reappear: `createAPI` fixed the call site in `openProject`, and the
  workspace probe added a second one, which the packaged binary then failed on
  for every directory run while the `--config` report stayed byte-identical. So
  the job renders *both entry paths* — `--config <tsconfig>` and a bare
  directory — because only the second reaches `sourceFileNames`.
- **tsgo will not start without its `lib.*.d.ts` files beside it.** It does not
  degrade — it panics with `bundled: …/lib.d.ts does not exist; this executable
  may be misplaced`. So the shipping unit is a directory: the binary, `tsgo/tsc`,
  and ~110 declaration files. 24MB and 3.9MB respectively, per platform.
- **The Python grammar ships the same way.** `tree-sitter/` beside the binary
  holds `web-tree-sitter.wasm` and `tree-sitter-python.wasm`. They are
  WebAssembly, so one copy serves every platform. The npm JS fallback bundles
  web-tree-sitter, so no package on disk holds the grammar there. Its launcher
  sets `THICKET_TREE_SITTER` to the copy the thin package ships. The CI package
  job renders a Python fixture through every path for this reason.
- **Locate it from `process.execPath`, never `import.meta.url`.** The latter is
  virtual inside a bundle. `execPath` also resolves *through* a symlink to the
  real file, which is the only reason a Homebrew `bin/` → `libexec/` symlink
  works at all.
- **Resolution is a fallthrough, not an override.** `$THICKET_TSGO`, then
  `<dirname(execPath)>/tsgo/tsc`, then `undefined` to mean "let `typescript`
  resolve it as it always has". Drop that third step and every developer command
  breaks, along with the determinism job, which runs from source deliberately.
- **The binary must not read `.env` or `bunfig.toml`.** Bun's compiled
  binaries read both from the working directory by default. thicket runs
  inside repositories it did not write. A `.env` there can set `THICKET_TSGO`,
  and thicket then runs that file. A `bunfig.toml` `preload` runs its script
  inside thicket. The 0.1.0–0.3.0 binaries did both. `COMPILE_FLAGS` in
  `build-binary.ts` turns both off, and building therefore needs Bun 1.5.
  `scripts/check-no-autoload.sh` runs the packaged binary beside both files in
  CI. It fails on the 1.4.2 binary and on a `--trim`-only one.
- **The tsgo version joins the config hash.** A different compiler parses and
  resolves differently, and the cache is keyed on that hash — see §5.
- **Let Bun fetch tsgo; do not hand-roll it.** Every platform's compiler is an
  optional dependency of `typescript`, and `bun install --os='*' --cpu='*'`
  installs all of them, verified against the sha512 in `bun.lock`. The build
  copies them out of `node_modules`. A previous version downloaded them from the
  registry itself, which meant a second cache and a second integrity check to
  keep correct -- and reviewers found real bugs in both (a fail-open digest
  check, and a half-extracted cache trusted forever). One host still cross-builds
  the whole matrix in seconds; no macOS or arm runner is needed to BUILD.

## Working style

- **Run `/code-review` in a fresh subagent before each PR.** Start a new subagent with no prior context. Have it run `/code-review` on the branch diff. Fix what it reports, or say in the PR description why a finding stays. Open the PR after that review, not before.
- **A pinned string is not a syntax guard.** When the mermaid edge label gained a parenthesised count (`59 (4 type)`), the pinned assertions were updated to the new output and the suite stayed green — while the chart stopped parsing, because an unquoted mermaid edge label ends at `(`. A string pin agrees with whatever the code now emits. Where output has to satisfy an external grammar, assert the property that grammar cares about (here: every label is quoted, no label holds a raw `"`), and re-run the real parser when the form changes. Measured against mermaid 11.16.1, a bare edge label breaks on `(`, `)`, `[`, `]`, `{`, `}`, `|` and `"`; a quoted one breaks only on `"`.
- **Never write a control character into source as a literal.** `variation.ts` held an actual NUL as the `join()` separator. It compiles and runs, and it makes git report the file as `Bin 7275 bytes` with no diff, `grep` find nothing in it while exiting 0, and every search-based edit silently miss. It was committed that way and cost a real detour to spot. Write `\u0000`.

- **A test that passes when you delete the feature is worse than no test** — it reports safety that isn't there. This bit us repeatedly: a dedup test whose input the API silently deduped for us, an edge-weight test asserting only `weight > 0`, a loop over a set that was always empty, and a casing guard protected only because this checkout lives under `/Users`. Prefer asserting a **specific expected value** over a property that holds trivially (`> 0`, `length > 0`, a loop over a possibly-empty collection). When you add a guard, delete it once and watch the test fail.
- **A shape restated by hand is a shape that will fall behind, and no restatement fails loudly.** The same mistake showed up at three altitudes. Adding a required `typeDuplication` to `Census` broke nothing at runtime, because vitest transpiles without typechecking — the three test literals that never got the field kept passing, and only `npm run typecheck` ever saw them — a step `npm test` does not cover, so a green local test run proves nothing about it. A helper annotated `(json: { cycles: { modules: string[] }[] }, …)` restated the cycle shape structurally, which erases every *other* field, so `cuts` and `residual` stopped resolving the moment they were added. Worst of the three was the assertion: `duplication + testDuplication + cycles === totalFindings` went on balancing after `typeDuplication` joined the partition, because the fixture it ran against had no type findings — and its `cycles` term was zero there too. A term omitted from a partition check is invisible exactly when it is wrong. Infer the shape rather than restating it (`<C extends { modules: string[] }>`), and check a partition against a fixture where every term is non-zero — `tests/fixtures/census/` exists to be that fixture.
- **Assert on the data structure, not the rendered report.** The report is truncated to the top findings and will happily hide a bug that drops 6% of fragments. Cache and clustering changes must be verified against cluster lists.
- **TDD.** Write the failing test, run it and watch it fail for the right reason, then implement. Several bugs in the prototypes were caught only because an invariant was asserted (e.g. "L1 never produces fewer clusters than L0" — a property that held mathematically and failed in practice, which is how the α-renaming scope bug surfaced).
- **Name a field for what it holds, or do not print it.** The tangle legend said "distinct symbols bound across the edge". It is import *sites* — the same symbol in eight files counts eight times, and re-exports count too. An agent computed distinct names, mismatched every edge of a 26-edge tangle, and concluded the tool was broken before working out the real metric. A wrong name costs more than no name, because it is believed.
- **Commit at each completed task**, and push. Progress should be visible from the commit log alone.
- Conventional commit prefixes: `feat:`, `fix:`, `test:`, `chore:`, `docs:`, `refactor:`.
- Prefer boring code. This tool runs in a loop; predictability beats cleverness.
