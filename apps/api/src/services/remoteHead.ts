import { execFile } from "node:child_process";

/**
 * WHICH COMMIT WOULD THE WORKER ANALYSE? — answered before anything is queued.
 *
 * The analysis cache is keyed on the commit SHA, and a browser never sends one. So before this, every
 * request went queue → worker → `git clone` → cache check, and only then found the stored result:
 * 5–10 s per demo click on the hosted demo, measured 2026-12-01, against 0.6 s for the same lookup
 * when the SHA was known up front. One `git ls-remote` (a few hundred bytes, no clone) answers it.
 *
 * IT MUST PICK THE COMMIT THE WORKER WILL PICK, or the lookup finds a result for the wrong commit.
 * The worker (publicRepoCloneService.resolveCloneBranch) clones the requested branch when it exists
 * on the remote and the default branch (HEAD) otherwise. One call asks for both refs and applies the
 * same rule.
 *
 * Best effort by design: any failure (no git binary, a private repository, a slow network, a typo'd
 * repository) resolves to null, and the request takes the old path. It can make a request faster; it
 * can never make one fail.
 */
export interface RemoteHeadResolver {
  resolve(input: { owner: string; repo: string; branch: string }): Promise<string | null>;
}

export interface GitRemoteHeadResolverOptions {
  /** Give up after this long and take the queue path (default 4 s). */
  timeoutMs?: number;
  /** How long a resolved SHA is reused for the same ref (default 60 s). */
  ttlMs?: number;
  /** Most refs remembered at once (default 256). */
  maxEntries?: number;
  /** Runs `git` with the given arguments and resolves stdout. Injected by tests. */
  runGit?: (args: string[], timeoutMs: number) => Promise<string>;
  now?: () => number;
}

const SHA_RE = /^[0-9a-f]{40}$/;

/** `git ls-remote` output → the SHA the worker would clone: the branch if it exists, else HEAD. */
export function pickWorkerCommit(stdout: string, branch: string): string | null {
  let head: string | null = null;
  let branchTip: string | null = null;
  for (const line of stdout.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref || !SHA_RE.test(sha)) continue;
    if (ref === "HEAD") head = sha;
    else if (ref === `refs/heads/${branch}`) branchTip = sha;
  }
  return branchTip ?? head;
}

export function createGitRemoteHeadResolver(options: GitRemoteHeadResolverOptions = {}): RemoteHeadResolver {
  const timeoutMs = options.timeoutMs ?? 4_000;
  const ttlMs = options.ttlMs ?? 60_000;
  const maxEntries = options.maxEntries ?? 256;
  const runGit = options.runGit ?? defaultRunGit;
  const now = options.now ?? Date.now;
  const remembered = new Map<string, { sha: string; at: number }>();
  const inFlight = new Map<string, Promise<string | null>>();

  return {
    async resolve({ owner, repo, branch }) {
      const key = `${owner}/${repo}#${branch}`.toLowerCase();
      const hit = remembered.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.sha;

      // Ten visitors clicking the same demo in the same second share one ls-remote.
      const pending = inFlight.get(key);
      if (pending) return pending;

      const lookup = (async () => {
        try {
          const url = `https://github.com/${owner}/${repo}.git`;
          const stdout = await runGit(["ls-remote", url, "HEAD", `refs/heads/${branch}`], timeoutMs);
          const sha = pickWorkerCommit(stdout, branch);
          if (sha) {
            if (remembered.size >= maxEntries) remembered.delete(remembered.keys().next().value as string);
            remembered.set(key, { sha, at: now() });
          }
          return sha;
        } catch {
          return null;
        } finally {
          inFlight.delete(key);
        }
      })();
      inFlight.set(key, lookup);
      return lookup;
    },
  };
}

/** The same non-interactive flags the worker's clone uses: never wait on a credential prompt. */
function defaultRunGit(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "credential.helper=", "-c", "credential.interactive=false", "-c", "core.askpass=", ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        windowsHide: true,
      },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });
}
