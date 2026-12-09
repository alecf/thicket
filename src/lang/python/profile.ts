import type { CallSiteVocabulary, LanguageProfile } from "../profile.js";
import { PREFIX, REFINED, isTokenName, kindId, kindNameOf } from "./kinds.js";

/**
 * The Python profile. Each rule cites the measurement or the TypeScript rule
 * it mirrors. The measurements are in the multi-language plan, Tasks 1.1 and
 * 1.2.
 *
 * Kind names here are the frontend's, which the frontend writes with
 * `kindId`. Every set is a set of names, turned into ids once.
 */
const ids = (names: readonly string[]): ReadonlySet<number> => new Set(names.map(kindId));
const py = (type: string) => `${PREFIX}${type}`;

/**
 * Kinds that never become a fragment.
 *
 * The direct analogues of the TypeScript profile's `IGNORED_KINDS`: imports
 * and their parts, and parameter lists. On the first Python sample these, with the
 * `TYPE_CHECKING` guard, were 12 of 18 noise findings in the top 40.
 *
 * Ignoring the imports alone is not enough. The `if TYPE_CHECKING:` statement
 * and its block still became fragments, and eight of those noise findings
 * were exactly that. So the frontend names the guard and its block, and both
 * are ignored here. A statement inside the guard that is not an import, a
 * type alias say, still becomes a fragment.
 */
const IGNORED = ids([
  py("import_statement"),
  py("import_from_statement"),
  py("future_import_statement"),
  // The parts of an import, as `ImportClause` and `ImportSpecifier` are.
  py("dotted_name"),
  py("aliased_import"),
  py("relative_import"),
  py("wildcard_import"),
  py("parameters"),
  py("lambda_parameters"),
  REFINED.typeChecking,
  REFINED.typeCheckingBlock,
]);

/**
 * Leaves whose text is a value. L0 keeps it and L1 drops it.
 *
 * A string is not a leaf in this grammar. Its text sits in `string_content`
 * leaves, between `string_start` and `string_end`, and an f-string's
 * interpolations sit between them as ordinary expressions. So f-string text
 * reaches the stream, and the TypeScript `TemplateHead` hazard does not
 * recur.
 *
 * `True`, `False` and `None` are absent on purpose. TypeScript treats
 * `true`, `false` and `null` as keyword kinds, so L1 keeps them, and
 * `callSites.keywordValues` reasons about their position. Python matches.
 */
const LITERALS = ids([py("integer"), py("float"), py("string_content"), py("escape_sequence")]);

const IDENTIFIER = kindId(py("identifier"));

/**
 * Kinds whose first identifier child names a field.
 *
 * `name=value` in a call is a field name, like a TypeScript
 * `PropertyAssignment`. An assignment directly in a class body is a field,
 * like a `PropertyDeclaration`, and the frontend names it `py.class_field`.
 * Dictionary keys are absent: they are usually strings, which L1 drops.
 */
const NAME_HOLDERS: ReadonlySet<string> = new Set([py("keyword_argument"), REFINED.classField]);

/** One entry of a data literal beside another. See the TypeScript profile. */
const NEAR_EXCLUDED: ReadonlySet<string> = new Set([
  py("pair"),
  py("dictionary"),
  py("keyword_argument"),
]);

/**
 * The kinds `isBareCall` reasons about. Each mirrors the TypeScript set of the
 * same name.
 *
 * Comprehensions and generator expressions are bodies. TypeScript has no such
 * kind, but `[f(x) for x in xs]` carries a loop, which is work an extraction
 * moves.
 */
const CALL_SITES: CallSiteVocabulary = {
  calls: new Set([py("call")]),
  wrappers: new Set([
    py("expression_statement"),
    py("assignment"),
    py("await"),
    py("return_statement"),
    py("parenthesized_expression"),
  ]),
  bindingLists: new Set(),
  bodies: new Set([
    py("block"),
    py("lambda"),
    py("function_definition"),
    py("class_definition"),
    REFINED.typeClass,
    py("decorated_definition"),
    py("list_comprehension"),
    py("dictionary_comprehension"),
    py("set_comprehension"),
    py("generator_expression"),
  ]),
  keywordValues: new Set([py("true"), py("false"), py("none")]),
  dataPositions: new Set([
    py("keyword_argument"),
    py("argument_list"),
    py("pair"),
    py("list"),
    py("tuple"),
  ]),
  // Every string's text reaches the stream as `string_content`. See LITERALS.
  opaqueTextPrefixes: [],
};

/**
 * Kinds that exist only in the type system: `## Duplicated types` holds them.
 * A class counts when the frontend has named it `py.type_class`.
 */
const TYPE_KINDS: ReadonlySet<string> = new Set([REFINED.typeClass, py("type_alias_statement")]);

/**
 * pytest's and unittest's conventions. Anchored on a separator, as the
 * TypeScript pattern is, so `latest/` and `attest.py` stay source.
 */
const TEST_PATTERN = /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*\.pyi?$|_tests?\.pyi?$|(^|\/)conftest\.py$/;

export const python: LanguageProfile = {
  name: "python",
  kindName: (node) => kindNameOf(node.kind),
  isIdentifier: (kind) => kind === IDENTIFIER,
  isLiteral: (kind) => LITERALS.has(kind),
  isIgnored: (kind) => IGNORED.has(kind),
  isToken: (kind) => isTokenName(kindNameOf(kind)),
  canonicalKind: (name) => (name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name),
  isTypeKind: (name) => TYPE_KINDS.has(name),
  nameHolders: NAME_HOLDERS,
  nearExcluded: NEAR_EXCLUDED,
  callSites: CALL_SITES,
  isTestPath: (path) => TEST_PATTERN.test(path),
  fenceLanguage: () => "python",
  canHoldMovedCode: (path) => !/(^|\/)__init__\.py$/.test(path),
};
