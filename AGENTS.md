# Agent Playbook: Cloudflare Workers Rolldown Chunking Experiment

This repository is an **experimental Vite 8 (Rolldown) plugin** for testing static code-splitting strategies on Cloudflare Workers (`@cloudflare/vite-plugin` and `cf` CLI).

If a user pointed you at this repo and asked you to test it on their Worker, optimize their setup, and report results, follow these steps in order.

---

## Step 1: Preflight Check

Inspect the user's project before changing anything:

1. **Verify Vite 8 + `@cloudflare/vite-plugin`:**
   - Check `package.json` for `vite` (`>= 8.0.0`) and `@cloudflare/vite-plugin`.
   - If the project uses Vite 6/7 (Rollup) or legacy `wrangler` (esbuild) without `@cloudflare/vite-plugin`, **stop and tell the user** — this experiment specifically tests Vite 8's Rolldown bundler.
2. **Locate `vite.config.*`:**
   - Look for `vite.config.ts`, `vite.config.mjs`, or `vite.config.js`.
   - If the project uses zero-config `cf build` with `cloudflare.config.ts` and no `vite.config.ts`, you can create a minimal `vite.config.ts`:
     ```ts
     import { defineConfig } from "vite";
     import { cloudflare } from "@cloudflare/vite-plugin";
     import { cloudflareChunks } from "vite-plugin-cloudflare-chunks";

     export default defineConfig({
       plugins: [cloudflare(), cloudflareChunks()],
     });
     ```
3. **Check git status:**
   - Note any pre-existing uncommitted changes so you don't accidentally revert or lose them during the app-edit cache-reuse test.

---

## Step 2: Install the Plugin

Install directly from GitHub using the project's existing package manager (check for `pnpm-lock.yaml`, `bun.lock` / `bun.lockb`, `yarn.lock`, or `package-lock.json`):

```bash
# npm
npm install --save-dev github:southpolesteve/vite-plugin-cloudflare-chunks

# pnpm
pnpm add -D github:southpolesteve/vite-plugin-cloudflare-chunks

# yarn
yarn add -D github:southpolesteve/vite-plugin-cloudflare-chunks

# bun
bun add -d github:southpolesteve/vite-plugin-cloudflare-chunks
```

The package has **zero runtime dependencies** and ships plain ESM + TypeScript types (no build step required on install).

---

## Step 3: Wire It Into `vite.config.ts`

Add `cloudflareChunks()` to the `plugins` array alongside `cloudflare()`:

```ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { cloudflareChunks } from "vite-plugin-cloudflare-chunks";

export default defineConfig({
  plugins: [
    cloudflare(),
    cloudflareChunks(),
  ],
});
```

Notes:
- The plugin runs with `enforce: "post"` and **only** modifies Cloudflare Worker environments (detected via `resolve.conditions.includes("workerd")`, never `client`).
- It respects the `CF_CHUNKS_STRATEGY` environment variable, so you do **not** need to edit `vite.config.ts` between benchmark runs.
- By default, it writes JSON reports to `.cloudflare/chunk-report/`. Make sure `.cloudflare/` is ignored or cleaned up before committing.

---

## Step 4: Run the Strategy Comparison Matrix

Clear any old reports first (`rm -rf .cloudflare/chunk-report`), then run the project's normal build command (`npm run build`, `vite build`, or `cf build`) with `CF_CHUNKS_CASE=reference` across `baseline` (which preserves the project's existing output options) and the splitting strategies:

```bash
rm -rf .cloudflare/chunk-report

for strategy in baseline monolith vendor-split adaptive-100k adaptive per-package; do
  CF_CHUNKS_CASE=reference CF_CHUNKS_STRATEGY="$strategy" npx vite build
done
```

*(Substitute the project's actual build command, e.g., `pnpm build` or `cf build`, if it wraps `vite build`.)*

---

## Step 5: Measure Byte Stability Across Edits

Run isolated cases against the same `.cloudflare/chunk-report` directory, keeping environment variables, build keys (e.g. `ASTRO_KEY`), and strategy settings fixed between runs:

1. **No-op control (`CF_CHUNKS_CASE=no-op`):** Repeat the matrix with no source changes. If any strategy drops below `100%`, investigate non-deterministic build inputs before interpreting edit results:
   ```bash
   for strategy in baseline monolith vendor-split adaptive-100k adaptive per-package; do
     CF_CHUNKS_CASE=no-op CF_CHUNKS_STRATEGY="$strategy" npx vite build
   done
   ```
2. **Entry edit (`CF_CHUNKS_CASE=entry-edit`):** Make a trivial 1-line behavioral change in the Worker entry that will not be dead-code-eliminated (for example, add a response header or log string like `const __chunkBenchMarker = "edit-1";` referenced in a handler), run the matrix with `CF_CHUNKS_CASE=entry-edit`, then **immediately revert** the edit.
3. **Lazy-route edit (`CF_CHUNKS_CASE=route-edit`):** If the Worker uses dynamic `import()` routes, make a separate non-DCE 1-line change in one lazily imported route handler, run the matrix with `CF_CHUNKS_CASE=route-edit`, then **immediately revert** the edit.
4. **Dependency update (`CF_CHUNKS_CASE=dependency-update`):** If practical, update a single dependency, run the matrix with `CF_CHUNKS_CASE=dependency-update`, then **revert** the dependency change.

The report compares each case against the corresponding `reference` report. Matching generated bytes are a proxy for cache reuse.

---

## Step 6: Generate the Comparison Table

Run the bundled report CLI:

```bash
npx cf-chunks-report
```

This prints total and static-graph sizes, comparisons against the available baseline, and a table of byte stability for the named cases.

---

## Step 7: Runtime Smoke Test (Strongly Encouraged)

Verify that the recommended strategy actually boots and works in `workerd`:

1. Build with the winning strategy (typically `adaptive` or `adaptive-100k`, or `monolith` if the Worker is `< 100 KB`).
2. Run the project's existing test suite, or boot `vite preview` / `cf dev` / `wrangler dev --config dist/<worker>/wrangler.json` and hit a couple of routes.
3. Check for:
   - Any startup errors, circular-init / TDZ issues (note: `strictExecutionOrder: true` is enabled by default to prevent init-order inversions).
   - Source map / stack trace sanity if the project enables source maps.
   - Any unexpected leak into `dist/client` (there should be **none** — verify `dist/client` has no `pkg/` directory).
   - If the project uses `wrangler deploy --dry-run` or `cf deploy --dry-run`, verify all emitted `.js` chunks are included in the upload size.

---

## Step 8: Pick the Optimal Setup for the User

Compare each candidate with `baseline` across `Total Gzip`, `Static Graph Gzip`, `no-op` determinism, and all measured edit cases (`entry-edit`, `route-edit`, `dependency-update`). Treat these guidelines as starting points:

- **Total Worker bundle `< 100 KB`:** `monolith` is usually optimal (`adaptive` automatically collapses to a monolith when `node_modules < 20 KB`, the `vendorMinSize` default).
- **Medium Worker (`100 KB – 500 KB`) with few large deps:** compare `baseline`, `vendor-split`, and `adaptive`; prefer whichever gives `>= 70%` byte retention across both `entry-edit` and `route-edit` without inflating `Static Graph Gzip` or adding `> 2%` gzip overhead.
- **Larger Worker (`> 500 KB`) or heavy frameworks/SDKs (React, Zod, Hono, AI SDK, Drizzle, etc.):** compare `baseline`, `adaptive` (50 KB threshold), and `adaptive-100k` (100 KB threshold). Watch for static-graph inflation or route-edit cascades on Workers that already split lazy routes.
- **Watch out for:**
  - If `Static Graph Gzip` grows noticeably vs `baseline` or `route-edit` retention collapses on a Worker with dynamic `import()` routes, also benchmark `CF_CHUNKS_ENTRIES_AWARE=true` (and tune `CF_CHUNKS_ENTRIES_AWARE_MERGE_THRESHOLD` if chunk count climbs).
  - If filename-hash cascades still dominate `route-edit` churn on version-scoped Worker deployments, you can also test experimental `CF_CHUNKS_STABLE_NAMES=true` (keep in mind it does not reduce `Static Graph Gzip`, overrides framework `chunkFileNames`, and conflicts with `CF_CHUNKS_ENTRIES_AWARE=true` on route additions).
  - If `gzip` overhead is `> 5%` or chunk count is `> 30`, try raising `heavyHitterMinSize` (e.g. `100_000` or `150_000`).
  - If a framework plugin already configures `rolldownOptions.output.codeSplitting`, note what it was doing and whether `cloudflareChunks` helped or conflicted.

Ask the user if they want to **keep** the plugin configured with the winning strategy or **revert** `package.json` / `vite.config.ts` after benchmarking.

---

## Step 9: File a GitHub Issue with the Results

Before filing an issue on `southpolesteve/vite-plugin-cloudflare-chunks`:

1. **Privacy / Redaction Check (MANDATORY):**
   - If the user's repo is private or contains proprietary code, **anonymize** the app name, internal environment names, and any private `@company/*` package names in the top-chunks table before posting.
   - Never include secrets, tokens, URLs, account IDs, or proprietary source code.
2. **Confirm with the user:** Show the user the exact issue title and body (including the `npx cf-chunks-report` Markdown table) and ask for confirmation before running `gh issue create`.
3. **Submit via GitHub CLI** (if `gh` is available and authenticated), or give the user a pre-filled link/body:

```bash
gh issue create \
  --repo southpolesteve/vite-plugin-cloudflare-chunks \
  --title "Benchmark: <short app description, e.g. Hono + React SSR + Zod Worker>" \
  --body "$(cat <<'EOF'
## Project Profile
- **Framework / stack:** (e.g. Hono, React Router, TanStack Start, Astro, plain Worker)
- **Package manager:** (npm / pnpm / yarn / bun)
- **Vite version:**
- **`@cloudflare/vite-plugin` version:**
- **Using `cf` CLI or `wrangler`:**
- **Approx dependency count:**

## Results (`npx cf-chunks-report`)
<paste output of npx cf-chunks-report here>

## Runtime Smoke Test
- **Tested with:** (`vite preview` / `wrangler dev` / `cf deploy --dry-run` / test suite)
- **Outcome:** (Pass / Fail + any errors or surprises)

## Recommended Strategy & Observations
- **Best strategy for this Worker:**
- **Notes / edge cases / friction:**
EOF
)"
```

Thank you for helping gather real-world data to shape the future defaults in `@cloudflare/vite-plugin` and the `cf` CLI!
