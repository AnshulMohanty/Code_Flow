import { describe, expect, it } from "vitest";
import { moduleLabel } from "./citation";
import { heroLabel } from "./heroGraph";

describe("moduleLabel — dotfiles keep their names", () => {
  it("does not treat a leading dot as an extension", () => {
    expect(moduleLabel(".editorconfig")).toBe(".editorconfig");
    expect(moduleLabel("config/.env")).toBe("config/.env");
    expect(moduleLabel(".eslintrc.yml")).toBe(".eslintrc");
    expect(moduleLabel("lib/express.js")).toBe("lib/express");
  });
});

describe("heroLabel — the diagram's box title", () => {
  it("keeps dotfile names instead of leaving an empty title", () => {
    expect(heroLabel(".editorconfig")).toBe(".editorconfig");
    expect(heroLabel(".eslintignore")).toBe(".eslintignore");
    expect(heroLabel("packages/shared-types/src/index.ts")).toBe("shared-types");
  });
});
