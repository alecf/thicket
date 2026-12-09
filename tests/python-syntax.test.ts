import { beforeAll, describe, expect, it } from "vitest";
import type { Parser } from "web-tree-sitter";
import { pythonParser } from "../src/extract/python/grammar.js";
import { PythonSourceFile } from "../src/extract/python/syntax.js";
import { extractFragments, type Fragment } from "../src/fingerprint/fragments.js";
import { isBareCall } from "../src/report/callsite.js";
import { python } from "../src/lang/python/profile.js";
import { profileFor, profileForKind } from "../src/lang/registry.js";

let parser: Parser;
beforeAll(async () => {
  parser = await pythonParser();
});

function fragments(text: string, minNodes = 1): Fragment[] {
  const sourceFile = new PythonSourceFile("m.py", text, parser);
  return extractFragments({ path: "m.py", absPath: "/m.py", contentHash: "x", sourceFile }, { minNodes });
}

/** The L0 stream of the largest fragment, which is the whole first statement. */
function l0(text: string): string {
  const fs = fragments(text);
  return fs.sort((a, b) => b.nodeCount - a.nodeCount)[0]!.tokensL0.join(" ");
}

describe("Python syntax layer", () => {
  it("is chosen for .py files and py. kinds", () => {
    expect(profileFor("pkg/a.py")).toBe(python);
    expect(profileFor("pkg/a.pyi")).toBe(python);
    expect(profileForKind("py.call")).toBe(python);
  });

  it("keeps operators, so arithmetic and logic differ at L0", () => {
    expect(l0("x = a + 1\n")).not.toBe(l0("x = a - 1\n"));
    expect(l0("x = a and b\n")).not.toBe(l0("x = a or b\n"));
    expect(l0("x = a < b\n")).not.toBe(l0("x = a > b\n"));
    expect(l0("x = a + 1\n")).toBe(
      'py.assignment ( Id:x ) ( py."=" ) ( py.binary_operator ( Id:a ) ( py."+" ) ( py.integer:1 ) )',
    );
  });

  it("does not count tokens as nodes", () => {
    // assignment, identifier, binary_operator, identifier, integer: five nodes.
    // The `=` and `+` tokens reach the stream and add nothing to the size.
    const top = fragments("x = a + 1\n").find((f) => f.kind === "py.assignment")!;
    expect(top.nodeCount).toBe(5);
  });

  it("writes a colon in a token so it cannot read as a literal value", () => {
    const stream = l0("if (n := f()):\n    g(n)\n");
    expect(stream).toContain('py.":="'.replace(":", "%3A"));
    expect(stream).not.toMatch(/py\."[^"]*:[^"]*"/);
  });

  it("puts f-string text and its prefix in the stream, and not the quote style", () => {
    expect(l0('x = f"a{y}"\n')).not.toBe(l0('x = f"b{y}"\n'));
    expect(l0('x = f"a"\n')).not.toBe(l0('x = "a"\n'));
    expect(l0("x = 'a'\n")).toBe(l0('x = "a"\n'));
    expect(l0('x = rb"a"\n')).toBe(l0('x = Br"a"\n'));
  });

  it("never makes a fragment of a TYPE_CHECKING guard, its block or an import", () => {
    const text =
      "from typing import TYPE_CHECKING\n" +
      "if TYPE_CHECKING:\n" +
      "    from a.b import C, D, E, F\n" +
      "    from a.c import G, H, I, J\n" +
      "import os, sys, json, re\n";
    // Two nodes and up. A lone identifier is a fragment at a floor of one, in
    // TypeScript too.
    expect(fragments(text, 2).map((f) => f.kind)).toEqual([]);
  });

  it("never makes a fragment of a parameter list", () => {
    const kinds = fragments("def f(a, b: int = 1, *c, **d):\n    return a\n").map((f) => f.kind);
    expect(kinds).not.toContain("py.parameters");
    expect(kinds).toContain("py.function_definition");
  });

  it("replaces a node by its only child when both span the same text", () => {
    // The block holds one statement. Without the collapse it is a second
    // fragment over the same lines, and the report prints both.
    const kinds = fragments("def f(x):\n    raise ValueError(x, code=1)\n").map((f) => f.kind);
    expect(kinds).not.toContain("py.block");
    expect(kinds).not.toContain("py.expression_statement");
    expect(kinds).toContain("py.raise_statement");
    // Two statements are a block worth keeping.
    const two = fragments("def f(x):\n    g(x)\n    h(x)\n").map((f) => f.kind);
    expect(two).toContain("py.block");
  });

  it("names a type-declaring class and a class-body field", () => {
    const text =
      "@dataclass\nclass A:\n    x: int = 0\n\n" +
      "class B(TypedDict):\n    y: str\n\n" +
      "class C:\n    z = 1\n    def m(self):\n        w = 2\n";
    const kinds = fragments(text).map((f) => f.kind);
    expect(kinds.filter((k) => k === "py.type_class")).toHaveLength(2);
    expect(kinds).toContain("py.class_definition");
    // `x: int = 0`, `y: str` and `z = 1`. An annotation alone is an assignment.
    expect(kinds.filter((k) => k === "py.class_field")).toHaveLength(3);
    // `w = 2` is in a method body, so it is a local, not a field.
    expect(kinds.filter((k) => k === "py.assignment")).toHaveLength(1);
    expect(python.isTypeKind("py.type_class")).toBe(true);
    expect(python.isTypeKind("py.class_definition")).toBe(false);
  });

  it("reports line spans in the file's lines", () => {
    const f = fragments("\n\ndef f(x):\n    a = x\n    return a\n").find(
      (x) => x.kind === "py.function_definition",
    )!;
    expect([f.line, f.endLine]).toEqual([3, 5]);
  });

  it("recognizes a bare call and rejects one carrying a literal or a body", () => {
    const stream = (t: string) =>
      fragments(t).sort((a, b) => b.nodeCount - a.nodeCount)[0]!.tokensL0;
    expect(isBareCall(stream("result = load_user(request, session)\n"))).toBe(true);
    expect(isBareCall(stream("result = load_user(request, 'admin')\n"))).toBe(false);
    expect(isBareCall(stream("result = load_user(request, active=True)\n"))).toBe(false);
    expect(isBareCall(stream("result = load_user([r for r in request])\n"))).toBe(false);
  });

  it("recognizes pytest and unittest paths as tests", () => {
    for (const p of ["tests/a.py", "pkg/test_a.py", "pkg/a_test.py", "conftest.py", "pkg/testing/x.py"]) {
      expect(python.isTestPath(p), p).toBe(true);
    }
    for (const p of ["pkg/latest/a.py", "pkg/attest.py", "pkg/contest_rules.py"]) {
      expect(python.isTestPath(p), p).toBe(false);
    }
  });
});
