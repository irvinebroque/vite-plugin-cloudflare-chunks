import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { BENCHMARK_CASES, compareWithReport, staticGraph } from "./benchmark.mjs";
import { createPackageNamer } from "./package-name.mjs";
import { stableChunkFileNames } from "./stable-chunk-names.mjs";

const VALID_STRATEGIES = new Set([
  "baseline",
  "adaptive",
  "adaptive-100k",
  "vendor-split",
  "per-package",
  "monolith",
]);

const NODE_MODULES_RE = /[/\\]node_modules[/\\]/;

// Matches Rolldown's default_sanitize_relative_file_name plus `\` so escaped
// virtual IDs are not treated as path separators by Workers' URL-based module
// resolution.
const ROLLDOWN_AND_WORKERS_INVALID_CHARS_RE =
  /[\u0000-\u001f\u007f"#$%&*+,:;<=>?\\[\]^`{|}]/g;
// When composing a custom user sanitizer, preserve its policy for other
// characters while still stripping backslashes, control chars, and URL
// delimiters that break Workers module resolution.
const WORKERS_UNSAFE_CHARS_RE = /[\\\u0000-\u001f\u007f<>:"|?*#%]/g;

/**
 * @param {string | undefined} raw
 * @param {number} fallback
 * @returns {number}
 */
function parseEnvBytes(raw, fallback) {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * @param {string | undefined} raw
 * @param {boolean} fallback
 * @returns {boolean}
 */
function parseEnvBool(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const v = raw.toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  return fallback;
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

/**
 * Parse a semver major.minor tuple from a version string like "1.3.4".
 * @param {string | undefined} ver
 * @returns {[number, number] | null}
 */
function parseMajorMinor(ver) {
  if (!ver) return null;
  const m = /^(\d+)\.(\d+)/.exec(ver);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Rolldown added `codeSplitting.groups[].debugName` in 1.2.x; older 1.1.x
 * versions warn with `Invalid output options ... Expected never`.
 * @param {string | undefined} rolldownVersion
 * @returns {boolean}
 */
function supportsGroupDebugName(rolldownVersion) {
  const parsed = parseMajorMinor(rolldownVersion);
  if (!parsed) return false;
  const [major, minor] = parsed;
  return major > 1 || (major === 1 && minor >= 2);
}

/**
 * Detect whether a Rolldown/Rollup `input` option defines multiple entry points.
 * Rolldown rejects `output.codeSplitting: false` on multi-entry builds.
 * @param {unknown} input
 * @returns {boolean}
 */
function isMultiInput(input) {
  if (Array.isArray(input)) return input.length > 1;
  if (input && typeof input === "object") {
    return Object.keys(input).length > 1;
  }
  return false;
}

/**
 * Classify whether an emitted chunk is a vendor/package chunk vs app/runtime code.
 * @param {{ isEntry: boolean, name: string, modules?: Record<string, unknown> }} chunk
 * @returns {boolean}
 */
function isVendorChunk(chunk) {
  if (chunk.isEntry) return false;
  if (chunk.name.startsWith("pkg-") || chunk.name.startsWith("vendor")) {
    return true;
  }
  const modIds = Object.keys(chunk.modules ?? {});
  return (
    modIds.length > 0 && modIds.every((id) => NODE_MODULES_RE.test(id))
  );
}

/**
 * Build the Rolldown `codeSplitting` config for a given strategy.
 *
 * @param {{
 *   strategy: string,
 *   heavyHitterMinSize: number,
 *   vendorMinSize: number,
 *   vendorMaxSize: number,
 *   vendorEntriesAware: boolean,
 *   vendorEntriesAwareMergeThreshold: number | undefined,
 *   includeVersionInChunkName: boolean,
 * }} opts
 */
function buildCodeSplitting(opts) {
  const {
    strategy,
    heavyHitterMinSize,
    vendorMinSize,
    vendorMaxSize,
    vendorEntriesAware,
    vendorEntriesAwareMergeThreshold,
    includeVersionInChunkName,
  } = opts;

  if (strategy === "monolith") {
    return false;
  }

  const entriesAwareOpts = vendorEntriesAware
    ? {
        entriesAware: true,
        includeDependenciesRecursively: false,
        ...(vendorEntriesAwareMergeThreshold !== undefined && {
          entriesAwareMergeThreshold: vendorEntriesAwareMergeThreshold,
        }),
      }
    : {};

  if (strategy === "vendor-split") {
    return {
      groups: [
        {
          name: "vendor",
          test: NODE_MODULES_RE,
          priority: 10,
          minSize: vendorMinSize,
          maxSize: vendorMaxSize,
          ...entriesAwareOpts,
        },
      ],
    };
  }

  const pkgNamer = createPackageNamer({
    includeVersion: includeVersionInChunkName,
  });

  if (strategy === "per-package") {
    return {
      groups: [
        {
          name: (id) => pkgNamer(id),
          debugName: "cf-per-package",
          test: NODE_MODULES_RE,
          priority: 10,
          minSize: 0,
          ...entriesAwareOpts,
        },
      ],
    };
  }

  // "adaptive" (50 KB default) or "adaptive-100k" (100 KB default)
  const heavyMin =
    strategy === "adaptive-100k" && heavyHitterMinSize === 50_000
      ? 100_000
      : heavyHitterMinSize;

  return {
    groups: [
      {
        name: (id) => pkgNamer(id),
        debugName: "cf-heavy-hitters",
        test: NODE_MODULES_RE,
        priority: 20,
        minSize: heavyMin,
        ...entriesAwareOpts,
      },
      {
        name: "vendor-rest",
        test: NODE_MODULES_RE,
        priority: 10,
        minSize: vendorMinSize,
        maxSize: vendorMaxSize,
        ...entriesAwareOpts,
      },
    ],
  };
}

/**
 * Experimental Vite 8 (Rolldown) code-splitting plugin for Cloudflare Workers.
 *
 * @param {import("./index.d.ts").CloudflareChunksOptions} [userOptions]
 * @returns {import("vite").Plugin}
 */
export function cloudflareChunks(userOptions = {}) {
  const envStrategy = process.env.CF_CHUNKS_STRATEGY?.trim();
  const strategy = envStrategy || userOptions.strategy || "adaptive";

  if (!VALID_STRATEGIES.has(strategy)) {
    throw new Error(
      `[vite-plugin-cloudflare-chunks] Unknown strategy "${strategy}". ` +
        `Expected one of: ${[...VALID_STRATEGIES].join(", ")}.`
    );
  }

  const heavyHitterMinSize = parseEnvBytes(
    process.env.CF_CHUNKS_HEAVY_MIN_SIZE,
    userOptions.heavyHitterMinSize ?? 50_000
  );
  const vendorMinSize = parseEnvBytes(
    process.env.CF_CHUNKS_VENDOR_MIN_SIZE,
    userOptions.vendorMinSize ?? 20_000
  );
  const vendorMaxSize = parseEnvBytes(
    process.env.CF_CHUNKS_VENDOR_MAX_SIZE,
    userOptions.vendorMaxSize ?? 2_000_000
  );
  const requestedEntriesAware = parseEnvBool(
    process.env.CF_CHUNKS_ENTRIES_AWARE,
    userOptions.vendorEntriesAware ?? false
  );
  const supportsEntriesAware =
    strategy === "vendor-split" ||
    strategy === "adaptive" ||
    strategy === "adaptive-100k" ||
    strategy === "per-package";
  if (requestedEntriesAware && !supportsEntriesAware) {
    console.warn(
      `[cloudflare-chunks] Ignoring vendorEntriesAware on strategy "${strategy}" ` +
        `because it defines no vendor groups.`
    );
  }
  const vendorEntriesAware = supportsEntriesAware && requestedEntriesAware;
  const rawMergeThreshold = process.env.CF_CHUNKS_ENTRIES_AWARE_MERGE_THRESHOLD;
  const vendorEntriesAwareMergeThreshold =
    vendorEntriesAware &&
    (rawMergeThreshold !== undefined ||
      userOptions.vendorEntriesAwareMergeThreshold !== undefined)
      ? parseEnvBytes(
          rawMergeThreshold,
          userOptions.vendorEntriesAwareMergeThreshold ?? 0
        )
      : undefined;
  const requestedStableNames = parseEnvBool(
    process.env.CF_CHUNKS_STABLE_NAMES,
    userOptions.stableChunkNames ?? false
  );
  if (requestedStableNames && strategy === "baseline") {
    console.warn(
      `[cloudflare-chunks] Ignoring stableChunkNames on strategy "baseline" ` +
        `because baseline preserves existing bundler options.`
    );
  }
  const stableChunkNames = strategy !== "baseline" && requestedStableNames;
  if (vendorEntriesAware && stableChunkNames) {
    console.warn(
      `[cloudflare-chunks] Combining vendorEntriesAware and stableChunkNames can ` +
        `still rename shared vendor chunks when routes are added or removed ` +
        `because entry-aware grouping updates vendor chunk names and membership.`
    );
  }
  const reportStrategy = [
    strategy,
    ...(vendorEntriesAware ? ["entries-aware"] : []),
    ...(stableChunkNames ? ["stable-names"] : []),
  ].join("-");
  const strictExecutionOrder = userOptions.strictExecutionOrder ?? true;
  const includeVersionInChunkName =
    userOptions.includeVersionInChunkName ?? true;
  const chunkDir = (userOptions.chunkDir ?? "pkg").replace(/^\/+|\/+$/g, "");
  const report = parseEnvBool(
    process.env.CF_CHUNKS_REPORT,
    userOptions.report ?? true
  );
  const benchmarkCase =
    (process.env.CF_CHUNKS_CASE ?? userOptions.benchmarkCase)?.trim() || undefined;
  if (benchmarkCase && !BENCHMARK_CASES.includes(benchmarkCase)) {
    throw new Error(
      `[vite-plugin-cloudflare-chunks] Unknown benchmark case "${benchmarkCase}". ` +
        `Expected one of: ${BENCHMARK_CASES.join(", ")}.`
    );
  }
  const reportDir = userOptions.reportDir ?? ".cloudflare/chunk-report";
  const override = userOptions.override ?? Boolean(envStrategy);
  const explicitEnvironments = userOptions.environments;

  /** @type {Set<string>} */
  const activeEnvs = new Set();
  /** @type {Set<string>} */
  const multiEntryEnvs = new Set();
  /** @type {Set<string>} */
  const warnedSkipEnvs = new Set();
  /** @type {Map<string, number>} */
  const envStartTimes = new Map();
  let rootDir = process.cwd();

  return {
    name: "vite-plugin-cloudflare-chunks",
    enforce: "post",

    configResolved(resolvedConfig) {
      rootDir = resolvedConfig.root;
    },

    configEnvironment(name, config, env) {
      if (env.command !== "build") return;

      const isTarget = explicitEnvironments
        ? explicitEnvironments.includes(name)
        : name !== "client" &&
          name !== "prerender" &&
          !config.build?.lib &&
          Boolean(config.resolve?.conditions?.includes("workerd"));

      if (!isTarget) return;

      if (strategy === "baseline") {
        if (report) activeEnvs.add(name);
        return;
      }

      // Guardrail: never clobber an explicit user codeSplitting / manualChunks setting
      // unless `override: true` or `CF_CHUNKS_STRATEGY` is explicitly set.
      const existingOutput = config.build?.rolldownOptions?.output;
      if (
        !override &&
        existingOutput &&
        !Array.isArray(existingOutput) &&
        (existingOutput.codeSplitting !== undefined ||
          existingOutput.manualChunks !== undefined)
      ) {
        if (!warnedSkipEnvs.has(name)) {
          warnedSkipEnvs.add(name);
          console.warn(
            `[cloudflare-chunks] Skipping environment "${name}" because ` +
              `rolldownOptions.output.codeSplitting/manualChunks is already configured. ` +
              `Pass { override: true } or set CF_CHUNKS_STRATEGY to override.`
          );
        }
        return;
      }

      activeEnvs.add(name);

      const input =
        config.build?.rolldownOptions?.input ?? config.build?.rollupOptions?.input;
      const multiInput = isMultiInput(input);
      if (multiInput) {
        multiEntryEnvs.add(name);
      }

      const codeSplitting =
        strategy === "monolith" && multiInput
          ? undefined
          : buildCodeSplitting({
              strategy,
              heavyHitterMinSize,
              vendorMinSize,
              vendorMaxSize,
              vendorEntriesAware,
              vendorEntriesAwareMergeThreshold,
              includeVersionInChunkName,
            });

      if (strategy === "monolith" && multiInput) {
        console.warn(
          `[cloudflare-chunks] Environment "${name}" has multiple entry points; ` +
            `Rolldown does not support codeSplitting: false on multi-entry builds. ` +
            `Using Rolldown's default baseline for "monolith".`
        );
      }

      if (strategy === "monolith" && !multiInput && stableChunkNames) {
        console.warn(
          `[cloudflare-chunks] Single-entry "monolith" emits no non-entry chunks; ` +
            `stableChunkNames has no effect unless multiple entries trigger Rolldown's splitting fallback.`
        );
      }

      const hashedPattern = chunkDir ? `${chunkDir}/[name]-[hash].js` : "[name]-[hash].js";
      // Vite resolves the project root after configEnvironment runs.
      let stableName;
      const chunkFileNames = stableChunkNames
        ? (chunk) => (stableName ??= stableChunkFileNames(rootDir, chunkDir))(chunk)
        : hashedPattern;

      return {
        build: {
          rolldownOptions: {
            output: {
              ...(strategy !== "monolith" ? { strictExecutionOrder } : {}),
              chunkFileNames,
              ...(codeSplitting !== undefined ? { codeSplitting } : {}),
            },
          },
        },
      };
    },

    options(inputOptions) {
      const envName = this.environment?.name;
      if (!envName || !activeEnvs.has(envName)) return null;

      if (isMultiInput(inputOptions?.input)) {
        multiEntryEnvs.add(envName);
      }
      return null;
    },

    buildStart(inputOptions) {
      const envName = this.environment?.name;
      if (!envName || !activeEnvs.has(envName)) return;

      if (isMultiInput(inputOptions?.input)) {
        multiEntryEnvs.add(envName);
      }

      // Skip scan-only passes (e.g. @vitejs/plugin-rsc sets build.write = false).
      if (this.environment?.config?.build?.write === false) return;

      if (!this.meta?.rolldownVersion) {
        this.warn(
          `[cloudflare-chunks] Rolldown was not detected on environment "${envName}". ` +
            `This plugin requires Vite 8+ (Rolldown) and @cloudflare/vite-plugin.`
        );
      }

      envStartTimes.set(envName, performance.now());
    },

    outputOptions(opts) {
      const envName = this.environment?.name;
      if (!envName || !activeEnvs.has(envName)) return null;

      if (strategy === "baseline") return null;

      let next = opts;
      let changed = false;

      // Safety fallback for frameworks (Astro, SvelteKit) that add multiple
      // entries after configEnvironment() runs.
      if (next.codeSplitting === false && multiEntryEnvs.has(envName)) {
        console.warn(
          `[cloudflare-chunks] Environment "${envName}" has multiple entry points; ` +
            `clearing codeSplitting: false and using Rolldown's default baseline for "monolith".`
        );
        next = { ...next, codeSplitting: undefined };
        changed = true;
      }

      // Strip `debugName` on Rolldown < 1.3 (e.g. Vite 8.1.x / Rolldown 1.1.x)
      // where the schema rejects unknown keys on codeSplitting.groups[].
      if (
        next.codeSplitting &&
        typeof next.codeSplitting === "object" &&
        Array.isArray(next.codeSplitting.groups) &&
        !supportsGroupDebugName(this.meta?.rolldownVersion)
      ) {
        const cleanedGroups = next.codeSplitting.groups.map((g) => {
          if (g && typeof g === "object" && "debugName" in g) {
            const { debugName: _omit, ...rest } = g;
            return rest;
          }
          return g;
        });
        next = {
          ...next,
          codeSplitting: { ...next.codeSplitting, groups: cleanedGroups },
        };
        changed = true;
      }

      if (vendorEntriesAware && next.sanitizeFileName !== false) {
        const userSanitizer = next.sanitizeFileName;
        next = {
          ...next,
          sanitizeFileName(name) {
            if (typeof userSanitizer === "function") {
              return userSanitizer(name).replace(WORKERS_UNSAFE_CHARS_RE, "_");
            }
            return name.replace(ROLLDOWN_AND_WORKERS_INVALID_CHARS_RE, "_");
          },
        };
        changed = true;
      }

      return changed ? next : null;
    },

    generateBundle(_outputOptions, bundle) {
      const envName = this.environment?.name;
      if (!envName || !activeEnvs.has(envName)) return;

      // Skip scan-only passes (e.g. @vitejs/plugin-rsc / vinext) so they don't
      // overwrite the previous build's report and corrupt cache-reuse diffs.
      if (this.environment?.config?.build?.write === false) return;

      const chunks = Object.values(bundle).filter((item) => item.type === "chunk");

      // Guardrail: Cloudflare Workers deploy rules upload **/*.js and **/*.mjs.
      // Any other chunk extension (like .cjs) can be silently omitted on deploy.
      const badChunks = chunks.filter((c) => {
        const ext = path.extname(c.fileName);
        return ext !== ".js" && ext !== ".mjs";
      });
      if (strategy !== "baseline" && badChunks.length > 0) {
        this.error(
          `[cloudflare-chunks] Emitted chunk(s) with unsupported extension(s): ` +
            `${badChunks.map((c) => c.fileName).join(", ")}. ` +
            `Cloudflare Workers module rules require .js or .mjs.`
        );
      }

      if (!report) return;

      const started = envStartTimes.get(envName);
      const buildDurationMs =
        started !== undefined ? Math.round(performance.now() - started) : null;

      let totalRawBytes = 0;
      let totalGzipBytes = 0;
      let entryRawBytes = 0;
      let vendorRawBytes = 0;

      const chunkSummaries = chunks
        .map((chunk) => {
          const buf = Buffer.from(chunk.code, "utf8");
          const rawBytes = buf.byteLength;
          const gzipBytes = gzipSync(buf, { level: 6 }).byteLength;
          const sha256 = createHash("sha256").update(buf).digest("hex").slice(0, 16);
          const moduleCount = Object.keys(chunk.modules ?? {}).length;

          totalRawBytes += rawBytes;
          totalGzipBytes += gzipBytes;
          if (chunk.isEntry) {
            entryRawBytes += rawBytes;
          } else if (isVendorChunk(chunk)) {
            vendorRawBytes += rawBytes;
          }

          return {
            fileName: chunk.fileName,
            name: chunk.name,
            isEntry: chunk.isEntry,
            rawBytes,
            gzipBytes,
            sha256,
            moduleCount,
          };
        })
        .sort((a, b) => b.rawBytes - a.rawBytes);

      const outDir = path.resolve(rootDir, reportDir);
      const safeEnv = envName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const reportStem = `${safeEnv}--${reportStrategy}`;
      const reportPath = path.join(
        outDir,
        benchmarkCase ? `${reportStem}--${benchmarkCase}.json` : `${reportStem}.json`
      );
      const diffVsPrevious = benchmarkCase
        ? null
        : compareWithReport(reportPath, chunkSummaries, totalRawBytes);
      const diffVsReference = benchmarkCase && benchmarkCase !== "reference"
        ? compareWithReport(
            path.join(outDir, `${reportStem}--reference.json`),
            chunkSummaries,
            totalRawBytes
          )
        : null;

      const staticSummary = staticGraph(chunks, chunkSummaries);

      const payload = {
        schemaVersion: 1,
        timestamp: new Date().toISOString(),
        environment: envName,
        strategy: reportStrategy,
        ...(benchmarkCase && { benchmarkCase, diffVsReference }),
        ...(strategy === "monolith" && multiEntryEnvs.has(envName) && {
          multiEntryFallback: true,
        }),
        options: {
          heavyHitterMinSize:
            strategy === "baseline"
              ? null
              : strategy === "adaptive-100k" && heavyHitterMinSize === 50_000
                ? 100_000
                : heavyHitterMinSize,
          vendorMinSize: strategy === "baseline" ? null : vendorMinSize,
          vendorMaxSize: strategy === "baseline" ? null : vendorMaxSize,
          vendorEntriesAware: strategy === "baseline" ? null : vendorEntriesAware,
          ...(vendorEntriesAwareMergeThreshold !== undefined && {
            vendorEntriesAwareMergeThreshold,
          }),
          stableChunkNames: strategy === "baseline" ? null : stableChunkNames,
          strictExecutionOrder: strategy === "baseline"
            ? _outputOptions.strictExecutionOrder ?? null
            : strategy !== "monolith" && strictExecutionOrder,
        },
        rolldownVersion: this.meta?.rolldownVersion ?? null,
        buildDurationMs,
        summary: {
          chunkCount: chunkSummaries.length,
          totalRawBytes,
          totalGzipBytes,
          entryRawBytes,
          vendorRawBytes,
          staticGraph: staticSummary,
          vendorSharePct:
            totalRawBytes > 0
              ? Number(((vendorRawBytes / totalRawBytes) * 100).toFixed(1))
              : 0,
        },
        diffVsPrevious,
        chunks: chunkSummaries,
      };

      try {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(reportPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
      } catch (err) {
        this.warn(
          `[cloudflare-chunks] Failed to write report to ${reportPath}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }

      const diff = diffVsPrevious ?? diffVsReference;
      const diffNote = diff
        ? ` | vs ${benchmarkCase ? "reference" : "previous build"}: ${diff.unchangedPct}% bytes unchanged (${diff.unchangedChunks}/${diff.totalChunks} chunks)`
        : "";

      console.log(
        `\n[cloudflare-chunks] env=${envName} strategy=${reportStrategy} ` +
          `chunks=${chunkSummaries.length} raw=${formatKiB(totalRawBytes)} ` +
          `gzip=${formatKiB(totalGzipBytes)} static=${formatKiB(staticSummary.gzipBytes)} ` +
          `entry=${formatKiB(entryRawBytes)} vendor=${formatKiB(vendorRawBytes)}` +
          (buildDurationMs !== null ? ` build=${buildDurationMs}ms` : "") +
          diffNote
      );
    },
  };
}

export default cloudflareChunks;
