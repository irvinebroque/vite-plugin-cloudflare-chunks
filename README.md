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
CF_CHUNKS_STRATEGY=baseline      npx vite build
CF_CHUNKS_STRATEGY=monolith      npx vite build
CF_CHUNKS_STRATEGY=vendor-split  npx vite build
CF_CHUNKS_STRATEGY=adaptive-100k npx vite build
CF_CHUNKS_STRATEGY=adaptive      npx vite build
CF_CHUNKS_STRATEGY=per-package   npx vite build

# Print a Markdown comparison table from .cloudflare/chunk-report/
npx cf-chunks-report
```

---

## Repeatable comparisons

Use `baseline` to measure existing Worker output with the project’s current
splitting, execution order and naming settings. The report includes the gzip
size of the static import graph reachable from emitted entries (reported in
`KiB`, alongside per-entry totals in JSON for multi-entry Workers) and gzip
size for all generated JavaScript.

Use a fresh `reportDir` for each benchmark. With the same project and strategy
settings, build a reference and a no-op control, then repeat for isolated edits.

```bash
CF_CHUNKS_STRATEGY=vendor-split CF_CHUNKS_CASE=reference npx vite build
CF_CHUNKS_STRATEGY=vendor-split CF_CHUNKS_CASE=no-op npx vite build
# After editing the entry handler:
CF_CHUNKS_STRATEGY=vendor-split CF_CHUNKS_CASE=entry-edit npx vite build
# Revert, then make a separate change in a lazy route:
CF_CHUNKS_STRATEGY=vendor-split CF_CHUNKS_CASE=route-edit npx vite build
# Revert, then update one dependency:
CF_CHUNKS_STRATEGY=vendor-split CF_CHUNKS_CASE=dependency-update npx vite build
npx cf-chunks-report
```

Run the same cases for `baseline` and the other strategies you want to compare.
Each case has its own JSON file, and `cf-chunks-report` computes byte stability
live against each strategy’s current `reference` report (warning if options,
Rolldown version, or build order drifted). These sizes and hashes describe
generated JavaScript at Vite's `generateBundle` hook (before any post-Vite
framework steps such as Astro manifest injection); upload compression and
production cache hit rates are measured separately. Builds without
`CF_CHUNKS_CASE` still compare against the previous unlabeled build.

## Strategies

| Strategy | Behavior |
|---|---|
| `adaptive` *(default)* | `node_modules` packages `>= 50 KB` get their own versioned chunk (`pkg/<name>-v<ver>-<hash>.js`); remaining `node_modules` batch into `vendor-rest` (`minSize: 20 KB`, `maxSize: 2 MB`). Small Workers with `< 20 KB` of deps automatically stay a single monolith. |
| `adaptive-100k` | Same as `adaptive`, with a `100 KB` heavy-hitter threshold. |
| `vendor-split` | 2-chunk split: `index.js` + `vendor` (`minSize: 20 KB`, `maxSize: 2 MB`). |
| `per-package` | Every `node_modules` package gets its own versioned chunk. |
| `baseline` | Record the project’s existing output without changing bundler options. |
| `monolith` | `codeSplitting: false` on single-entry builds (falls back to Rolldown's default baseline on multi-entry frameworks like Astro/SvelteKit). |

---

## Experimental entry-aware vendor grouping

Set `vendorEntriesAware: true` (or `CF_CHUNKS_ENTRIES_AWARE=true`) to group
`node_modules` chunks by which Rolldown entries use them (`entriesAware: true`)
and disable recursive pulling of non-`node_modules` modules into vendor groups
(`includeDependenciesRecursively: false`). Applies to `vendor-split`,
`adaptive`, `adaptive-100k`, and `per-package` (warns and is ignored on
`baseline` and `monolith`).

```ts
cloudflareChunks({ strategy: "vendor-split", vendorEntriesAware: true })
```

Sharing dependencies across eager and lazy routes — or pulling framework route
loaders into a vendor group — can enlarge the static import graph and spread
filename changes. Entry-aware groups preserve eager/lazy boundaries at the cost
of more chunks, a slightly larger total bundle, or shared-chunk renaming when
routes are added or removed. On large multi-route Workers, set
`vendorEntriesAwareMergeThreshold` (or `CF_CHUNKS_ENTRIES_AWARE_MERGE_THRESHOLD`)
to merge tiny subgroups into their closest neighbor.

When enabled, the plugin preserves Rolldown's default filename sanitization
characters while also replacing backslashes (`\`) from virtual IDs so Workers'
URL-based module loader does not treat them as path separators (respecting
explicit `sanitizeFileName: false`). Benchmark both settings on your Worker and
smoke-test the emitted modules in `workerd`. Reports for opt-in builds use a
separate `-entries-aware` suffix.

## Experimental stable Worker chunk paths

Set `stableChunkNames: true` (or `CF_CHUNKS_STABLE_NAMES=true`) to derive Worker
chunk filenames from their module identities instead of content hashes. Editing
a chunk can then change its bytes without rewriting the import specifiers in
chunks that import it.

```ts
cloudflareChunks({ strategy: "vendor-split", stableChunkNames: true })
```

- **Facade chunks** (such as dynamically imported route modules) hash their
  normalized `facadeModuleId`, so adding or removing internal helper imports
  keeps the route filename stable.
- **Shared/vendor chunks** (without a facade) hash their chunk name and sorted,
  normalized `moduleIds`. Paths are normalized relative to the Vite root
  (including `../` monorepo siblings), virtual prefixes with embedded root paths
  are stripped, and `node_modules/` paths normalize from the last
  `node_modules/` segment so hoisted installs and pnpm `.pnpm/` version paths do
  not churn across checkouts or patch upgrades.
- **Scoping:** Entry filenames and `client` browser output keep their usual
  configuration. Ignored with a warning on `baseline`.

### Caveats and interactions

- **Does not shrink eager startup:** Stable paths stop filename-rewrite
  cascades, but do not change which modules load statically at cold start.
- **Versioned package names:** With `includeVersionInChunkName: true` (default
  for `adaptive`, `adaptive-100k`, and `per-package`), upgrading a package
  changes `chunk.name` (`pkg-<name>-v<ver>`), which still renames that package
  chunk unless `includeVersionInChunkName: false`.
- **Interaction with `vendorEntriesAware`:** Enabling both options triggers a
  warning because entry-aware grouping encodes reaching entries into vendor
  chunk names and membership, so adding or removing routes still renames shared
  vendor chunks.
- **Framework `chunkFileNames` & source maps:** Enabling `stableChunkNames`
  replaces any framework-provided Worker `chunkFileNames` (such as Astro's
  `chunks/` layout) and causes `.js.map` filenames to repeat across deploys with
  different code. Use this experiment only with version-scoped Worker
  deployments, ensure any external source-map pipeline keys maps by release or
  Worker version ID (not filename alone), and validate module resolution with
  your deployment tooling. Reports use a separate `-stable-names` suffix.

## Built-In Safety Guardrails

- **Worker environments only:** Targets environments whose `resolve.conditions` include `"workerd"` — never leaks `pkg/` chunks into your `client` browser build.
- **`strictExecutionOrder: true`:** Enabled by default when splitting so top-level module initialization order matches the monolith.
- **Package-manager safe:** Resolves package names and versions via a cached nearest-`package.json` walk (works with `pnpm` `.pnpm/` virtual stores, scoped packages, and multiple installed major versions like `zod@3` + `zod@4`).
- **Deploy-safe extensions:** Always emits `.js` chunks and errors if any emitted chunk falls outside `.js`/`.mjs` (preventing silent module omission during deploy).
- **Respects user config:** Skips environments that already define `codeSplitting` or `manualChunks` unless `override: true` or `CF_CHUNKS_STRATEGY` is explicitly set.

---

## Options

See [`src/index.d.ts`](./src/index.d.ts) for full TypeScript definitions:

- `strategy`: `"baseline" | "adaptive" | "adaptive-100k" | "vendor-split" | "per-package" | "monolith"`
- `heavyHitterMinSize`: bytes (default `50_000`, env `CF_CHUNKS_HEAVY_MIN_SIZE`)
- `vendorMinSize`: bytes (default `20_000`, env `CF_CHUNKS_VENDOR_MIN_SIZE`)
- `vendorEntriesAware`: boolean (experimental, default `false`, env `CF_CHUNKS_ENTRIES_AWARE`)
- `vendorEntriesAwareMergeThreshold`: bytes (optional when `vendorEntriesAware` is enabled, env `CF_CHUNKS_ENTRIES_AWARE_MERGE_THRESHOLD`)
- `vendorMaxSize`: bytes (default `2_000_000`, env `CF_CHUNKS_VENDOR_MAX_SIZE`)
- `strictExecutionOrder`: boolean (default `true`)
- `includeVersionInChunkName`: boolean (default `true`)
- `stableChunkNames`: boolean (experimental, default `false`, env `CF_CHUNKS_STABLE_NAMES`)
- `chunkDir`: string (default `"pkg"`)
- `environments`: explicit `string[]` override
- `override`: boolean (default `false`, `true` when `CF_CHUNKS_STRATEGY` is set)
- `report`: boolean (default `true`, env `CF_CHUNKS_REPORT`)
- `benchmarkCase`: `"reference" | "no-op" | "entry-edit" | "route-edit" | "dependency-update"` (env `CF_CHUNKS_CASE`)
- `reportDir`: string (default `".cloudflare/chunk-report"`)

---

## License

MIT
