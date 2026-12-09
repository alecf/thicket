import { describe, expect, it } from "vitest";
import type { LanguageProfile } from "../../src/lang/profile.js";
import { profileFor, profileForKind, registerLanguage } from "../../src/lang/registry.js";
import { typescript } from "../../src/lang/typescript/profile.js";

// A stand-in. Only identity is asserted, so no member is ever called.
const other = { ...typescript } as LanguageProfile;
registerLanguage({ kindPrefix: "zz.", extensions: ["zz", "zzi"], profile: other });

describe("profile registry", () => {
  it("chooses a profile by file extension", () => {
    expect(profileFor("src/a.zz")).toBe(other);
    expect(profileFor("src/a.zzi")).toBe(other);
    expect(profileFor("src/a.ts")).toBe(typescript);
    // The extension is the LAST dot. `a.zz.ts` is TypeScript.
    expect(profileFor("src/a.zz.ts")).toBe(typescript);
  });

  it("chooses a profile by kind prefix", () => {
    expect(profileForKind("zz.call")).toBe(other);
    // Bare kinds are TypeScript's, including one that merely starts with the letters.
    expect(profileForKind("zzCall")).toBe(typescript);
    expect(profileForKind("CallExpression")).toBe(typescript);
  });

  it("refuses a prefix without a dot", () => {
    // A colon would make every kind read as a literal value in `isBareCall`.
    expect(() => registerLanguage({ kindPrefix: "yy:", extensions: [], profile: other })).toThrow(
      /must end with a dot/,
    );
    expect(() => registerLanguage({ kindPrefix: "", extensions: [], profile: other })).toThrow();
  });
});
