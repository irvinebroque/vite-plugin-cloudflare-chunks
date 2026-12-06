# `vite-plugin-cloudflare-chunks`

Experimental Vite 8 (Rolldown) plugin for testing static code-splitting strategies on **Cloudflare Workers** (`@cloudflare/vite-plugin` + `cf` CLI).

> **Why this exists:** Today, Workers bundled with Vite / Rolldown typically emit a single monolithic JS file. That's simple, but every 1-line app change invalidates 100% of the bundle for module/bytecode caching. On the other hand, naive unbundled or per-package splitting can bloat gzip size, hurt cold-start module linking, or hit subtle execution-order bugs.
>
> This repo is an experiment to figure out what **optimal static chunking** looks like across real-world Workers — with the goal of eventually baking the right defaults directly into `@cloudflare/vite-plugin` and the `cf` CLI.

---

## Point Your Agent Here

The fastest way to try this on your Worker and share data is to point your coding agent (Claude Code, Codex, OpenCode, Cursor, etc.) at this repo:

> *"Read https://github.com/southpolesteve/vite-plugin-cloudflare-chunks (especially `AGENTS.md`), run the chunking comparison on this Worker, tell me the best setup and how much difference it makes, and help me file a GitHub issue with the results."*

Full step-by-step instructions for agents live in **[`AGENTS.md`](./AGENTS.md)**.

---

## Requirements

- **Vite 8+** (Rolldown)
- **`@cloudflare/vite-plugin`** (v1 or v2 beta / `cf` CLI)
- Node `>= 20.19.0`

*(Legacy `wrangler` esbuild builds and Vite 6/7 Rollup builds are not supported by this experiment.)*

---

## Quick Manual Usage

Install directly from GitHub (zero runtime dependencies, no build step):

```bash
npm install --save-dev github:southpolesteve/vite-plugin-cloudflare-chunks
```

Add it to `vite.config.ts` alongside `cloudflare()`:

```ts
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { cloudflareChunks } from "vite-plugin-cloudflare-chunks";

export default defineConfig({
  plugins: [
    cloudflare(),
    cloudflareChunks(), // defaults to strategy: "adaptive"
  ],
});
```

Compare strategies via env var without editing `vite.config.ts`:

```bash
CF_CHUNKS_STRATEGY=monolith      npx vite build
CF_CHUNKS_STRATEGY=vendor-split  npx vite build
CF_CHUNKS_STRATEGY=adaptive-100k npx vite build
CF_CHUNKS_STRATEGY=adaptive      npx vite build
CF_CHUNKS_STRATEGY=per-package   npx vite build

# Print a Markdown comparison table from .cloudflare/chunk-report/
npx cf-chunks-report
```

---

## Strategies

| Strategy | Behavior |
|---|---|
| `default` | Report-only passthrough with zero Rolldown changes — captures the unmodified baseline on already-split / multi-entry frameworks (Astro, SvelteKit, etc.). |
| `adaptive` *(default)* | `node_modules` packages `>= 50 KB` get their own versioned chunk (`pkg/<name>-v<ver>-<hash>.js`); remaining `node_modules` batch into `vendor-rest` (`minSize: 20 KB`, `maxSize: 2 MB`). Small Workers with `< 20 KB` of deps automatically stay a single monolith. |
| `adaptive-100k` | Same as `adaptive`, with a `100 KB` heavy-hitter threshold. |
| `vendor-split` | 2-chunk split: `index.js` + `vendor` (`minSize: 20 KB`, `maxSize: 2 MB`). |
| `per-package` | Every `node_modules` package gets its own versioned chunk. |
| `monolith` | `codeSplitting: false` on single-entry builds (falls back to Rolldown's default baseline on multi-entry frameworks like Astro/SvelteKit). |

---

## Built-In Safety Guardrails

- **Worker environments only:** Targets environments whose `resolve.conditions` include `"workerd"` — never leaks `pkg/` chunks into your `client` browser build.
- **`strictExecutionOrder: true`:** Enabled by default when splitting so top-level module initialization order matches the monolith.
- **Package-manager safe:** Resolves package names and versions via a cached nearest-`package.json` walk (works with `pnpm` `.pnpm/` virtual stores, scoped packages, and multiple installed major versions like `zod@3` + `zod@4`).
- **Deploy-safe extensions:** Always emits `.js` chunks and errors if any emitted chunk falls outside `.js`/`.mjs` (preventing silent module omission during deploy).
- **Respects user config:** Skips environments that already define `codeSplitting` or `manualChunks` unless `override: true` or `CF_CHUNKS_STRATEGY` is explicitly set.

---

## Options

See [`src/index.d.ts`](./src/index.d.ts) for full TypeScript definitions:

- `strategy`: `"adaptive" | "adaptive-100k" | "vendor-split" | "per-package" | "monolith"`
- `heavyHitterMinSize`: bytes (default `50_000`, env `CF_CHUNKS_HEAVY_MIN_SIZE`)
- `vendorMinSize`: bytes (default `20_000`, env `CF_CHUNKS_VENDOR_MIN_SIZE`)
- `vendorMaxSize`: bytes (default `2_000_000`, env `CF_CHUNKS_VENDOR_MAX_SIZE`)
- `strictExecutionOrder`: boolean (default `true`)
- `includeVersionInChunkName`: boolean (default `true`)
- `chunkDir`: string (default `"pkg"`)
- `environments`: explicit `string[]` override
- `override`: boolean (default `false`, `true` when `CF_CHUNKS_STRATEGY` is set)
- `report`: boolean (default `true`, env `CF_CHUNKS_REPORT`)
- `reportDir`: string (default `".cloudflare/chunk-report"`)

---

## License

MIT
