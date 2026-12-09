import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { openPythonProject } from "../src/extract/python/project.js";
import type { Project } from "../src/extract/ts-adapter.js";
import { initHash } from "../src/hash.js";
import { runReport } from "../src/run.js";

beforeAll(initHash);

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function scratch(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "thicket-pyre-"));
  temps.push(root);
  for (const [rel, text] of Object.entries({ "pyproject.toml": "", ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const detailsOf = (project: Project, path: string) =>
  project.importDetailsOf(project.files().find((f) => f.path === path)!);
const reexportsOf = (project: Project, path: string) =>
  project.reexportsOf(project.files().find((f) => f.path === path)!);

const UTIL = "def clamp(v): return v\ndef lerp(a, b): return a\n";

describe("Python forwarding", () => {
  it("traces a name imported through a package to the file that defines it", async () => {
    const project = await openPythonProject(
      scratch({
        "pkg/__init__.py": "from pkg.util import clamp\n",
        "pkg/util.py": UTIL,
        "app.py": "from pkg import clamp\n",
      }),
    );
    expect(detailsOf(project, "app.py")).toEqual([
      { target: "pkg/__init__.py", symbols: 1, erased: 0, erasable: false, passThrough: 1, origin: "pkg/util.py" },
    ]);
  });

  it("forwards nothing a package declares itself, imports for type checking, or imports in a function", async () => {
    const project = await openPythonProject(
      scratch({
        "pkg/__init__.py": [
          "from typing import TYPE_CHECKING",
          "from pkg.util import clamp",
          "def clamp(v): return v",
          "if TYPE_CHECKING:",
          "    from pkg.util import lerp",
          "def later():",
          "    from pkg.util import lerp as late",
          "",
        ].join("\n"),
        "pkg/util.py": UTIL,
        "app.py": "from pkg import clamp, lerp, late\n",
      }),
    );
    expect(detailsOf(project, "app.py")).toEqual([
      { target: "pkg/__init__.py", symbols: 3, erased: 0, erasable: false, passThrough: 0 },
    ]);
  });

  it("explains a name through the one wildcard import, and not through two", async () => {
    const one = await openPythonProject(
      scratch({
        "pkg/__init__.py": "from pkg.util import *\n",
        "pkg/util.py": UTIL,
        "app.py": "from pkg import lerp\n",
      }),
    );
    expect(detailsOf(one, "app.py")[0]).toMatchObject({ passThrough: 1, origin: "pkg/util.py" });

    const two = await openPythonProject(
      scratch({
        "pkg/__init__.py": "from pkg.util import *\nfrom pkg.more import *\n",
        "pkg/util.py": UTIL,
        "pkg/more.py": "X = 1\n",
        "app.py": "from pkg import lerp\n",
      }),
    );
    expect(detailsOf(two, "app.py")[0]).toMatchObject({ passThrough: 0 });
  });

  it("calls a file a re-export shim only when it holds nothing but imports", async () => {
    const project = await openPythonProject(
      scratch({
        "shim/__init__.py": [
          '"""Public names."""',
          "from typing import TYPE_CHECKING",
          "from shim.b import B",
          "from shim.a import A",
          "if TYPE_CHECKING:",
          "    from shim.c import C",
          '__all__ = ["A", "B"]',
          "",
        ].join("\n"),
        "shim/a.py": "A = 1\n",
        "shim/b.py": "B = 1\n",
        "shim/c.py": "C = 1\n",
        "code/__init__.py": "from code.a import A\n\ndef helper(): return A\n",
        "code/a.py": "A = 1\n",
      }),
    );
    expect(reexportsOf(project, "shim/__init__.py")).toEqual(["shim/a.py", "shim/b.py", "shim/c.py"]);
    expect(reexportsOf(project, "code/__init__.py")).toEqual([]);
  });
});

describe("a Python cycle through a package __init__.py", () => {
  it("is dissolved by importing from the defining file", async () => {
    // pkg/__init__.py imports both modules, and pkg/a.py takes `B` from the
    // package. Importing it from pkg/b.py instead removes the cycle.
    const dir = scratch({
      "pkg/__init__.py": "from pkg.a import A\nfrom pkg.b import B\n",
      "pkg/a.py": "from pkg import B\n\nA = B + 1\n",
      "pkg/b.py": "B = 1\n",
    });
    const { json } = await runReport({ dir, cache: false, minNodes: 5, minLines: 1 });
    expect(json.cycles).toHaveLength(1);
    expect(json.cycles[0]!.dissolves?.map((e) => [e.from, e.to, e.origin])).toEqual([
      ["pkg/a.py", "pkg/__init__.py", "pkg/b.py"],
    ]);
    expect(json.cycles[0]!.residual).toBe(1);
  });
});
