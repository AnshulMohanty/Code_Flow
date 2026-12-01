import { describe, expect, it } from "vitest";
import { demoCaption, parseRunHash, pinnedCommit, recentRepos, runHash } from "./runLink";

const SHA = "43fca52d28a422c8be48fd489cbd4f2d6152bab6";

describe("run links — #workbench/owner/repo@sha", () => {
  it("round-trips a run with and without a commit", () => {
    expect(parseRunHash(runHash({ owner: "expressjs", repo: "express", commitSha: SHA }))).toEqual({
      owner: "expressjs",
      repo: "express",
      commitSha: SHA,
    });
    expect(parseRunHash("#workbench/psf/requests")).toEqual({ owner: "psf", repo: "requests" });
  });

  it("is not a run link for the plain workbench, the site, or anything malformed", () => {
    for (const hash of ["", "#", "#workbench", "#workbench/", "#workbench/a", "#workbench/a/b@NOTHEX", "#workbench/a b/c", "#other/a/b"]) {
      expect(parseRunHash(hash)).toBeNull();
    }
  });
});

const entry = (repoFullName: string, commitSha: string, completedAt: string, runMode?: string) => ({
  analysisId: `${repoFullName}@${commitSha}`,
  repoFullName,
  commitSha,
  fileCount: 1,
  completedAt,
  ...(runMode ? { runMode } : {}),
});

describe("pinnedCommit — the commit a demo opens at", () => {
  const indexed = [
    entry("psf/requests", "a".repeat(40), "2026-12-01T12:00:00.000Z"), // newest, map only
    entry("psf/requests", "b".repeat(40), "2026-11-26T12:00:00.000Z", "full"),
    entry("expressjs/express", SHA, "2026-11-25T12:00:00.000Z", "full"),
  ];

  it("with AI asked for, takes the newest commit that HAS the AI parts (a hit, not a paid re-run)", () => {
    expect(pinnedCommit(indexed, "psf/requests", true)).toBe("b".repeat(40));
  });

  it("map only takes the newest stored commit, whatever it has", () => {
    expect(pinnedCommit(indexed, "psf/requests", false)).toBe("a".repeat(40));
  });

  it("with AI asked for but none stored with it, still opens the newest map rather than nothing", () => {
    expect(pinnedCommit([indexed[0]], "psf/requests", true)).toBe("a".repeat(40));
  });

  it("is case-insensitive on the name and undefined when the server has none", () => {
    expect(pinnedCommit(indexed, "ExpressJS/Express", true)).toBe(SHA);
    expect(pinnedCommit(indexed, "jamiebuilds/the-super-tiny-compiler", true)).toBeUndefined();
    expect(pinnedCommit(undefined, "psf/requests", true)).toBeUndefined();
  });
});

describe("recentRepos and demoCaption", () => {
  it("keeps one entry per repository, newest first", () => {
    const list = recentRepos([
      entry("a/x", "1".repeat(40), "2026-11-01T00:00:00.000Z"),
      entry("b/y", "2".repeat(40), "2026-11-03T00:00:00.000Z"),
      entry("a/x", "3".repeat(40), "2026-11-02T00:00:00.000Z"),
    ]);
    expect(list.map((item) => `${item.repoFullName}@${item.commitSha[0]}`)).toEqual(["b/y@2", "a/x@3"]);
  });

  it("calls the demos analysed only when one of them is stored on this server", () => {
    expect(demoCaption([], ["psf/requests"])).toBe("demos:");
    expect(demoCaption([entry("psf/requests", SHA, "2026-11-01T00:00:00.000Z")], ["PSF/requests"])).toMatch(/already analysed/);
  });
});

import { tabFromHash, withTab } from "./runLink";

describe("the open tab in the hash", () => {
  it("reads and writes ?tab= without touching the run link", () => {
    const hash = "#workbench/expressjs/express@43fca52d28a422c8be48fd489cbd4f2d6152bab6";
    expect(withTab(hash, "impact")).toBe(`${hash}?tab=impact`);
    expect(tabFromHash(`${hash}?tab=impact`)).toBe("impact");
    expect(withTab(`${hash}?tab=impact`, "system")).toBe(hash);
    expect(tabFromHash(hash)).toBeNull();
    expect(tabFromHash("#workbench?tab=nonsense")).toBeNull();
    expect(parseRunHash(`${hash}?tab=explore`)).toMatchObject({ owner: "expressjs", repo: "express" });
  });
});
