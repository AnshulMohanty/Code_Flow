import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const DEFAULT_WEB_PORT = 5173;

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT || DEFAULT_WEB_PORT),
    /**
     * `CODEFLOW_PROXY_TARGET=https://<api>` runs this dev server against a deployed API, through a
     * same-origin proxy (so the API's CORS allow-list does not have to include localhost). Use it with
     * `VITE_API_BASE_URL=http://localhost:5173`. Off unless set.
     */
    ...(process.env.CODEFLOW_PROXY_TARGET
      ? {
          proxy: Object.fromEntries(
            ["/api", "/health"].map((path) => [
              path,
              {
                target: process.env.CODEFLOW_PROXY_TARGET,
                changeOrigin: true,
                configure: (proxy: { on(event: "proxyReq", cb: (req: { removeHeader(name: string): void }) => void): void }) =>
                  proxy.on("proxyReq", (req) => req.removeHeader("origin")),
              },
            ]),
          ),
        }
      : {}),
  },
  /**
   * JSON modules ship as `JSON.parse("…")` rather than as a JavaScript object literal. The demo
   * snapshot is the one large JSON module, every visitor loads it, and engines parse a JSON string
   * markedly faster than the equivalent literal (the reason Vite has this option).
   */
  json: { stringify: true },
  build: {
    /**
     * Raised past the demo snapshot's chunk (measured before the 2026-12-01 trim at ~870 kB raw,
     * ~107 kB gzipped; see the build output for today's size).
     *
     * The warning is correct that the chunk is large and WRONG about what to do with it — its advice
     * is "use dynamic import to code-split", which is exactly what already produced this chunk. The
     * snapshot is a lazily-loaded JSON payload, deliberately kept out of the 220 kB entry bundle; it
     * is fetched only by visitors who open the demo.
     *
     * Raised rather than ignored on the same principle this codebase applies to log levels: a
     * warning that fires on every build and will never be actioned teaches people to skim past
     * warnings, and the next one will be real. The limit still guards the ENTRY bundle, which is the
     * number that matters for first paint.
     */
    chunkSizeWarningLimit: 1000,
  },
  test: {
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts",
  },
});
