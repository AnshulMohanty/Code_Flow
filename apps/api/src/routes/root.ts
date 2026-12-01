import { Router } from "express";

/**
 * `GET /` — what someone sees opening the API's address in a browser (2026-12-02).
 *
 * It used to be the 404 envelope ("Route not found: GET /"), which reads as a broken deployment to
 * anyone who clicks the link Render prints. A browser now gets a one-screen page that says the API is
 * up and links to the website; any other client gets the same facts as JSON.
 */
export const rootRouter = Router();

function websiteUrl(): string | null {
  const first = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .find((origin) => /^https:\/\//.test(origin));
  return first ?? null;
}

rootRouter.get("/", (req, res) => {
  const website = websiteUrl();
  const body = {
    service: "codeflow-api",
    status: "ok",
    message: "This is CodeFlow's API. The website is where to use it.",
    website,
    endpoints: { health: "/health", meta: "/api/meta" },
  };
  if (!req.accepts(["json", "html"]) || req.accepts(["json", "html"]) === "json") {
    res.json(body);
    return;
  }
  const link = website ? `<a href="${website}">Open CodeFlow →</a>` : "";
  res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>CodeFlow API</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f2ede3; color: #16120f;
         font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { padding: 32px; max-width: 34rem; }
  h1 { font-size: 28px; letter-spacing: -0.02em; margin: 0 0 8px; }
  p { margin: 0 0 18px; color: rgba(22, 18, 15, 0.7); }
  code { font: 13px ui-monospace, Menlo, monospace; }
  a { color: #7a2e28; font-weight: 600; text-decoration: none; }
  .ok { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #3d7a4f; margin-right: 8px; }
  @media (prefers-color-scheme: dark) { body { background: #151210; color: #ede7dc; } p { color: rgba(237, 231, 220, 0.7); } a { color: #d98a7c; } }
</style></head>
<body><main>
<h1><span class="ok"></span>CodeFlow API is running</h1>
<p>This address serves the API, not the website. Health: <code>/health</code> · facts: <code>/api/meta</code>.</p>
${link}
</main></body></html>`);
});
