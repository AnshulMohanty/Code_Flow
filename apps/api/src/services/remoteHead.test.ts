import { describe, expect, it } from "vitest";
import { createGitRemoteHeadResolver, pickWorkerCommit } from "./remoteHead.js";

const HEAD = "1111111111111111111111111111111111111111";
const MAIN = "2222222222222222222222222222222222222222";

describe("pickWorkerCommit — the commit the worker's clone would land on", () => {
  it("takes the requested branch when it exists on the remote", () => {
    expect(pickWorkerCommit(`${HEAD}\tHEAD\n${MAIN}\trefs/heads/main\n`, "main")).toBe(MAIN);
  });

  it("falls back to HEAD (the default branch) when the requested branch does not exist", () => {
    // e.g. a "master" repository asked for with the implicit "main".
    expect(pickWorkerCommit(`${HEAD}\tHEAD\n`, "main")).toBe(HEAD);
  });

  it("ignores symref lines and anything that is not a full SHA", () => {
    expect(pickWorkerCommit("ref: refs/heads/main\tHEAD\nnot-a-sha\tHEAD\n", "main")).toBeNull();
    expect(pickWorkerCommit("", "main")).toBeNull();
  });
});

describe("createGitRemoteHeadResolver", () => {
  it("asks for HEAD and the branch in one ls-remote call", async () => {
    const calls: string[][] = [];
    const resolver = createGitRemoteHeadResolver({
      runGit: async (args) => {
        calls.push(args);
        return `${HEAD}\tHEAD\n`;
      },
    });
    expect(await resolver.resolve({ owner: "psf", repo: "requests", branch: "main" })).toBe(HEAD);
    expect(calls).toEqual([["ls-remote", "https://github.com/psf/requests.git", "HEAD", "refs/heads/main"]]);
  });

  it("reuses an answer within the TTL and asks again after it", async () => {
    let t = 0;
    let calls = 0;
    const resolver = createGitRemoteHeadResolver({
      ttlMs: 1_000,
      now: () => t,
      runGit: async () => {
        calls += 1;
        return `${HEAD}\tHEAD\n`;
      },
    });
    await resolver.resolve({ owner: "a", repo: "b", branch: "main" });
    t = 999;
    await resolver.resolve({ owner: "a", repo: "b", branch: "main" });
    expect(calls).toBe(1);
    t = 1_000;
    await resolver.resolve({ owner: "a", repo: "b", branch: "main" });
    expect(calls).toBe(2);
  });

  it("shares one in-flight lookup between simultaneous requests", async () => {
    let calls = 0;
    const resolver = createGitRemoteHeadResolver({
      runGit: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return `${HEAD}\tHEAD\n`;
      },
    });
    const answers = await Promise.all([1, 2, 3].map(() => resolver.resolve({ owner: "a", repo: "b", branch: "main" })));
    expect(answers).toEqual([HEAD, HEAD, HEAD]);
    expect(calls).toBe(1);
  });

  it("resolves null (never throws) when git fails, so the request takes the queue path", async () => {
    const resolver = createGitRemoteHeadResolver({
      runGit: async () => {
        throw new Error("spawn git ENOENT");
      },
    });
    await expect(resolver.resolve({ owner: "a", repo: "b", branch: "main" })).resolves.toBeNull();
  });

  it("does not remember a failure", async () => {
    let fail = true;
    const resolver = createGitRemoteHeadResolver({
      runGit: async () => {
        if (fail) throw new Error("timeout");
        return `${HEAD}\tHEAD\n`;
      },
    });
    expect(await resolver.resolve({ owner: "a", repo: "b", branch: "main" })).toBeNull();
    fail = false;
    expect(await resolver.resolve({ owner: "a", repo: "b", branch: "main" })).toBe(HEAD);
  });
});
