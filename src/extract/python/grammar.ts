import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Language, Parser } from "web-tree-sitter";

/**
 * Where the tree-sitter runtime and the Python grammar live, and how to load
 * them.
 *
 * Both are `.wasm` files, and they ship beside the binary the way tsgo does
 * (AGENTS.md §7). The lookup is the same fallthrough as `resolveTsgoPath`:
 *
 *  1. `$THICKET_TREE_SITTER`, a directory holding both files.
 *  2. `<dirname(execPath)>/tree-sitter/`, the packaged layout. `execPath`, not
 *     `import.meta.url`, which is virtual inside a compiled binary.
 *  3. The `node_modules` packages, for every command run from source.
 */
export const TREE_SITTER_ENV_VAR = "THICKET_TREE_SITTER";

/** File names, as the packages ship them and as the packaged layout copies them. */
export const RUNTIME_WASM = "web-tree-sitter.wasm";
export const PYTHON_WASM = "tree-sitter-python.wasm";

export interface GrammarFiles {
  runtime: string;
  python: string;
  source: "env" | "packaged" | "node_modules";
}

export function resolveGrammarFiles(opts: {
  env: Record<string, string | undefined>;
  execPath: string;
  exists: (p: string) => boolean;
  /** Resolves a package file from `node_modules`. */
  resolvePackageFile: (specifier: string) => string;
}): GrammarFiles {
  const override = opts.env[TREE_SITTER_ENV_VAR];
  if (override) {
    const files = { runtime: join(override, RUNTIME_WASM), python: join(override, PYTHON_WASM) };
    for (const f of [files.runtime, files.python]) {
      if (!opts.exists(f)) {
        throw new Error(
          `${TREE_SITTER_ENV_VAR} is set to ${override}, which holds no ${f.slice(override.length + 1)}. ` +
            `Unset it to use the grammar thicket ships with.`,
        );
      }
    }
    return { ...files, source: "env" };
  }
  const packaged = join(dirname(opts.execPath), "tree-sitter");
  const runtime = join(packaged, RUNTIME_WASM);
  const python = join(packaged, PYTHON_WASM);
  if (opts.exists(runtime) && opts.exists(python)) return { runtime, python, source: "packaged" };
  try {
    return {
      runtime: opts.resolvePackageFile(`web-tree-sitter/${RUNTIME_WASM}`),
      python: opts.resolvePackageFile(`tree-sitter-python/${PYTHON_WASM}`),
      source: "node_modules",
    };
  } catch {
    // A require stack names none of the three places, so it cannot tell the
    // reader which one to fix.
    throw new Error(
      `Python analysis needs ${RUNTIME_WASM} and ${PYTHON_WASM}. thicket looked in ` +
        `${TREE_SITTER_ENV_VAR}, in ${packaged}, and in node_modules. ` +
        `Reinstall thicket, or set ${TREE_SITTER_ENV_VAR} to a directory holding both files.`,
    );
  }
}

const require = createRequire(import.meta.url);

export function grammarFiles(): GrammarFiles {
  return resolveGrammarFiles({
    env: process.env,
    execPath: process.execPath,
    exists: existsSync,
    resolvePackageFile: (s) => require.resolve(s),
  });
}

/**
 * A digest of both files, for the config hash.
 *
 * A different grammar can parse the same source into a different tree, so it
 * can change the report, and the cache is keyed on the config hash
 * (AGENTS.md §5). Hashing the bytes needs no version label to trust.
 */
export function grammarVersion(files: GrammarFiles = grammarFiles()): string {
  const digest = createHash("sha256");
  digest.update(readFileSync(files.runtime)).update("\u0000").update(readFileSync(files.python));
  return `sha256:${digest.digest("hex").slice(0, 16)}`;
}

let loaded: Promise<Parser> | undefined;

/**
 * A parser for Python, loaded once per process.
 *
 * The runtime is handed its own bytes rather than a path to find. A compiled
 * binary has no real directory behind `import.meta.url`, so letting the
 * runtime locate its file would fail there and nowhere else.
 */
export function pythonParser(): Promise<Parser> {
  loaded ??= (async () => {
    const files = grammarFiles();
    await Parser.init({ wasmBinary: readFileSync(files.runtime) });
    const parser = new Parser();
    parser.setLanguage(await Language.load(readFileSync(files.python)));
    return parser;
  })();
  return loaded;
}
