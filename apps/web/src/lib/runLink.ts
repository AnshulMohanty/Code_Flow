import type { MetaFacts } from "./siteModel";

/**
 * LINKS TO A RUN, AND WHICH COMMIT A DEMO OPENS AT.
 *
 * A shareable link is `#workbench/<owner>/<repo>@<commit>`. Opening one asks the server for that
 * commit in MAP-ONLY mode, which is free and never capped — so a link cannot spend anyone's AI
 * allowance or the demo's credit. When the commit is stored (the normal case: the link was copied
 * from a finished run) the server answers from its cache, AI parts included; when it is not (an
 * analyser upgrade since), it maps the repository's current commit, for free.
 *
 * DEMO BUTTONS ARE PINNED to a commit the server has already analysed (from `/api/meta`'s `indexed`
 * list). Unpinned, a demo opened at whatever its repository's latest commit was — so every push to
 * express or requests turned a one-second cache hit into a fresh run, paid for in AI credit and a
 * minute or two of waiting. Typed repositories are never pinned: someone who types a repository
 * expects its current state.
 */

export interface RepoInput {
  owner: string;
  repo: string;
}

/** How a run was asked for. `pin` = open at a stored commit when there is one (demo buttons). */
export interface RunHow {
  pin?: boolean;
}

export type AnalyzeHandler = (input: RepoInput, how?: RunHow) => void;

export interface SharedRun extends RepoInput {
  commitSha?: string;
}

const PART = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{7,40}$/;

/** `#workbench/owner/repo@sha` (or without `@sha`) → the run it names; anything else → null. */
export function parseRunHash(hash: string): SharedRun | null {
  const match = hash.replace(/^#/, "").match(/^workbench\/([^/]+)\/([^/@]+)(?:@([^/]+))?\/?$/);
  if (!match) return null;
  const [, owner, repo, commitSha] = match;
  if (!PART.test(owner) || !PART.test(repo)) return null;
  if (commitSha !== undefined && !SHA.test(commitSha)) return null;
  return commitSha ? { owner, repo, commitSha } : { owner, repo };
}

export function runHash(input: SharedRun): string {
  return `#workbench/${input.owner}/${input.repo}${input.commitSha ? `@${input.commitSha}` : ""}`;
}

type Indexed = MetaFacts["indexed"][number];

/**
 * The commit a demo should open at: the newest stored analysis of that repository — and, when the
 * visitor asked for AI, the newest one that HAS the AI parts, so the click is a cache hit instead of
 * a paid re-run. Undefined when the server has none (the request then goes out unpinned).
 */
export function pinnedCommit(indexed: readonly Indexed[] | undefined, fullName: string, wantAi: boolean): string | undefined {
  const mine = (indexed ?? [])
    .filter((entry) => entry.repoFullName.toLowerCase() === fullName.toLowerCase() && entry.commitSha)
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  if (mine.length === 0) return undefined;
  if (wantAi) {
    const full = mine.find((entry) => entry.runMode === "full");
    if (full) return full.commitSha;
  }
  return mine[0].commitSha;
}

/** One entry per repository, newest first — the server's list has one per stored commit. */
export function recentRepos(indexed: readonly Indexed[] | undefined): Indexed[] {
  const seen = new Set<string>();
  const out: Indexed[] = [];
  for (const entry of [...(indexed ?? [])].sort((a, b) => b.completedAt.localeCompare(a.completedAt))) {
    const key = entry.repoFullName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * The demo row's caption, true for THIS server: "already analysed" only when at least one demo is in
 * its stored list (a fresh deployment, or one whose cache was cleared, has none).
 */
export function demoCaption(indexed: readonly Indexed[] | undefined, demoNames: readonly string[]): string {
  const stored = new Set((indexed ?? []).map((entry) => entry.repoFullName.toLowerCase()));
  return demoNames.some((name) => stored.has(name.toLowerCase())) ? "demos — already analysed, open one:" : "demos:";
}
