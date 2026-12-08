import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { combineProjects } from "../src/extract/composite.js";
import { openPythonProject } from "../src/extract/python/project.js";
import { openProject } from "../src/extract/ts-adapter.js";
import { buildModuleGraph } from "../src/graph/build.js";
import { homeContext, newFile } from "../src/graph/moves.js";
import { buildPackages } from "../src/graph/packages.js";
import { chooseLanguages, runReport } from "../src/run.js";
import { main } from "../src/cli.js";
import type { Project } from "../src/extract/ts-adapter.js";
import { COMPILER_OPTIONS, fixtureRoot, ORDERING_PROBE } from "./helpers.js";

// Lets one test move the grammar's version without touching the wasm files.
const grammar = vi.hoisted(() => ({ version: undefined as string | undefined }));
vi.mock("../src/extract/python/grammar.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/extract/python/grammar.js")>();
  return { ...real, grammarVersion: () => grammar.version ?? real.grammarVersion() };
});

const shop = fileURLToPath(new URL("./fixtures/python-shop", import.meta.url));
const polyglot = fileURLToPath(new URL("./fixtures/polyglot", import.meta.url));

const OPTIONS = { cache: false, minNodes: 5, minLines: 1 } as const;

afterEach(() => {
  grammar.version = undefined;
});

describe("chooseLanguages", () => {
  it("finds Python alone where there is no tsconfig", () => {
    expect(chooseLanguages({}, shop)).toEqual(["python"]);
  });

  it("finds TypeScript alone where there is no .py file", () => {
    expect(chooseLanguages({}, fixtureRoot())).toEqual(["typescript"]);
  });

  it("finds both where both are present", () => {
    expect(chooseLanguages({}, polyglot)).toEqual(["python", "typescript"]);
  });

  it("reads --config as TypeScript only", () => {
    expect(chooseLanguages({ config: "x/tsconfig.json" }, polyglot)).toEqual(["typescript"]);
  });

  it("refuses --config beside a language list without TypeScript", () => {
    expect(() => chooseLanguages({ config: "x/tsconfig.json", languages: ["python"] }, polyglot)).toThrow(
      /--language typescript/,
    );
  });

  it("honours an explicit list over detection", () => {
    expect(chooseLanguages({ languages: ["python"] }, polyglot)).toEqual(["python"]);
  });
});

describe("a Python run", () => {
  it("reports the duplicated function with its language", async () => {
    const { json } = await runReport({ ...OPTIONS, dir: shop });
    const fn = json.duplication.find((d) => d.kind === "function_definition");
    expect(fn).toMatchObject({ language: "python", level: "L0" });
    expect(fn!.occurrences.map((o) => `${o.filePath}:${o.line}`)).toEqual([
      "lib/shop/Util.py:1",
      "lib/shop/orders.py:20",
    ]);
  });

  it("counts deferred imports on the edge and in the load-time size", async () => {
    const { json, markdown } = await runReport({ ...OPTIONS, dir: shop });
    expect(json.cycles).toHaveLength(1);
    const [cycle] = json.cycles;
    expect(cycle!.modules).toEqual(["lib/shop/customers.py", "lib/shop/orders.py", "lib/shop/pricing.py"]);
    // orders -> customers is under TYPE_CHECKING, so two are circular at runtime.
    expect(cycle!.runtimeModules).toBe(2);
    // pricing -> orders is inside a function, so nothing is circular at load time.
    expect(cycle!.loadTimeModules).toBe(1);
    // The move search reads Python symbols like TypeScript ones. Moving
    // `price` and the table it reads into orders.py removes orders -> pricing.
    expect(cycle!.move).toMatchObject({
      owner: "lib/shop/pricing.py",
      seeds: ["price"],
      helpers: ["PRICES"],
      removes: [{ from: "lib/shop/orders.py", to: "lib/shop/pricing.py" }],
      home: { file: "lib/shop/orders.py", kind: "user" },
    });
    const deferred = cycle!.edges.filter((e) => e.deferred !== undefined);
    expect(deferred.map((e) => [e.from, e.to, e.deferred])).toEqual([
      ["lib/shop/pricing.py", "lib/shop/orders.py", 1],
    ]);
    expect(markdown).toContain('pricing.py -->|"1 (1 deferred)"| orders.py');
    expect(markdown).toContain("· 2 at runtime · nothing at load time");
    expect(markdown).toContain("(largest SCC: 3 modules, 2 at runtime, none at load time)");
    expect(markdown).toContain("`deferred` counts Python imports inside a function body.");
  });

  it("counts every analyzed .py file on both sides of the coverage figure", async () => {
    const { json } = await runReport({ ...OPTIONS, dir: shop });
    expect(json.scope).toEqual({ analyzed: 6, onDisk: 6, complete: true, gaps: [] });
    expect(json.excluded).toEqual({ directory: 1, name: 0, banner: 1, pattern: 0 });
  });

  it("puts the grammar in the config hash", async () => {
    const before = (await runReport({ ...OPTIONS, dir: shop })).json.configHash;
    grammar.version = "another grammar";
    const after = (await runReport({ ...OPTIONS, dir: shop })).json.configHash;
    expect(after).not.toBe(before);
  });

  it("refuses a workspace filter, which only TypeScript has", async () => {
    await expect(runReport({ ...OPTIONS, dir: shop, filter: ["app"] })).rejects.toThrow(
      /analyzes no TypeScript/,
    );
  });
});

describe("a run over two languages", () => {
  it("keeps TypeScript and Python modules apart when they share a directory", async () => {
    const ts = await openProject([`${polyglot}/tsconfig.json`], { root: polyglot });
    const py = await openPythonProject(ts.root);
    const project = combineProjects([ts, py]);
    try {
      const graph = buildModuleGraph(project, { granularity: "dir" });
      // Dir grouping strips the common prefix, so `src/` is the root module.
      expect(graph.modules).toEqual(["<root>", "python:<root>"]);
      expect(graph.moduleOf).toEqual({
        "src/base.py": "python:<root>",
        "src/base.ts": "<root>",
        "src/main.py": "python:<root>",
        "src/main.ts": "<root>",
      });
      // Both languages import within their own module, so no edge crosses.
      expect(graph.edges).toEqual([]);
      // File granularity needs no prefix: a path already names its language.
      const byFile = buildModuleGraph(project, { granularity: "file" });
      expect(byFile.edges.map((e) => [e.from, e.to])).toEqual([
        ["src/main.py", "src/base.py"],
        ["src/main.ts", "src/base.ts"],
      ]);
    } finally {
      await project.close();
    }
  });

  it("analyzes both languages in one report", async () => {
    const { json } = await runReport({ ...OPTIONS, dir: polyglot, granularity: "dir" });
    expect(json.fileCount).toBe(4);
    expect(json.moduleCount).toBe(2);
    expect(json.scope).toMatchObject({ analyzed: 4, onDisk: 4 });
  });

  it("analyzes one language when asked", async () => {
    const { json } = await runReport({ ...OPTIONS, dir: polyglot, languages: ["typescript"] });
    expect(json.fileCount).toBe(2);
  });
});

describe("combineProjects", () => {
  // A stand-in that owns files and nothing else.
  const fake = (paths: readonly string[]): Project =>
    ({
      root: "/r",
      excluded: { directory: 1, name: 0, banner: 2, pattern: 0 },
      files: () => paths.map((path) => ({ path, absPath: `/r/${path}`, contentHash: "", sourceFile: {} })),
    }) as unknown as Project;

  it("merges the file lists in code-unit order", () => {
    // ORDERING_PROBE split across two projects, so neither concatenation
    // order gives the sorted list by luck.
    const merged = combineProjects([
      fake(["a.min.ts", "a_c.ts", "alpha.ts"]),
      fake(["Util.ts", "a-b.ts", "a/c.ts", "ab.ts"]),
    ]);
    expect(merged.files().map((f) => f.path)).toEqual(ORDERING_PROBE);
    expect(merged.excluded).toEqual({ directory: 2, name: 0, banner: 4, pattern: 0 });
  });

  it("refuses two projects that claim one file", () => {
    expect(() => combineProjects([fake(["a.py"]), fake(["a.py"])])).toThrow(/two projects claim a\.py/);
  });
});

describe("opposing edges in two languages", () => {
  const temps: string[] = [];
  afterEach(() => {
    while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
  });

  it("form no cycle, because a module never mixes languages", async () => {
    // TypeScript runs a -> b and Python runs b -> a. Grouped together by
    // directory, that would read as a two-module tangle.
    const root = mkdtempSync(join(tmpdir(), "thicket-opposing-"));
    temps.push(root);
    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ["**/*.ts"] }),
      "pyproject.toml": "",
      "a/x.ts": 'import { y } from "../b/y.js";\nexport const x = y;\n',
      "b/y.ts": "export const y = 1;\n",
      "a/__init__.py": "",
      "a/p.py": "P = 1\n",
      "b/__init__.py": "",
      "b/q.py": "from a.p import P\n\nQ = P\n",
    };
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    const { json } = await runReport({ ...OPTIONS, dir: root, granularity: "dir" });
    expect(json.fileCount).toBe(6);
    expect(json.moduleCount).toBe(4);
    expect(json.cycles).toEqual([]);
    // Both edges exist, in two graphs: two reachable pairs among 4 x 4.
    // Without either edge the test would pass for the wrong reason.
    expect(json.metrics.propagationCost).toBe(2 / 16);
  });
});

describe("--language", () => {
  it("rejects a language thicket does not analyze", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await main([shop, "--language", "go"])).not.toBe(0);
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain(
        "--language must be python or typescript; got go",
      );
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("the move search over Python", () => {
  it("keeps moved code out of a package __init__.py", async () => {
    // `discounted` imports `clamp` through `pkg/__init__.py`, which makes that
    // file a home the moved code already reaches. It runs on every import of
    // the package, so the search must pick the user instead.
    const dir = fileURLToPath(new URL("./fixtures/python-moves", import.meta.url));
    const { json } = await runReport({ ...OPTIONS, dir });
    expect(json.cycles.map((c) => c.move)).toMatchObject([
      { owner: "pkg/pricing.py", seeds: ["discounted"], home: { file: "pkg/orders.py", kind: "user" } },
    ]);
  });

  it("names a new file with the owner's extension", () => {
    const ctx = homeContext(["pkg/owner.py"], () => [], buildPackages(["pkg/owner.py"], () => [], () => undefined));
    expect(newFile("pkg/owner.py", "tagged", [], ctx)).toBe("pkg/tagged.py");
    expect(newFile("src/owner.tsx", "tagged", [], ctx)).toBe("src/tagged.tsx");
  });
});
