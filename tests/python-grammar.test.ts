import { describe, expect, it } from "vitest";
import { resolveGrammarFiles, TREE_SITTER_ENV_VAR } from "../src/extract/python/grammar.js";

const EXEC = "/opt/thicket/thicket";
const PACKAGED = ["/opt/thicket/tree-sitter/web-tree-sitter.wasm", "/opt/thicket/tree-sitter/tree-sitter-python.wasm"];
const fromModules = (s: string) => `/repo/node_modules/${s}`;
const noModules = (): string => {
  throw new Error("Cannot find module");
};

describe("resolveGrammarFiles", () => {
  it("prefers the environment variable", () => {
    const files = resolveGrammarFiles({
      env: { [TREE_SITTER_ENV_VAR]: "/custom" },
      execPath: EXEC,
      exists: () => true,
      resolvePackageFile: fromModules,
    });
    expect(files).toEqual({
      runtime: "/custom/web-tree-sitter.wasm",
      python: "/custom/tree-sitter-python.wasm",
      source: "env",
    });
  });

  it("refuses an environment variable that names an empty directory", () => {
    expect(() =>
      resolveGrammarFiles({
        env: { [TREE_SITTER_ENV_VAR]: "/custom" },
        execPath: EXEC,
        exists: () => false,
        resolvePackageFile: fromModules,
      }),
    ).toThrow(/holds no web-tree-sitter\.wasm/);
  });

  it("uses the files beside the binary when both are there", () => {
    const files = resolveGrammarFiles({
      env: {},
      execPath: EXEC,
      exists: (p) => PACKAGED.includes(p),
      resolvePackageFile: fromModules,
    });
    expect(files).toEqual({ runtime: PACKAGED[0], python: PACKAGED[1], source: "packaged" });
  });

  it("falls through to node_modules when only one file is beside the binary", () => {
    const files = resolveGrammarFiles({
      env: {},
      execPath: EXEC,
      exists: (p) => p === PACKAGED[0],
      resolvePackageFile: fromModules,
    });
    expect(files).toEqual({
      runtime: "/repo/node_modules/web-tree-sitter/web-tree-sitter.wasm",
      python: "/repo/node_modules/tree-sitter-python/tree-sitter-python.wasm",
      source: "node_modules",
    });
  });

  it("names every place it looked when the grammar is nowhere", () => {
    const attempt = () =>
      resolveGrammarFiles({ env: {}, execPath: EXEC, exists: () => false, resolvePackageFile: noModules });
    expect(attempt).toThrow(
      "Python analysis needs web-tree-sitter.wasm and tree-sitter-python.wasm. thicket looked in " +
        "THICKET_TREE_SITTER, in /opt/thicket/tree-sitter, and in node_modules. " +
        "Reinstall thicket, or set THICKET_TREE_SITTER to a directory holding both files.",
    );
  });
});
