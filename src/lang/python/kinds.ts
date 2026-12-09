/**
 * Python kind names, and the numbers the shared walk matches on.
 *
 * The shared fragment walk asks the profile about a node's numeric `kind`.
 * tree-sitter numbers its grammar symbols, but the frontend renames some
 * nodes by context (a class decorated `@dataclass` is `py.type_class`), and a
 * renamed node has no grammar number. So every name is interned here, once,
 * and the number is only a key into this table. It is never hashed or
 * printed, so the order names arrive in cannot change a report.
 *
 * Names follow two forms:
 *
 *  - A named node is `py.<grammar type>`, or a refined name from the frontend.
 *  - An unnamed node, an operator or keyword, is `py."<text>"`. The quote
 *    marks it as a token (see `isToken`). A colon is written `%3A`, because a
 *    colon in a stream token means "literal value" to `isBareCall`, and the
 *    walrus operator `:=` would otherwise read as one.
 */
const ids = new Map<string, number>();
const names: string[] = [];

export const PREFIX = "py.";

export function kindId(name: string): number {
  let id = ids.get(name);
  if (id === undefined) {
    id = names.length;
    names.push(name);
    ids.set(name, id);
  }
  return id;
}

export function kindNameOf(id: number): string {
  return names[id] ?? `${PREFIX}Unknown${id}`;
}

/** The stream name of a grammar's unnamed node. */
export function tokenName(text: string): string {
  return `${PREFIX}"${text.replaceAll(":", "%3A")}"`;
}

export function isTokenName(name: string): boolean {
  return name.startsWith(`${PREFIX}"`);
}

/** Names the frontend writes in place of a grammar type. See `syntax.ts`. */
export const REFINED = {
  /** `if TYPE_CHECKING:`, and the block it guards. */
  typeChecking: `${PREFIX}type_checking`,
  typeCheckingBlock: `${PREFIX}type_checking_block`,
  /** A class that declares a type: `@dataclass`, or a `TypedDict` base. */
  typeClass: `${PREFIX}type_class`,
  /** An assignment directly in a class body: a field, not a local. */
  classField: `${PREFIX}class_field`,
} as const;
