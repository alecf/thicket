import type { LanguageProfile } from "./profile.js";
import { PREFIX } from "./python/kinds.js";
import { python } from "./python/profile.js";
import { typescript } from "./typescript/profile.js";

/**
 * The language a file or a kind belongs to.
 *
 * Shared code asks here rather than importing a profile, so one report can
 * hold findings from several languages (multi-language plan, D3).
 *
 * Every language but TypeScript spells its kinds with a prefix and a dot, as
 * `py.call`. TypeScript kinds stay bare, because kind names enter the hashes
 * behind every printed finding id. So a kind names its own language, and a
 * caller holding only a token stream needs no path.
 */
interface Entry {
  /** Kind prefix, with its dot. Empty for TypeScript. */
  kindPrefix: string;
  /** File extensions this language owns, without the dot. */
  extensions: readonly string[];
  profile: LanguageProfile;
}

const ENTRIES: Entry[] = [{ kindPrefix: PREFIX, extensions: ["py", "pyi"], profile: python }];

/** TypeScript answers for anything no other language claims. */
const FALLBACK: LanguageProfile = typescript;

/** Add a language. Called once per language, at module load. */
export function registerLanguage(entry: Entry): void {
  if (entry.kindPrefix === "" || !entry.kindPrefix.endsWith(".")) {
    throw new Error(`a language's kind prefix must end with a dot: "${entry.kindPrefix}"`);
  }
  ENTRIES.push(entry);
}

/** The profile for the language that owns `path`. */
export function profileFor(path: string): LanguageProfile {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.slice(dot + 1);
  for (const e of ENTRIES) if (e.extensions.includes(ext)) return e.profile;
  return FALLBACK;
}

/** The profile for the language whose token stream spells `kind`. */
export function profileForKind(kind: string): LanguageProfile {
  for (const e of ENTRIES) if (kind.startsWith(e.kindPrefix)) return e.profile;
  return FALLBACK;
}
