import express from "express";
import { createAnalyzeRouter } from "./routes/analyze.js";
import { healthRouter } from "./routes/health.js";
import { rootRouter } from "./routes/root.js";
import { metaRouter } from "./routes/meta.js";
import { jobsRouter } from "./routes/jobs.js";
import { resultsRouter } from "./routes/results.js";
import { askRouter } from "./routes/ask.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { notFound } from "./middleware/notFound.js";
import { createRateLimitMiddleware, type RateLimitOptions } from "./middleware/rateLimit.js";
import { createCorsMiddleware } from "./middleware/cors.js";
import { createDailyCaps, type DailyCaps } from "./middleware/dailyCap.js";
import type { RemoteHeadResolver } from "./services/remoteHead.js";

export interface CreateAppOptions {
  /** Per-IP rate-limit config (Guard 4). Defaults to an in-memory store + @codeflow/config
   *  limits; prod injects a Redis-backed store shared across instances. Tests inject a small
   *  limit + fresh store. */
  rateLimit?: RateLimitOptions;
  /**
   * Reverse proxies in front of the API (`TRUST_PROXY_HOPS`). The rate limit keys on `req.ip`;
   * behind a proxy that is the PROXY's address unless Express is told how many hops to trust, so
   * every visitor would share one bucket and one heavy user would lock everyone out. An exact hop
   * count, never `true`: trusting every hop lets a client pick its own IP via X-Forwarded-For.
   */
  trustProxyHops?: number;
  /** Per-visitor daily caps on AI analyses and questions. Defaults to env
   *  (`DAILY_AI_ANALYSES_PER_IP`, `DAILY_QUESTIONS_PER_IP`) on the rate limiter's store. */
  dailyCaps?: DailyCaps;
  /**
   * Resolves the commit a request would analyse BEFORE queueing, so a stored result is returned at
   * once instead of after a clone (services/remoteHead.ts). Off unless injected: the composition
   * root (index.ts) turns it on, so the hermetic suite never runs `git ls-remote` against GitHub.
   */
  headResolver?: RemoteHeadResolver;
}

/** `TRUST_PROXY_HOPS` → a hop count; anything that is not a whole number ≥ 0 means 0 (trust nothing). */
export function trustProxyHopsFromEnv(value: string | undefined): number {
  const hops = Number(value);
  return Number.isInteger(hops) && hops > 0 ? hops : 0;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  const hops = options.trustProxyHops ?? trustProxyHopsFromEnv(process.env.TRUST_PROXY_HOPS);
  if (hops > 0) app.set("trust proxy", hops);

  // CORS first so cross-origin preflight (OPTIONS) is answered before json parsing / rate limit.
  app.use(createCorsMiddleware());

  app.use(express.json({ limit: "1mb" }));

  // Guard 4 — per-IP rate limit on the SPENDING endpoints (analyze enqueue + ask), sharing one
  // store so a caller's budget is consistent across both. Reads (health/results/jobs) are free.
  const rateLimit = createRateLimitMiddleware(options.rateLimit);
  const dailyCaps =
    options.dailyCaps ?? createDailyCaps(options.rateLimit?.store ? { store: options.rateLimit.store } : {});

  app.use(rootRouter);
  app.use(healthRouter);
  // Read-only chrome facts (version, build, measured p50, real recents). Not rate-limited: it spends
  // nothing, and the UI reads it on every page load.
  app.use(metaRouter(dailyCaps.limits));
  app.use("/api/analyze", rateLimit);
  app.use(createAnalyzeRouter(dailyCaps, { headResolver: options.headResolver }));
  app.use(jobsRouter);
  app.use(askRouter(rateLimit, dailyCaps)); // POST /api/result/:id/ask (rate-limited)
  app.use(resultsRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
