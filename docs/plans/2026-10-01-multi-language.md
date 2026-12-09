# Multi-Language Support Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Analyze Python and Go repositories. Keep one shared core for clustering, the module graph, ranking, the cache and the report.

**Architecture:** Each language gets a **frontend** and a **profile**. The frontend parses files and resolves imports. The profile holds the rules that today name TypeScript syntax kinds directly. TypeScript keeps tsgo. Go uses its own standard-library parser. Python uses tree-sitter. Import resolution for Go and Python is hand-written and needs no toolchain.

**Read first:** `docs/PRD.md` §2.3, §4.1 and §5. AGENTS.md §1, §3, §4, §4b, §5 and §7. Most of the work in this plan is re-deriving AGENTS.md §4 for each new language.

**Status:** Phases 0 and 1 are done. D1 was revised on 2026-12-08: Phases 2 and 3 (Python) are built in the TypeScript codebase now. Phase 4 (Go) waits. See §0 and §0.2.

**Python is built.** Phases 2 and 3 landed on 2026-12-08, with three gaps. Task 3.3's dissolve is built: a module-level import forwards its name, and `reexportsOf` answers for a file of nothing but imports.

- `symbolsOf` feeds the move search, with no package bindings. Python has no per-package manifest, so a move can cross what a reader sees as a package boundary. On django, one move puts an auth view helper in `django/shortcuts.py`.
- The cut chooser ignores `deferred`. It still prefers a runtime edge over a deferred one. The heading's `at load time` count is the only place deferred imports change an answer.
- The report guide does not mention Python. It sits at its 7000-token budget, and the tangle preamble already explains `deferred` whenever a report prints it.

The four public samples from Task 1.1 run end to end. Poetry's 61-module tangle reads `49 at runtime · nothing at load time`.

---

## 0. Decisions

Recorded 2026-10-02.

| # | Question | Decision | Why |
|---|---|---|---|
| D1 | How far does this go in the TypeScript codebase? | Revised 2026-12-08: Phases 0 to 3. Python is built in TypeScript now. Go waits. | The first answer was Phases 0 and 1 only, because a Go rewrite would follow a Go API in TypeScript 7.1. 7.1 shipped a JavaScript API only, and Microsoft has set no date for a Go one. Phase 1 showed the Python rules are small and the resolver needs no runtime. The profile and the golden-file contract port to a rewrite, so only the parser layer would be written twice. |
| D2 | Which language comes first? | Python. | Python has real import cycles, so all three pillars apply. `if TYPE_CHECKING:` maps onto the existing type-only edge logic. It tests the shared core harder than Go does. |
| D3 | What does a repo with several languages get? | One merged report. | One file for the agent to read. Each finding names its language. Each language gets its own module graph (§3). |
| D4 | How is Go source parsed? | `go/parser` and `go/ast` from the Go standard library. | The rewrite gets an exact Go parser for free. No cgo and no grammar files. Python is the only tree-sitter language. |
| D5 | Where do Go import edges come from? | Parse `go.mod` and map import paths to directories. No Go toolchain. | The report stays a pure function of the source. `go list` would make the installed Go version an input to the report. |
| D6 | What replaces the empty cycle section for Go? | A coupling measure: propagation cost and the most depended-on packages. | Go forbids import cycles between packages. An empty section reads as "no problem found". `src/graph/metrics.ts` already computes propagation cost. |
| D7 | How are Python imports resolved? | A hand-written resolver. No Python runtime. | Pure path logic, so it ports to Go line for line. grimp would need a Python interpreter in either codebase. Validated once against grimp in Phase 1. |
| D8 | How does a Python import inside a function body count? | A new `deferred` count on the edge. | The edge exists at runtime but cannot fail at module load. Folding it into `erased` would tell the reader the edge vanishes. Printed only when it changes a number. |
| D9 | Is the Go `if err != nil` idiom filtered? | Yes. Decided 2026-12-07 from Task 1.3. | It never reaches the default top 40, because the check is shorter than depth 3's line floor. At depths 4 and 5 it is the first finding in both samples. The filter is on by default and `--include-go-idioms` turns it off. It matches a fragment that is only an err check. |
| D10 | When does Phase 0 land? | Now, as its own PR. | It changes no behavior and the determinism job checks it. |
| D11 | What format do the profile contract tests use? | Data-driven golden files. | vitest reads them now. A Go test reads the same files after the rewrite. |

### 0.2 Python in the TypeScript codebase

Recorded 2026-12-08, when D1 was revised. These adapt Phases 2 and 3 to this codebase:

- **tree-sitter runs as WASM.** `web-tree-sitter` and `tree-sitter-python` are runtime dependencies, pinned exactly. Only `src/extract/python/` imports `web-tree-sitter`, and `check:boundary` enforces it, as it does for `typescript`.
- **The grammar ships as files beside the binary.** It is located from `process.execPath`, then from `node_modules`, the same fallthrough as tsgo (AGENTS.md §7). The packaged-binary CI job runs a Python directory.
- **Profiles are chosen per file.** Shared code asks `profileFor(path)` or `profileForKind(kind)`. Python kinds carry the `py.` prefix, so a kind always names its language.
- **The move search and dissolves are TypeScript-only for now.** A Python project reports no symbols and no re-export shims, so neither proposes anything for Python. The report says so once.

### 0.1 A PRD claim to revisit

PRD §2.3 says typescript-go's packages live under `internal/` and Microsoft declined to expose them. D1 assumes TypeScript 7.1 changes that. When 7.1 ships, rewrite §2.3 and its "Go buys little" reasoning from the release itself.

---

## 1. Why this is mostly a heuristics problem

Parsing a new language is cheap. The hard part is the rules that make the report short enough to act on.

### 1.1 What is already language-neutral

- **The module graph.** `src/graph/build.ts` reads only `Project.files()`, `importDetailsOf()` and `reexportsOf()`. Tarjan, grouping, cuts and dissolves never see an AST. A frontend that fills in `ImportDetail` gets the tangle section with no changes.
- **Clustering and the cache.** Everything after `shapeFragments` sees a `ShapedFragment`. That is a kind string, a node count, a span and two hashes. `alphaRename` works on `Id:` tokens and does not care which language produced them.
- **Ranking arithmetic.** `recoverableLines`, the copy cap, spread and subsumption use only spans, paths and counts. Spans are in lines, so scores from different languages are comparable in a merged report (D3).

### 1.2 Where TypeScript leaks out of the adapter

| File | What it knows about TypeScript |
|---|---|
| `src/fingerprint/fragments.ts` | Imports `SyntaxKind`. Holds `IGNORED_KINDS`, `LITERAL_KINDS`, the `Identifier` test and the token stream format. |
| `src/report/kinds.ts` | Imports `SyntaxKind`. Holds the alias map and the type-declaration kinds behind `## Duplicated types`. |
| `src/report/callsite.ts` | Imports `SyntaxKind`. Spells about 23 kind names for `isBareCall` and the keyword-position rule. |
| `src/report/variation.ts` | `NAME_HOLDERS` lists eight TypeScript kinds, including `JsxAttribute`. |
| `src/report/rank.ts` | `TEST_PATTERN` matches `.test.ts` and `__tests__/`. |
| `src/report/markdown.ts` | Maps file extensions to code fence languages. |
| `src/cli.ts`, `src/extract/workspaces.ts` | Discovery is tsconfig and `package.json` workspaces. |

Each row is a rule AGENTS.md §4 justifies with a measurement. Every one needs an answer per language. A missing answer does not fail. It reads as agreement, which is the `NAME_HOLDERS` lesson.

---

## 2. Choosing the parser

### 2.1 Options considered

| Option | What it gives | Decision |
|---|---|---|
| tree-sitter | A concrete syntax tree for almost every language, with named fields. Grammars ship `tags.scm` and `locals.scm` queries for definitions and scopes. | **Python.** `web-tree-sitter` (WASM) for Phase 1. The rewrite needs a binding without cgo (§2.2). |
| Go standard library `go/parser`, `go/ast` | An exact Go parser with no external dependency. | **Go**, in the rewrite (D4). |
| `@ast-grep/napi` | tree-sitter plus a pattern language. | Rejected. A native addon complicates `bun build --compile`. |
| SCIP indexers (`scip-go`, `scip-python`) | Symbols, definitions and references in one standard format. | Rejected. Too heavy a step to run each loop iteration. |
| Language servers (gopls, pyright) | Definitions and references over LSP. | Rejected. Slow and stateful for a tool that runs in a loop. |
| `go list`, grimp | Exact import graphs from each language's own tools. | Rejected for the product (D5, D7). grimp is used once in Phase 1 to check the hand-written resolver. |
| Universal ASTs (Babelfish UAST, srcML, GitHub Semantic) | One schema for every language. | Rejected. Babelfish and Semantic are abandoned. A single schema erases the per-language detail the profile rules need. |
| tree-sitter for TypeScript too | One parser everywhere. | Rejected. PRD §2.3 still holds. It would also lose type-only edges and re-export origins. |

No maintained standard for a language-agnostic AST exists. tree-sitter is the common denominator.

### 2.2 Consequences for distribution and determinism

- **The Python grammar ships as a file.** It sits beside the binary, the same way tsgo's `lib.*.d.ts` files do. AGENTS.md §7 applies in full.
- **The rewrite needs tree-sitter without cgo.** The common Go bindings use cgo, which breaks building every platform from one host. Running the WASM grammar under `wazero` avoids cgo. Its maturity is unchecked. Task 1.4 checks it.
- **The grammar version joins the config hash.** A new grammar can change the tree, so it can change the report (AGENTS.md §5).
- **No external toolchain is an input.** D5 and D7 keep the report a pure function of `(source content, config, thicket version)`.

---

## 3. Target interfaces

These are sketches. Phase 0 discovers the real shape. The rewrite ports it to Go.

```ts
/** One per language. Owns all contact with that language's parser. */
interface LanguageFrontend {
  id: "typescript" | "go" | "python";
  /** Finds projects under a directory: tsconfig, go.mod, pyproject.toml. */
  discover(dir: string): Promise<ProjectSpec[]>;
  open(spec: ProjectSpec, opts: OpenProjectOptions): Promise<Project>;
  profile: LanguageProfile;
}

/** What fragment extraction walks. Replaces the TypeScript `SourceFileNode`. */
interface SyntaxTree {
  root: Node;                       // structural Node from src/extract/types.ts
  text: string;
  lineOf(pos: number): number;      // replaces getLineAndCharacterOfPosition
}

/** The rules downstream code asks about. Keyed on namespaced kind strings. */
interface LanguageProfile {
  kindName(node: Node): Kind;              // the only place a kind is named
  isIgnoredKind(kind: Kind): boolean;      // fragments.ts IGNORED_KINDS
  isLiteralKind(kind: Kind): boolean;      // fragments.ts LITERAL_KINDS
  isIdentifierKind(kind: Kind): boolean;
  isNameHolder(kind: Kind): boolean;       // variation.ts NAME_HOLDERS
  isTypeDeclKind(kind: Kind): boolean;     // kinds.ts, ## Duplicated types
  isBareCall(tokens: readonly string[]): boolean;  // callsite.ts
  isTestPath(path: string): boolean;       // rank.ts TEST_PATTERN
  fenceLanguage(path: string): string;     // markdown.ts
}
```

Rules for the interface:

- **Kinds are namespaced, except TypeScript's.** A kind from one language must never hash the same as a kind from another. Python and Go kinds carry a prefix, as `py.call` or `go.CallExpr`. TypeScript kinds stay bare.
  - **Bare TypeScript kinds keep every finding ID.** Kind names enter the L0 and L1 hashes. Those hashes are the cluster IDs behind every printed `THK-DUP` ID, and they break score ties. A `ts` prefix would change every ID and reorder ties, and no display-time stripping can undo that.
  - **The separator is a dot, not a colon.** A colon marks a value token, as `Id:name` or `StringLiteral:"x"`. `isLiteralValue` in `src/report/callsite.ts` relies on that. A `py:call` kind would read as a literal value.
  - **No prefixed kind can collide with a bare one.** Every TypeScript kind name is letters and digits only. Task 0.2 pins that with a test.
  - Merged reports (D3) then cluster correctly with no special case.
- **A frontend refines a kind with node context before the kind enters the stream.** Some rules cannot be decided from a grammar kind alone. A Python class is a type declaration only if it has `@dataclass` or a `TypedDict` base. A Go `FieldList` is ignored only in parameter position. So the Python frontend writes such a class as `py.type_class`, and the Go frontend writes a parameter list as `go.Params`. This happens in `kindName(node)`, which receives the whole node. Profile predicates then stay kind-only. The token stream carries the distinction, so the hashes see it too.
- **Graph nodes are namespaced by language.** Each language builds its own module graph. Python and Go module ids carry a prefix, as `py:src/a`. TypeScript module ids stay bare, because cycle finding IDs hash the module names. Merging the graphs under directory grouping would invent cycles. A TypeScript edge `a → b` and a Python edge `b → a` form an SCC that neither language has. The guard that refuses a cut with no file-level cycle beneath it would hide the cut, but the false SCC would still be reported.
- **TypeScript keeps matching by enum value inside its profile.** The `SyntaxKind` alias hazard (AGENTS.md §3) stays sealed in the TypeScript profile. Nothing outside it sees a numeric kind.

`Project` keeps its graph methods. `ImportDetail` gains `deferred` for Python (D8). `erased` is always 0 for Go.

`FileHandle.sourceFile` cannot stay. It is a TypeScript `SourceFileNode`, so a Python frontend has nothing to put there. It becomes a `SyntaxTree`:

- `Node` in `src/extract/types.ts` is already structural: a numeric kind, children, start, end and text. A tree-sitter node fits it, with its grammar symbol id as the kind. A `go/ast` node fits it in the rewrite.
- `lineOf(pos)` replaces `getLineAndCharacterOfPosition`, which is the one other TypeScript call fragment extraction makes.
- Extraction names every node through `profile.kindName(node)`. #21 already routes it there, so extraction never reads a kind name off the node itself.

The `forEachChild` abort hazard (AGENTS.md §3) belongs to the TypeScript tree. Each frontend's `Node` must visit every child, and the golden-file contract checks it.

---

## Phase 0: Seal TypeScript syntax behind a profile

**In the TypeScript codebase, now (D10).** No behavior change. The determinism job and every reference report stay byte-identical.

### Task 0.1: Extract the TypeScript profile

**Files:**
- Create: `src/lang/typescript/profile.ts`
- Modify: `src/fingerprint/fragments.ts`, `src/report/kinds.ts`, `src/report/callsite.ts`, `src/report/variation.ts`, `src/report/rank.ts`, `src/report/markdown.ts`

**Steps:**
1. Move `IGNORED_KINDS`, `LITERAL_KINDS`, `NAME_HOLDERS`, the type-declaration kinds, `TEST_PATTERN` and the fence map into the profile. Move the comments that justify them too.
2. Callers import the TypeScript profile directly. Passing it as an argument would serve a second language, and D1 keeps that out of this codebase. The `LanguageProfile` interface is the deliverable the rewrite ports.
3. After the move, `grep -rn "SyntaxKind\|typescript/unstable" src` must match only `src/extract/` and `src/lang/typescript/`.
4. Add that grep to CI next to the `localeCompare` check.

**Verify:** `bun run typecheck`, `bun run test`, and the determinism job. Diff a reference report against `main`. It must be empty.

### Task 0.2: Pin the TypeScript kind alphabet

**Files:**
- Create: `tests/lang/kind-alphabet.test.ts`

TypeScript kinds stay bare (§3), so this task changes no hash, no finding ID and no cache row. It pins the property that makes bare kinds safe beside prefixed ones.

**Steps:**
1. Write a test that calls `typescript.kindName` for every `SyntaxKind` value, plus one value outside the enum.
2. Assert every name matches `/^[A-Za-z][A-Za-z0-9]*$/`. That rules out `.` and `:`, so no TypeScript kind can collide with `py.call` or read as a value token.
3. Assert the out-of-enum value names as `Unknown<n>`, the fallback in the profile.

**Verify:** Change the fallback to `Unknown:<n>` once and watch the test fail. The reference report diff is empty by construction.

### Task 0.3: Write the profile contract as golden files

**Files:**
- Create: `tests/lang/contract/<language>/<case>/` with `input.<ext>` and `expected.json`
- Create: `tests/lang/profile-contract.test.ts`

Each case is a directory, so a Go test runner can read the same files after the rewrite (D11). `expected.json` holds the L0 and L1 token streams and every profile verdict for the input. It also names the AGENTS.md §4 lesson the case guards. Initial TypeScript cases:

- A field name is a name holder. Two shapes that differ only in field names report drift.
- A literal's value enters the L0 stream. `f(2)` and `f(3)` differ at L0.
- Template string content enters the L0 stream.
- A single call to a shared helper is a bare call. A call with a body argument is not.
- A test file is recognized by its path, and `latest/attest.ts` is not.

The vitest runner iterates the directories in `compareStrings` order. Delete each guard once in the TypeScript profile and watch its case fail.

---

## Phase 1: Measure before designing

**In the TypeScript codebase, now (D1).** Prototype scripts only, in `prototypes/`. They are not the implementation. Every Phase 2 to 4 decision cites a number from here, as the PRD does.

### Task 1.1: Python baseline

**Files:**
- Create: `prototypes/python-baseline.ts`

**Steps:**
1. Parse a sample Python repository with `web-tree-sitter` and the Python grammar.
2. Emit L0 and L1 token streams with no profile rules at all. Named nodes become kinds, prefixed `py.`. Identifiers and literals follow the current `Id:` and literal token forms.
3. Feed `clusterFragments` and the ranker. Record the top 40 findings.
4. Classify each finding as actionable, idiom, or noise. Record the counts.

**Questions to answer:**
- How often does `self.x = x` in `__init__` reach the top 40?
- Do f-string contents reach the token stream? This is the `TemplateHead` hazard again. Check `f"a{x}"` against `f"b{x}"`.
- How many import cycles does the sample have at file and directory granularity? How many survive once `if TYPE_CHECKING:` imports are dropped? How many once function-body imports are dropped (D8)?

### Task 1.1 results

Run 2026-12-07 with `prototypes/python-baseline.ts` at depth 3. The samples are public, so they are named and pinned:

| Sample | Commit | `.py` files | Test files | Production candidates | Test candidates | Run time |
|---|---|---|---|---|---|---|
| poetry | `3cc663a7` | 452 | 258 | 91 | 498 | 1.7 s |
| django | `5af01c5d` | 2943 | 2022 | 1113 | 4307 | 12.9 s |

Run time includes tree-sitter parsing under Bun.

#### The top 40, classified by hand

| Sample | Rules | Actionable | Idiom | Noise |
|---|---|---|---|---|
| poetry | none | 15 | 7 | 18 |
| poetry | `--rules` | 23 | 8 | 9 |
| django | none | 21 | 14 | 5 |
| django | `--rules` | 21 | 14 | 5 |

`--rules` applies only the TypeScript profile's direct analogues. Imports and parameter lists never become fragments. Nothing under `if TYPE_CHECKING:` does either. It removed 12 noise findings from poetry. Django's top 40 did not change, because none of its noise came from those kinds.

Per-rank verdicts, for re-judging (A actionable, I idiom, N noise):

- poetry, no rules: `A A N N I A N N A N I N I N A N N A A I N A N N A I A N A N N A A N A N N I A I`
- poetry, `--rules`, ranks 29 to 40: `A A A N N A A A I N A A`
- django: `I A N I A I A I A A A N I A I N I A A A A A N A A A I A N I A I I A A I I A A I`

**The decision gate passes for Python.** More than half of each top 40 is actionable once two rules apply. Both rules already exist for TypeScript.

#### What fills the noise and idiom slots

- **`if TYPE_CHECKING:` import blocks.** Eight of poetry's 18 noise findings. Ignoring imports is not enough. The `if` statement and its block still become fragments. The profile must ignore everything under the guard.
- **Parameter lists.** Four of poetry's noise findings. TypeScript already ignores `Parameter`.
- **A block with one statement.** Python has no braces, so a `block` holding one statement covers the same lines as the statement. The block has one more node, so `subsume` treats it as the parent. Its copies are a subset of the statement's copies, so neither cluster contains the other and both are printed. This took three django slots and one poetry slot. The frontend should not emit a fragment for a node whose span equals its only named child's span.
- **Locale data tables.** Seven django idiom slots are `DATETIME_INPUT_FORMATS` lists in sibling `conf/locale/<lang>/formats.py` files. This is a per-directory file convention. `fileRoleConvention` cannot see it, because it matches dotted suffixes only. AGENTS.md §4 explains why a whole basename must not count as a role. Leave it unless another sample shows the same shape.
- **Error-construction templates.** Eight django idiom slots are `raise ValidationError(self.error_messages[…], code=…, params=…)` and `checks.Error(…, id=…)`. The keys are identical and the values vary. Field-name drift will not remove them. They are one concept parameterized, so they may deserve their slots.

#### Answers to the plan's questions

- **`self.x = x` in `__init__`** reached the top 40 once in 80 slots: django rank 30, 10 copies. Not worth a rule.
- **f-string content reaches the stream.** `string_content` is a leaf, so `f"a{x}"` and `f"b{x}"` differ at L0. The `TemplateHead` hazard does not recur. One gap remains. `string_start` is a named leaf with no literal text, so `f"a"` and `"a"` match at L0. The profile should keep the prefix letters and drop the quote style.
- **Operators reach the stream only through anonymous nodes.** A walk over named nodes alone matches `a + 1` with `a - 1`, `and` with `or`, and `<` with `>`. The prototype keeps anonymous tokens other than brackets, commas, colons and semicolons. It does not count them as nodes, because `minNodes` was calibrated on TypeScript trees, which have no keyword nodes. Task 2.1 step 2 must do the same.
- **The shipping banner sniff cannot read `#` comments.** It saw 0 generated files in poetry where a `#` banner marks 1. Task 3.1 must extend `hasGeneratedBanner`.

#### Import cycles

Counted with `prototypes/python-resolve.ts`, which Task 1.2 checked against grimp. Each cell shows files in cycles / strongly connected components / the largest component.

| Sample | Granularity | All edges | Without `TYPE_CHECKING` | Load time only |
|---|---|---|---|---|
| poetry | file | 65 / 3 / 61 | 57 / 3 / 49 | 0 / 0 / 0 |
| poetry | directory | 25 / 3 / 21 | 21 / 1 / 21 | 17 / 1 / 17 |
| django | file | 250 / 17 / 181 | 250 / 17 / 181 | 65 / 8 / 35 |
| django | directory | 66 / 4 / 55 | 66 / 4 / 55 | 58 / 8 / 35 |

"Load time only" drops imports inside a function body as well.

- **D8 holds.** Poetry has a 49-file runtime tangle and no cycle at module load. Function-body imports break every one. Folding deferred edges into runtime would report a load-time failure risk that does not exist. Dropping them would hide a 49-file tangle.
- **Django has real load-time cycles.** 65 files in 8 components survive with deferred imports dropped.
- **`TYPE_CHECKING` use varies by codebase.** Poetry has 405 guarded imports and django has 3. The type-only edge logic carries over, but some repositories will barely use it.
- **Import counts.** Poetry: 999 runtime, 405 type-only, 108 deferred. Django: 15632 runtime, 3 type-only, 371 deferred. Each name in a `from` import counts as one import site.

### Task 1.2: Python resolver check

**Files:**
- Create: `prototypes/python-resolve.ts`

Write the D7 resolver as a prototype. Cover `pyproject.toml` roots, the `src/` layout, relative imports, `__init__.py` and namespace packages. Compare its edges against grimp on the same sample. Record every disagreement and its cause. This is the only place grimp is used.

### Task 1.2 results

Run 2026-12-07 with grimp 3.20. `prototypes/python-resolve.ts` is the resolver. `prototypes/python-resolve-grimp.py` dumps grimp's edges. Each edge is keyed on importer, imported module and line. External packages are left out on both sides.

**The resolver now agrees with grimp on every import site in four samples.**

| Sample | Commit | Layout | Relative imports | grimp sites | Agree | Without `TYPE_CHECKING` |
|---|---|---|---|---|---|---|
| poetry | `3cc663a7` | `src/`, namespace package | 0 | 632 | 632 | 530 of 530 |
| django | `5af01c5d` | top directory | 256 | 3332 | 3332 | 3332 of 3332 |
| sqlalchemy | `99a14215` | `lib/`, declared in `pyproject.toml` | 6232 | 6369 | 6369 | 4787 of 4787 |
| pydantic | `25159a92` | top directory, namespace packages | 250 | 328 | 328 | 250 of 250 |

"Without `TYPE_CHECKING`" compares against grimp with `exclude_type_checking_imports`. It checks the type-only classification as well as the targets.

#### Disagreements found, and their fixes

Three causes, all fixed in the prototype:

1. **A `from` import with several names.** In `from a import b, c`, where `b` is a submodule and `c` is not, the first resolver recorded only `a.b`. Python runs `a` for `c` too. Each name is now decided on its own. This added 6755 import sites to django, and moved its load-time cycles from 63 files in 7 components to 65 in 8.
2. **Module names that are not identifiers.** Django migrations are named `0001_initial.py`. No `import` statement can name them, but Django loads them through `importlib`. Their own imports are real edges, 62 of django's. A module segment now accepts any of `[A-Za-z0-9_]`.
3. **A package directory declared to the build backend.** sqlalchemy's code is in `lib/`, and only `[tool.setuptools.packages.find] where = ["lib"]` says so. None of its 6369 sites resolved. The resolver now reads setuptools (`packages.find.where`, `package-dir`, `package_dir` in `setup.cfg`), Poetry (`packages[].from`) and Hatch (wheel `packages`).

One difference remains and is not a disagreement. grimp lists poetry's top package `poetry` as a module. It is a namespace package with no file, so it runs no code and no edge can point at it.

#### Decisions for Task 3.2

- **D7 holds.** Pure path logic matches grimp exactly once it reads the build configuration. No Python runtime is needed.
- **The rewrite needs a TOML parser.** The prototype uses Bun's. The build configuration is part of the input, so the parser's version joins the config hash.
- **A layout declared only in `setup.py` is missed.** `setup.py` is code. None of the four samples does this. The report should say when a `setup.py` exists with no declarative layout beside it.
- **Tests beside `src/` resolve from the project directory.** When `src/` is a root, the directory holding `pyproject.toml` is a root too, at lower priority. So `tests/test_x.py` is `tests.test_x`, and `src/pkg/x.py` is still `pkg.x`. grimp analyzes one package, so this rule was not checked against it.

### Task 1.3: Go baseline

**Files:**
- Create: `prototypes/go-baseline.ts`

Same steps as Task 1.1, with the tree-sitter Go grammar and the `go.` prefix. The rewrite uses `go/ast` (D4), but token streams from both parsers are close enough to answer these questions:

- How many of the top 40 are `if err != nil { return …, err }`? The answer decides D9.
- Do keyed struct literals need to be name holders? Count the findings whose copies differ only in field keys.
- What does propagation cost look like on the sample at package granularity (D6)? Does it separate well-layered packages from coupled ones?

### Task 1.3 results

Run 2026-12-07 with `prototypes/go-baseline.ts` at depth 3 unless stated. The samples are public, so they are named and pinned:

| Sample | Commit | `.go` files | Test files | Generated | Production candidates | Test candidates | Run time |
|---|---|---|---|---|---|---|---|
| cli/cli | `eeff197f` | 1131 | 459 | 25 | 1056 | 3220 | 10.4 s |
| prometheus | `24980420` | 773 | 306 | 9 | 1740 | 3288 | 15.1 s |

Run time includes tree-sitter parsing under Bun. `vendor/` is skipped. The tree-sitter Go grammar stands in for `go/ast` (D4). The trees differ in kind names, not in what a fragment covers.

#### The top 40, classified by hand

| Sample | Rules | Actionable | Idiom | Noise |
|---|---|---|---|---|
| cli/cli | none | 22 | 15 | 3 |
| cli/cli | `--rules` | 23 | 15 | 2 |
| prometheus | none | 25 | 6 | 9 |
| prometheus | `--rules` | 25 | 6 | 9 |

`--rules` applies the direct analogues of the TypeScript profile's `IGNORED_KINDS`:

- `ImportDeclaration` and its parts map to `import_declaration`, `import_spec_list` and `import_spec`.
- Go has no export clause. `package_clause` is the nearest boilerplate, so it is ignored too.
- `Parameter` maps to `parameter_declaration` and `variadic_parameter_declaration`. Their list, `parameter_list`, is ignored too, as `parameters` is for Python.
- Go has no destructuring, so the binding-pattern kinds have no analogue.

The rules removed one import block from cli/cli. They changed nothing in prometheus.

Per-rank verdicts, for re-judging (A actionable, I idiom, N noise):

- cli/cli, no rules: `A I A I A A I A I I A I A I A I I A A A A A N A I I A N A I A A I I A A A A N I`
- cli/cli, `--rules`, ranks 39 and 40: `I A`. Ranks 1 to 38 are unchanged.
- prometheus: `A A A A A N A N A I A A I N A A A N A A A N A A A A A A I A N N I A N I N I A A`

**The decision gate passes for Go.** Over half of each top 40 is actionable with no Go-specific rule at all.

#### What fills the noise and idiom slots

- **An L1 method beside the L0 finding for its own body.** Six of prometheus's nine noise slots. `Histogram` and `FloatHistogram` define methods with identical bodies. The receiver types differ, so the method matches only at L1, and its body matches at L0. `subsume` lets an L0 parent absorb an L1 child, not the reverse, so both are printed. Go hits this often because methods are specialized by receiver type. It is a shared-core gap, not a profile rule. TypeScript would show it for two functions that differ only in name.
- **Other redundancy.** The remaining three prometheus noise slots and two cli/cli slots are an L1 finding beside an L0 subset of it, or a statement wrapping a call that is already a finding.
- **cobra command definitions.** 14 of cli/cli's 15 idiom slots are `NewCmdX` functions or `cmd := &cobra.Command{…}` literals. Every subcommand declares one, and the strings vary. This is a framework convention like Storybook's `const meta`. The files are named `list.go` and `delete.go`, with no dotted role suffix, so `fileRoleConvention` cannot see it. No language-wide rule removes it.
- **Metric and option literals.** Prometheus spends four idiom slots on `prometheus.NewGauge(prometheus.GaugeOpts{Name: …, Help: …})` (181 copies) and `refresh.NewDiscovery(refresh.Options{…})` (22 copies). The second is already a shared helper called with configuration.
- **Build-constraint variants.** One prometheus slot holds a 42-line `fsTypes` map in `statfs_linux_386.go` and `statfs_uint32.go`. Their `//go:build` lines exclude each other, so no build compiles both. Task 4.3 ignores build constraints, and this is the cost: one slot in 80. Two other findings pair files under the same build tag. Those are real duplicates.

#### Answers to the plan's questions

- **`if err != nil { return …, err }` never reaches the default top 40.** The check is 3 lines, and depth 3 sets `minLines` to 4. No err check becomes a fragment on its own. 2 of cli/cli's top 40 and none of prometheus's are mostly err handling, and both are real duplicated functions. At deeper presets the idiom takes rank 1:

  | Sample | Depth | Slots | Err-check findings | Rank of the first | Its copies |
  |---|---|---|---|---|---|
  | cli/cli | 4 | 80 | 6 | 1 | 595 in 188 files |
  | cli/cli | 5 | 200 | 18 | 1 | |
  | prometheus | 4 | 80 | 4 | 1 | 362 in 136 files |
  | prometheus | 5 | 200 | 22 | 1 | |

  Counts are with `--rules`. An err-check finding is a fragment that opens with `if err != nil {` (or `if x, err := …; err != nil {`) and holds nothing else.

- **Keyed struct literals should be name holders, but the top 40 barely notices.** A key in a composite literal is an `identifier` under `keyed_element`, so L1 α-renames it, and `{Name: a}` matches `{Mode: a}`.

  | Sample | Production L1 findings whose copies differ in literal keys | Of those, keys only | In the top 40 |
  |---|---|---|---|
  | cli/cli | 100 | 3 | 0 |
  | prometheus | 163 | 4 | 1 |

  The one top-40 case is the 181-copy `GaugeOpts` finding, an idiom. Treat `keyed_element` keys as name holders for the same reason `PropertyAssignment` is one. String keys in map literals are literals, so L1 already drops them.

- **Propagation cost separates layered packages from coupled ones, but only within a subtree.** The whole-graph figure says little. It is 0.073 for cli/cli (337 packages, 1878 edges) and 0.093 for prometheus (122 packages, 536 edges). Removing packages that nothing imports moves prometheus to 0.079 and leaves cli/cli at 0.073. Per subtree, holding at least 5 packages:

  | Sample | Subtree | Packages | Propagation cost |
  |---|---|---|---|
  | prometheus | `promql` | 5 | 0.400 |
  | prometheus | `tsdb` | 13 | 0.249 |
  | prometheus | `discovery` | 32 | 0.110 |
  | prometheus | `util` | 31 | 0.002 |
  | cli/cli | `internal/codespaces` | 6 | 0.361 |
  | cli/cli | `internal` | 40 | 0.059 |
  | cli/cli | `pkg/cmd` | 260 | 0.013 |

  `util` is a set of independent leaves. `pkg/cmd` is 260 subcommands that import shared code and not each other. `promql` and `tsdb` are where a change spreads. The most depended-on packages are leaves in both samples: `internal/ghinstance` reaches 282 dependents in cli/cli, with 19 direct, and `pkg/iostreams` reaches 278, with 203 direct. In prometheus, `util/features` reaches 61, with 10 direct, and `model/labels` reaches 50, with 32 direct. Task 4.4 should report propagation cost per subtree, not one number.

#### Stream probes

Every probe separates at L0: string content, `+` against `-`, `&&` against `||`, `<` against `>`, a raw string against an interpreted one, and two rune literals. Go has no template strings, so the `TemplateHead` hazard has no analogue. Quote tokens are anonymous nodes. The stream keeps them, which is what separates `` `a` `` from `"a"`.

#### The package graph

- **Zero cycles in both samples**, as Go requires. This checks the resolver.
- **Generated files.** The shipping banner sniff caught all 34 files that carry Go's `// Code generated … DO NOT EDIT.` line. Its "generated by" pattern covers them. Task 4.1 needs no change for this.
- **A fixture can claim the root's module path.** A test `go.mod` under `.github/codeql/` in cli/cli declares `github.com/cli/cli/v2`. Before the shallowest directory won the tie, 1932 of cli/cli's imports did not resolve. The resolver keeps the shallowest `go.mod` for a duplicate path and counts the rest. 7 internal imports in cli/cli still resolve to no package. Prometheus has none.
- **External test packages.** cli/cli has 25 `package x_test` files and prometheus 17. Test files stay out of the graph, so they add no edges.

#### D9 recommendation

Build the `if err != nil` filter, on by default, with `--include-go-idioms` to turn it off. It never fires at the default depth, so the default report is unchanged. At depths 4 and 5 it removes the first finding in both samples, and up to 22 of 200 slots. The filter matches a fragment that is only an err check: one `if` on `err != nil`, whose body returns or wraps `err`. It must not match a function that merely contains err checks. Those were real duplication in every case judged here.

### Task 1.4: tree-sitter without cgo

**Files:**
- Create: `prototypes/wazero-tree-sitter/` (a small Go program)

Parse one Python file in Go through the WASM grammar under `wazero`. Record whether it works, the parse time against `web-tree-sitter`, and the binary size. If it fails, record what a cgo build would cost the cross-build matrix.

### Task 1.5: Write up the measurements

**Files:**
- Modify: `docs/PRD.md` (new section on multi-language support)

Record the numbers that justify each Phase 2 to 4 decision. Anonymize per AGENTS.md §6. Keep only the figures that justify a decision.

**Decision gate:** If the baseline top 40 for a language is mostly actionable with a small idiom list, it goes into the rewrite. If it is mostly noise that no rule separates, stop and report that.

---

## Phases 2 to 4: Design for the Go rewrite

These phases are not built in TypeScript (D1). They record the design so the rewrite starts from decisions, not from questions. File paths name responsibilities, not final Go package paths.

## Phase 2: Shared frontend plumbing

### Task 2.1: Python syntax layer

1. Wrap tree-sitter behind the same `walk` contract `src/extract/traverse.ts` provides. Fragment extraction then stays one function.
2. Include anonymous nodes that carry text a fragment depends on. An operator such as `+` against `-` must change L0. Write the test first.
3. Locate the grammar from the executable's own path, then fall back. Mirror `tsgo-path.ts`, including the fallthrough order.
4. Pin the grammar version exactly and add it to the config hash.

### Task 2.2: Language selection and the merged report

1. Discovery runs every frontend's `discover` over the directory. A repository with `pyproject.toml` and `tsconfig.json` yields both.
2. Add `--language <id>`, repeatable, to restrict analysis. It joins the config hash.
3. `--config <tsconfig>` keeps working and implies `--language typescript`.
4. Sort discovered projects with the ordering rule from AGENTS.md §1. Test it with adversarial data.
5. Emit one report (D3). Every finding names its language. Findings from all languages share the slot budget, ranked on the same arithmetic.
6. Build one module graph per language, with namespaced module ids (§3). Run Tarjan on each. The tangle section lists the SCCs from all of them. Add a fixture where two directories each hold TypeScript and Python files with opposing edges. Assert it reports no cycle.

## Phase 3: Python

### Task 3.1: Python profile

Fill every `LanguageProfile` method. Pass every golden-file case. Expected answers, to be confirmed by Task 1.1:

- **Test paths:** `test_*.py`, `*_test.py`, `tests/`, `conftest.py`.
- **Name holders:** `keyword_argument`, `pair` keys in dict literals, class-body assignments.
- **Literals:** `string` including f-string content, `integer`, `float`, `true`, `false`, `none`. Apply the keyword-position rule from `callsite.ts`: `None` as a keyword argument value is data. `None` inside an expression is not.
- **Type declarations:** the frontend writes a class as `py.type_class` when it is decorated `@dataclass` or derives `TypedDict`, `NamedTuple`, `Protocol` or `BaseModel` (§3). The profile marks `py.type_class` as a type kind. Bases are matched by name, since tree-sitter cannot resolve them.
- **Generated code:** `_pb2.py` banners. Confirm the existing sniff catches them.

### Task 3.2: Python import resolution

Port the Task 1.2 resolver (D7).

1. Find import roots from `pyproject.toml`, a `src/` layout, or the repository root.
2. Resolve absolute and relative imports to repo-relative files. Handle `__init__.py` and namespace packages.
3. Resolve every import before any walk runs. Import lookup during a walk stays synchronous and fails loudly on an unresolved specifier (AGENTS.md §2).
4. An import of a third-party package resolves to nothing and is not an edge.

### Task 3.3: Python edge kinds

| Python form | Fails at module load? | Maps to |
|---|---|---|
| Top-level `import x` | Yes | runtime edge |
| Inside `if TYPE_CHECKING:` | No, never executed | `erased`, as `import type` today |
| Inside a function body | No, deferred | `deferred` (D8) |

The edge label prints `deferred` beside `type` only when it is non-zero. The cycle section reports a third component count, with deferred edges dropped, only when it differs from the runtime count.

An `__init__.py` that only re-exports fills `reexportsOf`. The dissolve rule applies as written: dissolve only when the origin lives in another module.

## Phase 4: Go

### Task 4.1: Go profile

Fill every method against `go/ast` node types. Pass every golden-file case. Expected answers, to be confirmed by Task 1.3:

- **Test paths:** `_test.go`, `testdata/`.
- **Name holders:** `KeyValueExpr` keys in composite literals, struct `Field` names, interface method names.
- **Type declarations:** `TypeSpec` with a `StructType` or `InterfaceType`.
- **Ignored kinds:** `ImportSpec`, the package clause, and `go.Params`. The frontend writes a `FieldList` in parameter position as `go.Params` (§3).
- **Generated code:** the existing banner sniff already matches `// Code generated … DO NOT EDIT.` Add a golden-file case to prove it.

### Task 4.2: The `if err != nil` idiom

Build this only if Task 1.3 shows the idiom crowding the top 40 (D9). If built, it is on by default. `--include-go-idioms` turns it off (AGENTS.md §4b). It joins the config hash. The Omitted preamble names it as the mechanism and counts only removed findings that would have reached a printed slot.

### Task 4.3: Go module graph

1. Read the module path and `replace` directives from `go.mod`. Read `go.work` if present (D5).
2. An import path under the module path maps to a directory. That directory is the package.
3. `symbols` counts selector uses of the imported package in the file. `erased` is always 0. `reexportsOf` is always empty.
4. Build constraints (`//go:build`, `_linux.go` suffixes) are ignored for v1, so every file is analyzed. The report says so in one line.

### Task 4.4: Coupling in place of cycles

The cycle section for Go is replaced (D6):

- One line states that Go forbids import cycles between packages.
- Propagation cost at package granularity, from `src/graph/metrics.ts`.
- The most depended-on packages, with direct and transitive dependent counts.

Never print an empty section with no explanation.

---

## Out of scope

- Languages beyond Python and Go.
- Python and Go frontends in the TypeScript codebase (D1).
- Type information for Python. tree-sitter has none. Any rule that needs a type stays TypeScript-only, and the profile says so.
- Cross-language duplication. Namespaced kinds make it impossible by construction.
- L3 MinHash for new languages. It inherits whatever L3 does for TypeScript.

## Risks

- **Silent gaps in a profile.** A missing name holder or literal kind does not error. It produces confident wrong output. The golden-file contract is the main defense. Each new language needs its own adversarial cases as well.
- **Idiom filters as tuning to one repository.** Base each filter on a language-wide convention, not on one sample. AGENTS.md §4 makes the same point about banners against filename lists.
- **Hand-written resolvers drift from the real toolchain.** D5 and D7 trade exactness for determinism. Task 1.2 measures the gap for Python. Go build constraints are a known gap (Task 4.3).
- **The rewrite depends on TypeScript 7.1.** If the Go API slips or ships without what thicket needs, D1 needs revisiting. Phases 0 and 1 are useful either way.
