import { describe, expect, it } from "vitest";
import { dictionaries, format } from "../src/i18n";

describe("i18n", () => {
  it("RU and EN have identical keys and no empty strings", () => {
    expect(Object.keys(dictionaries.ru).sort()).toEqual(Object.keys(dictionaries.en).sort());
    for (const lang of ["ru", "en"] as const) {
      for (const [k, v] of Object.entries(dictionaries[lang])) expect(v.length, `${lang}.${k}`).toBeGreaterThan(0);
    }
  });
  it("RU and EN use the same placeholders", () => {
    const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
    for (const k of Object.keys(dictionaries.en) as (keyof typeof dictionaries.en)[]) {
      expect(ph(dictionaries.ru[k]), k).toBe(ph(dictionaries.en[k]));
    }
  });
  it("substitutes variables", () => {
    expect(format("{n} chars", { n: 3 })).toBe("3 chars");
  });
});
