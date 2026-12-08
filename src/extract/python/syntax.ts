import type { Node as TSNode, Parser } from "web-tree-sitter";
import { REFINED, kindId, tokenName } from "../../lang/python/kinds.js";
import type { Node, SourceFileNode } from "../types.js";

/**
 * Python source as the shared fragment walk sees it.
 *
 * tree-sitter's tree is turned into plain `Node`s, then freed. The walk needs
 * only kinds, children and spans, and a tree-sitter tree lives in WASM memory
 * that JavaScript's collector cannot reach.
 *
 * The tree is built on demand and not kept. Kept trees for a 2943-file
 * repository would cost far more memory than parsing twice costs time.
 *
 * Four things happen in the conversion, each measured on the Python baseline
 * (multi-language plan, Task 1.1):
 *
 *  - **Unnamed nodes become tokens.** Operators and keywords are unnamed in
 *    this grammar. Without them `a + 1` matches `a - 1`, `and` matches `or`,
 *    and `<` matches `>`. Brackets, commas, colons and semicolons are dropped,
 *    because the named structure already says where they are.
 *  - **Comments are dropped.** TypeScript's tree holds none either.
 *  - **A node that adds no text adds no shape.** When a node's only child
 *    spans exactly the same text, the node is replaced by its child. Python
 *    has no braces, so a block holding one statement covers the same lines as
 *    the statement. Both became findings over the same code, and the block
 *    held a subset of the statement's copies, so `subsume` kept both. That
 *    took three slots on one sample.
 *  - **Some nodes are renamed by context.** See `refine`.
 */
export class PythonSourceFile implements SourceFileNode {
  readonly kind = kindId("py.module");
  private lineStarts: number[] | undefined;

  constructor(
    readonly fileName: string,
    readonly text: string,
    private readonly parser: Parser,
  ) {}

  /** Imports are resolved by the project, from its own parse. */
  get imports(): readonly Node[] {
    return [];
  }

  /** Parses and converts the file. The caller owns the result; nothing is cached. */
  children(): PyNode[] {
    const tree = this.parser.parse(this.text);
    if (tree === null) throw new Error(`tree-sitter returned no tree for ${this.fileName}`);
    try {
      return convertChildren(tree.rootNode, this.text);
    } finally {
      tree.delete();
    }
  }

  forEachChild(cb: (child: Node) => unknown): undefined {
    for (const child of this.children()) cb(child);
    return undefined;
  }

  getStart(): number {
    return 0;
  }

  getEnd(): number {
    return this.text.length;
  }

  getText(): string {
    return this.text;
  }

  getLineAndCharacterOfPosition(pos: number): { line: number; character: number } {
    this.lineStarts ??= lineStartsOf(this.text);
    const starts = this.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo, character: pos - starts[lo]! };
  }
}

/** A converted node. Offsets are UTF-16 code units, as TypeScript's are. */
export class PyNode implements Node {
  constructor(
    readonly kind: number,
    private readonly start: number,
    private readonly end: number,
    private readonly source: string,
    readonly children: readonly PyNode[],
  ) {}

  forEachChild(cb: (child: Node) => unknown): undefined {
    for (const child of this.children) cb(child);
    return undefined;
  }

  getStart(): number {
    return this.start;
  }

  getEnd(): number {
    return this.end;
  }

  getText(): string {
    return this.source.slice(this.start, this.end);
  }
}

const DROPPED_PUNCTUATION: ReadonlySet<string> = new Set(["(", ")", "[", "]", "{", "}", ",", ":", ";"]);

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function convertChildren(node: TSNode, source: string, rename?: Map<number, string>): PyNode[] {
  const out: PyNode[] = [];
  for (const child of node.children) {
    if (child === null) continue;
    const converted = convert(child, source, rename?.get(child.id));
    if (converted !== undefined) out.push(converted);
  }
  return out;
}

function convert(node: TSNode, source: string, renamed?: string): PyNode | undefined {
  if (node.type === "comment") return undefined;
  if (!node.isNamed) {
    if (DROPPED_PUNCTUATION.has(node.type)) return undefined;
    return new PyNode(kindId(tokenName(node.type)), node.startIndex, node.endIndex, source, []);
  }

  const guard = isTypeCheckingGuard(node);
  const rename = new Map<number, string>();
  if (guard) {
    const consequence = node.childForFieldName("consequence");
    if (consequence !== null) rename.set(consequence.id, REFINED.typeCheckingBlock);
  }
  const children = convertChildren(node, source, rename);
  const name = renamed ?? (guard ? REFINED.typeChecking : refine(node));

  const only = children.length === 1 ? children[0]! : undefined;
  if (
    renamed === undefined &&
    only !== undefined &&
    only.getStart() === node.startIndex &&
    only.getEnd() === node.endIndex
  ) {
    return only;
  }
  return new PyNode(kindId(name), node.startIndex, node.endIndex, source, children);
}

/** True for `if TYPE_CHECKING:` and `if typing.TYPE_CHECKING:`. */
export function isTypeCheckingGuard(node: TSNode): boolean {
  if (node.type !== "if_statement") return false;
  const cond = node.childForFieldName("condition");
  return cond !== null && /^(\w+\.)?TYPE_CHECKING$/.test(cond.text);
}

/**
 * Base classes that make a class a type declaration. Matched by name, since
 * tree-sitter cannot resolve them. `Enum` is absent: an enum holds values,
 * and TypeScript's `## Duplicated types` leaves enums out too.
 */
const TYPE_BASES = /^(\w+\.)?(TypedDict|NamedTuple|Protocol|BaseModel)$/;
const TYPE_DECORATOR = /^@(\w+\.)?(dataclass|define|frozen)\b/;

/**
 * The stream name for a named node, refined where the grammar type alone
 * cannot carry a rule. The refined name enters the hashes, so the
 * distinction reaches clustering as well as the profile.
 *
 *  - A class is `py.type_class` when it declares a type: a dataclass or attrs
 *    decorator, or a `TypedDict`, `NamedTuple`, `Protocol` or pydantic
 *    `BaseModel` base. It then reports under `## Duplicated types`.
 *  - An assignment directly in a class body is `py.class_field`. It names a
 *    field, which `fieldNameDrift` reads.
 *  - A string's opening is `py.string_start` plus its prefix letters. The text
 *    `f"` would otherwise vanish, and `f"a"` would match `"a"` at L0. The
 *    quote style is dropped, since `'a'` and `"a"` are the same string.
 */
function refine(node: TSNode): string {
  switch (node.type) {
    case "class_definition":
      return isTypeClass(node) ? REFINED.typeClass : "py.class_definition";
    case "assignment": {
      const stmt = node.parent;
      const block = stmt?.type === "expression_statement" ? stmt.parent : undefined;
      if (block?.type === "block" && block.parent?.type === "class_definition") {
        return REFINED.classField;
      }
      return "py.assignment";
    }
    case "string_start": {
      const prefix = node.text.replace(/["']/g, "").toLowerCase().split("").sort().join("");
      return prefix === "" ? "py.string_start" : `py.string_start_${prefix}`;
    }
    default:
      return `py.${node.type}`;
  }
}

export function isTypeClass(node: TSNode): boolean {
  const bases = node.childForFieldName("superclasses");
  if (bases !== null) {
    for (const base of bases.namedChildren) {
      if (base !== null && TYPE_BASES.test(base.text)) return true;
    }
  }
  const decorated = node.parent?.type === "decorated_definition" ? node.parent : undefined;
  if (decorated !== undefined) {
    for (const child of decorated.namedChildren) {
      if (child?.type === "decorator" && TYPE_DECORATOR.test(child.text)) return true;
    }
  }
  return false;
}
