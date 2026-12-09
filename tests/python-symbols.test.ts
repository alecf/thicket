import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { initHash } from "../src/hash.js";
import { openPythonProject } from "../src/extract/python/project.js";
import type { FileSymbols } from "../src/extract/types.js";

beforeAll(initHash);

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

/** Symbols of `main.py` in a scratch package beside the given files. */
async function symbolsOf(files: Record<string, string>, path = "app/main.py"): Promise<FileSymbols> {
  const root = mkdtempSync(join(tmpdir(), "thicket-pysym-"));
  temps.push(root);
  const all = { "pyproject.toml": "", "app/__init__.py": "", ...files };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const project = await openPythonProject(root);
  const handle = project.files().find((f) => f.path === path)!;
  return project.symbolsOf(handle);
}

const at = (text: string, needle: string) => text.indexOf(needle);

describe("Python symbolsOf", () => {
  it("binds each imported name to the file it comes from", async () => {
    const main = [
      "import app.util",
      "import app.util as u",
      "from app.util import helper, OTHER as other",
      "from app import util",
      "from . import util as rel",
      "from typing import TYPE_CHECKING",
      "if TYPE_CHECKING:",
      "    from app.models import Model",
      "def f():",
      "    from app.models import late",
      "    return late",
      "",
    ].join("\n");
    const s = await symbolsOf({
      "app/main.py": main,
      "app/util.py": "def helper(): pass\nOTHER = 1\n",
      "app/models.py": "class Model: pass\nlate = 1\n",
    });
    expect(s.bindings).toEqual([
      { local: "app", exported: "*", target: "app/util.py", typeOnly: false },
      { local: "u", exported: "*", target: "app/util.py", typeOnly: false },
      { local: "helper", exported: "helper", target: "app/util.py", typeOnly: false },
      { local: "other", exported: "OTHER", target: "app/util.py", typeOnly: false },
      { local: "util", exported: "*", target: "app/util.py", typeOnly: false },
      { local: "rel", exported: "*", target: "app/util.py", typeOnly: false },
      { local: "Model", exported: "Model", target: "app/models.py", typeOnly: true },
      { local: "late", exported: "late", target: "app/models.py", typeOnly: false },
    ]);
  });

  it("declares top-level functions, classes, decorated definitions and assignments", async () => {
    const main = [
      "RATE = 3",
      "a, b = 1, 2",
      "LIMIT: int = 10",
      "def one():",
      "    inner = 1",
      "    return inner",
      "@decorate",
      "def two(): pass",
      "class Plain:",
      "    field = 1",
      "type Alias = int",
      "",
    ].join("\n");
    const s = await symbolsOf({ "app/main.py": main });
    const end = (needle: string, last: string) => at(main, last) + last.length;
    expect(Object.fromEntries(s.decls)).toEqual({
      RATE: [[0, "RATE = 3".length]],
      a: [[at(main, "a, b"), end("a, b", "1, 2")]],
      b: [[at(main, "a, b"), end("a, b", "1, 2")]],
      LIMIT: [[at(main, "LIMIT"), end("LIMIT", "= 10")]],
      one: [[at(main, "def one"), end("def one", "return inner")]],
      // The decorator moves with the function it decorates.
      two: [[at(main, "@decorate"), end("@decorate", "def two(): pass")]],
      Plain: [[at(main, "class Plain"), end("class Plain", "field = 1")]],
      Alias: [[at(main, "type Alias"), end("type Alias", "type Alias = int")]],
    });
    // A local inside a function is not a module-level declaration.
    expect(s.decls.has("inner")).toBe(false);
    expect(s.decls.has("field")).toBe(false);
  });

  it("names type declarations, and calls a file of them types-only", async () => {
    const types = [
      "from dataclasses import dataclass",
      "from typing import TYPE_CHECKING, TypedDict",
      '"""Shapes shared by the app."""',
      "if TYPE_CHECKING:",
      "    from app.other import Thing",
      "@dataclass",
      "class Point:",
      "    x: int",
      "class Row(TypedDict):",
      "    id: int",
      "type Id = int",
      "",
    ].join("\n");
    const s = await symbolsOf({ "app/main.py": types });
    expect([...s.typeNames].sort()).toEqual(["Id", "Point", "Row"]);
    expect(s.typesOnly).toBe(true);

    const mixed = await symbolsOf({ "app/main.py": `${types}def f(): pass\n` });
    expect(mixed.typesOnly).toBe(false);
  });

  it("lists every identifier outside an import, at its offset", async () => {
    const main = "from app.util import helper\n\nvalue = helper(1)\n";
    const s = await symbolsOf({ "app/main.py": main, "app/util.py": "def helper(x): return x\n" });
    expect(s.uses).toEqual([
      ["value", at(main, "value")],
      ["helper", at(main, "helper(1)")],
    ]);
  });
});
