import type { Plugin } from "vite";

export type ChunkStrategy =
  | "baseline"
  | "adaptive"
  | "adaptive-100k"
  | "vendor-split"
  | "per-package"
  | "monolith";

export interface CloudflareChunksOptions {
  /**
   * Chunking strategy to apply to Cloudflare Worker environments.
   * Can also be overridden at build time via `CF_CHUNKS_STRATEGY`.
   *
   * - `"adaptive"` (default): `>= 50 KB` node_modules packages get their own
   *   versioned chunk; remaining node_modules batch into `vendor-rest` (`>= 50 KB`).
   *   Small Workers stay a single monolith automatically.
   * - `"adaptive-100k"`: same as `"adaptive"` with a `100 KB` heavy-hitter threshold.
   * - `"vendor-split"`: 2-chunk split (`index.js` + `vendor` for node_modules).
   * - `"per-package"`: every node_modules package gets its own versioned chunk.
   * - `"baseline"`: collect a report with the project’s existing output settings.
   * - `"monolith"`: `codeSplitting: false` (baseline for A/B comparison).
   */
  strategy?: ChunkStrategy;

  /**
   * Minimum size in bytes for a single node_modules package to become its own
   * chunk under `"adaptive"` (default: `50_000`, or `100_000` for `"adaptive-100k"`).
   * Override via `CF_CHUNKS_HEAVY_MIN_SIZE`.
   */
  heavyHitterMinSize?: number;

  /**
   * Minimum total size in bytes before emitting a `vendor` / `vendor-rest` chunk
   * (default: `20_000`). Override via `CF_CHUNKS_VENDOR_MIN_SIZE`.
   */
  vendorMinSize?: number;

  /**
   * Maximum size in bytes for the `vendor` / `vendor-rest` catch-all chunk
   * (default: `2_000_000`). Override via `CF_CHUNKS_VENDOR_MAX_SIZE`.
   */
  vendorMaxSize?: number;

  /**
   * Group `node_modules` chunks by which Rolldown entries use them and disable
   * recursive dependency pulling (`includeDependenciesRecursively: false`) so
   * app/virtual route loaders stay out of shared vendor chunks. Applies to
   * `vendor-split`, `adaptive`, `adaptive-100k`, and `per-package` (ignored
   * with a warning on `baseline` and `monolith`). Experimental and off by
   * default. Override via `CF_CHUNKS_ENTRIES_AWARE`.
   */
  vendorEntriesAware?: boolean;

  /**
   * Optional Rolldown `entriesAwareMergeThreshold` (in bytes) when
   * `vendorEntriesAware` is enabled. Merges small entry-aware vendor subgroups
   * below this size into their closest entry-set neighbor to curb chunk
   * fragmentation. Override via `CF_CHUNKS_ENTRIES_AWARE_MERGE_THRESHOLD`.
   */
  vendorEntriesAwareMergeThreshold?: number;

  /**
   * Enable Rolldown's `output.strictExecutionOrder` to prevent silent top-level
   * initialization-order inversions when splitting packages (default: `true`).
   */
  strictExecutionOrder?: boolean;

  /**
   * Include the package version from `package.json` in package chunk names
   * (e.g. `pkg-zod-v4.6.7`). Prevents collisions when multiple versions of the
   * same package are bundled (default: `true`).
   */
  includeVersionInChunkName?: boolean;

  /**
   * Subdirectory inside the Worker output directory for emitted chunks
   * (default: `"pkg"`). Set to `""` for flat output.
   */
  chunkDir?: string;

  /**
   * Derive Worker chunk paths from their module identities instead of content
   * hashes (facade chunks hash their normalized `facadeModuleId`; shared
   * chunks hash their chunk name and normalized `moduleIds`). Experimental and
   * off by default; ignored with a warning on `baseline`. Override via
   * `CF_CHUNKS_STABLE_NAMES`.
   */
  stableChunkNames?: boolean;

  /**
   * Explicit list of Vite environment names to target. When omitted, all
   * non-client environments whose `resolve.conditions` include `"workerd"` are targeted.
   */
  environments?: string[];

  /**
   * Override existing `rolldownOptions.output.codeSplitting` or `manualChunks`
   * if already set in the user's Vite config (default: `false`, automatically
   * `true` when `CF_CHUNKS_STRATEGY` is set).
   */
  override?: boolean;

  /**
   * Write JSON build reports to `reportDir` and print a compact summary on build
   * (default: `true`). Override via `CF_CHUNKS_REPORT`.
   */
  report?: boolean;

  /**
   * Directory (relative to Vite root) where JSON build reports are written
   * (default: `".cloudflare/chunk-report"`).
   */
  reportDir?: string;

  /**
   * Save a named benchmark case. Each edit is compared to the reference for
   * the same environment and strategy. Override via CF_CHUNKS_CASE.
   */
  benchmarkCase?: "reference" | "no-op" | "entry-edit" | "route-edit" | "dependency-update";
}

export declare function cloudflareChunks(
  options?: CloudflareChunksOptions
): Plugin;

export default cloudflareChunks;
