# Prototypes

Exploratory scripts written while researching the PRD (`../docs/PRD.md`). They are
**not** the implementation — they are the evidence behind its decisions, kept
because each one already implements an algorithm the real code needs.

Run them from the root of a TypeScript repo, passing tsconfig paths:

```bash
cd /path/to/some-typescript-repo
node ~/projects/thicket/prototypes/ladder.mjs \
  "$PWD/packages/client/tsconfig.json" \
  "$PWD/packages/server/tsconfig.json" \
  "$PWD/packages/shared/tsconfig.json"
```

They require `typescript@next` resolvable from the working directory.

| Script | What it demonstrates | PRD section |
|---|---|---|
| `probe.mjs` | TS 7.1 API access: load program, walk ASTs, resolve call signatures | §2.1, §2.2 |
| `scale.mjs` | Raw traversal throughput (2.87M nodes/sec) | §2.2 |
| `fingerprint.mjs` | Structural Merkle hashing; kind filtering; duplicate grouping | §5.1, §5.2 |
| `ladder.mjs` | Full L0/L1/L3 ladder, MinHash+LSH, ancestor–descendant exclusion | §2.5, §5.3 |
| `granularity.mjs` | Exact module resolution, adaptive granularity data, Tarjan SCC | §2.6, §7 |
| `near-miss.ts` | All-pairs near-miss census: MinHash, SimHash and embedding candidates, and the union-find chaining that ruled out §5.3 step 6 | §5.3 |
| `near-centers.ts` | Near copies of a report's printed findings, written as blind judging samples | §5.3, §11.4 |
| `placement.ts` | Where extracted code, or the symbols on a cut, can live without a new import cycle | §7.4 |
| `python-baseline.ts` | Python through the shared core with no profile rules: top findings, import cycles, stream hazards | multi-language plan, Task 1.1 |
| `python-resolve.ts`, `python-resolve-grimp.py` | The hand-written Python import resolver, checked site by site against grimp | multi-language plan, Task 1.2 |
| `go-baseline.ts` | Go through the shared core: top findings, the `if err != nil` idiom, keyed literals, propagation cost per subtree | multi-language plan, Task 1.3 |

`near-miss.ts`, `near-centers.ts` and `placement.ts` run under Bun against the real extraction
code, and take a repository directory rather than tsconfig paths:

```bash
bun prototypes/near-miss.ts /path/to/repo /tmp/out --no-embed
bun run thicket /path/to/repo --json /tmp/repo.json > /dev/null
bun prototypes/near-centers.ts /path/to/repo /tmp/repo.json /tmp/out
bun prototypes/placement.ts /path/to/repo /tmp/out
bun prototypes/python-baseline.ts /path/to/python-repo /tmp/out [--rules] [--depth 3]
PYTHONPATH=/path/to/import-root python prototypes/python-resolve-grimp.py pkg /tmp/grimp.json [--no-type-checking]
bun prototypes/python-resolve.ts /path/to/python-repo /tmp/grimp.json /tmp/out [--no-type-checking]
bun prototypes/go-baseline.ts /path/to/go-repo /tmp/out [--rules] [--depth 3]
```

`python-baseline.ts` and `go-baseline.ts` need the `web-tree-sitter` dev dependency and the matching grammar, `tree-sitter-python` or `tree-sitter-go`. Each writes `findings.md` for classifying by hand and `summary.json` with every count.

The embedding source needs Ollama on `localhost:11434` with an embedding model,
such as `nomic-embed-text`. `docs/plans/2026-11-04-near-miss.md` has the results.

## Known deviations from the PRD

These scripts predate some decisions and should not be copied verbatim:

- They use **SHA-256**; the implementation uses xxhash64 (§3).
- `ladder.mjs` still computes **L2 as a reported level**; the PRD demotes it to an
  internal token stream (§2.5).
- No caching, no incremental re-analysis, no ranking, no report emission.
- Granularity is enumerated for comparison rather than **selected adaptively** (§7.1).

## Hazards they encode

Each of these was a silently-wrong result before it was a fix. See PRD §2.4.

- `forEachChild` aborts on a truthy callback return — callbacks must not leak values.
- `declaration.path` is case-canonicalized; `getSourceFileNames()` is not.
- A file in N tsconfig projects is visited N times; dedupe by content.
- Directory depth must be measured after stripping the common prefix.
- Fuzzy matching must exclude ancestor–descendant pairs (77% of candidates).
