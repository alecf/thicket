import type { Node as TSNode } from "web-tree-sitter";
import type { FileSymbols, ImportBinding } from "../types.js";
import type { ImportSite } from "./resolve.js";
import { isTypeCheckingGuard, isTypeClass } from "./syntax.js";

/** Statements that bind names from another module. Their identifiers are not uses. */
const IMPORTS: ReadonlySet<string> = new Set([
  "import_statement",
  "import_from_statement",
  "future_import_statement",
]);

/** An annotation that makes an assignment a type alias: `X: TypeAlias = int`. */
const TYPE_ALIAS_ANNOTATION = /^(\w+\.)?TypeAlias$/;

/**
 * Bindings, declarations and identifier uses of one Python file, for the move
 * search. The same contract as the TypeScript `fileSymbols`.
 *
 * Every import binds a name, wherever it sits. One inside a function body
 * binds a local of that function, so it moves with the function. One under
 * `TYPE_CHECKING` is `typeOnly`.
 *
 * Not answered yet, so they stay empty:
 *
 *  - `packageBindings`. Telling a third-party package from the standard
 *    library needs a list of standard modules, and thicket has none.
 *  - `reexports`. Python has no `export … from`. Any `from x import y` in an
 *    `__init__.py` re-exports `y`, so a rule needs more care than TypeScript's.
 */
export function pythonSymbols(root: TSNode, sites: readonly ImportSite[]): FileSymbols {
  const bindings: ImportBinding[] = sites
    .filter((s) => s.local !== undefined && s.exported !== undefined)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .map((s) => ({ local: s.local!, exported: s.exported!, target: s.target, typeOnly: s.kind === "typeOnly" }));

  const decls = new Map<string, [number, number][]>();
  const typeNames = new Set<string>();
  let runtimeDecls = 0;
  let typeDecls = 0;
  for (const stmt of root.namedChildren) {
    if (stmt === null || IMPORTS.has(stmt.type) || stmt.type === "comment") continue;
    if (isTypeCheckingGuard(stmt) || isDocstring(stmt)) continue;
    const { names, isType } = declared(stmt);
    for (const name of names) {
      const spans = decls.get(name) ?? [];
      spans.push([stmt.startIndex, stmt.endIndex]);
      decls.set(name, spans);
      if (isType) typeNames.add(name);
    }
    if (isType) typeDecls++;
    else runtimeDecls++;
  }

  return {
    bindings,
    packageBindings: [],
    decls,
    typeNames,
    typesOnly: typeDecls > 0 && runtimeDecls === 0,
    reexports: [],
    uses: identifierUses(root),
  };
}

/** Names a top-level statement declares, and whether it declares a type. */
function declared(stmt: TSNode): { names: string[]; isType: boolean } {
  switch (stmt.type) {
    case "function_definition":
    case "class_definition": {
      const name = stmt.childForFieldName("name")?.text;
      return { names: name === undefined ? [] : [name], isType: stmt.type === "class_definition" && isTypeClass(stmt) };
    }
    case "decorated_definition": {
      // Declared by the definition, spanned from the first decorator.
      const def = stmt.childForFieldName("definition");
      return def === null ? { names: [], isType: false } : declared(def);
    }
    case "type_alias_statement": {
      const left = stmt.childForFieldName("left");
      const name = left === null ? undefined : firstIdentifier(left);
      return { names: name === undefined ? [] : [name], isType: true };
    }
    case "expression_statement": {
      const assignment = stmt.namedChildren[0];
      if (assignment?.type !== "assignment") return { names: [], isType: false };
      const left = assignment.childForFieldName("left");
      const annotation = assignment.childForFieldName("type")?.text ?? "";
      const names = left === null ? [] : targetNames(left);
      return { names, isType: TYPE_ALIAS_ANNOTATION.test(annotation) };
    }
    default:
      return { names: [], isType: false };
  }
}

/** Names bound by an assignment target: `x`, or each name in `a, b`. */
function targetNames(left: TSNode): string[] {
  if (left.type === "identifier") return [left.text];
  if (left.type === "pattern_list" || left.type === "tuple_pattern" || left.type === "list_pattern") {
    return left.namedChildren.flatMap((c) => (c === null ? [] : targetNames(c)));
  }
  return [];
}

function firstIdentifier(node: TSNode): string | undefined {
  if (node.type === "identifier") return node.text;
  for (const c of node.namedChildren) {
    const found = c === null ? undefined : firstIdentifier(c);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A bare string statement documents its module and declares nothing. */
function isDocstring(stmt: TSNode): boolean {
  return stmt.type === "expression_statement" && stmt.namedChildCount === 1 && stmt.namedChildren[0]?.type === "string";
}

/** Every identifier outside an import statement, in source order. */
function identifierUses(root: TSNode): [string, number][] {
  const uses: [string, number][] = [];
  const stack: TSNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (IMPORTS.has(n.type)) continue;
    if (n.type === "identifier") {
      uses.push([n.text, n.startIndex]);
      continue;
    }
    const children = n.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const c = children[i];
      if (c !== undefined && c !== null) stack.push(c);
    }
  }
  return uses;
}
