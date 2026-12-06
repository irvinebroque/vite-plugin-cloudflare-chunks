import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createPackageNamer } from "./package-name.mjs";

const VALID_STRATEGIES = new Set([
  "default",
  "adaptive",
  "adaptive-100k",
  "vendor-split",
  "per-package",
  "monolith",
]);

const NODE_MODULES_RE = /[/\\]node_modules[/\\]/;

/**
 * Runtime/bundler builtin modules that are expected inside vendor chunks and
 * should not trigger impure-vendor warnings.
 * @param {string} id
 * @returns {boolean}
 */
function isBundlerOrRuntimeBuiltin(id) {
  return (
    id.startsWith("node:") ||
    id.startsWith("cloudflare:") ||
    id.startsWith("builtin:") ||
    id.startsWith("\0builtin:") ||
    id.startsWith("\0rolldown/") ||
    id.startsWith("\0commonjs")
  );
}

/**
 * Compute static-import (eager startup) metrics by walking `chunk.imports`
 * from all entry chunks in the emitted bundle.
 *
 * @param {Array<{ fileName: string, isEntry: boolean, imports?: string[] }>} chunks
 * @param {Map<string, { rawBytes: number, gzipBytes: number }>} metricsByFile
 * @returns {{ eagerChunks: number, eagerRawBytes: number, eagerGzipBytes: number }}
 */
function computeEagerStartup(chunks, metricsByFile) {
  /** @type {Map<string, { fileName: string, isEntry: boolean, imports?: string[] }>} */
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  /** @type {Set<string>} */
  const visited = new Set();
  const queue = chunks.filter((c) => c.isEntry).map((c) => c.fileName);

  while (queue.length > 0) {
    const fileName = /** @type {string} */ (queue.pop());
    if (visited.has(fileName)) continue;
    const chunk = byFile.get(fileName);
    if (!chunk) continue;
    visited.add(fileName);
    for (const imp of chunk.imports ?? []) {
      if (!visited.has(imp) && byFile.has(imp)) {
        queue.push(imp);
      }
    }
  }

  let eagerRawBytes = 0;
  let eagerGzipBytes = 0;
  for (const fileName of visited) {
    const m = metricsByFile.get(fileName);
    if (m) {
      eagerRawBytes += m.rawBytes;
      eagerGzipBytes += m.gzipBytes;
    }
  }

  return {
    eagerChunks: visited.size,
    eagerRawBytes,
    eagerGzipBytes,
  };
}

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
function formatKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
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
 * Rolldown added `codeSplitting.groups[].debugName` in 1.3.x; older 1.1.x/1.2.x
 * versions warn with `Invalid output options ... Expected never`.
 * @param {string | undefined} rolldownVersion
 * @returns {boolean}
 */
function supportsGroupDebugName(rolldownVersion) {
  const parsed = parseMajorMinor(rolldownVersion);
  if (!parsed) return false;
  const [major, minor] = parsed;
  return major > 1 || (major === 1 && minor >= 3);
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
 *   includeVersionInChunkName: boolean,
 * }} opts
 */
function buildCodeSplitting(opts) {
  const {
    strategy,
    heavyHitterMinSize,
    vendorMinSize,
    vendorMaxSize,
    includeVersionInChunkName,
  } = opts;

  if (strategy === "monolith") {
    return false;
  }

  if (strategy === "vendor-split") {
    return {
      groups: [
        {
          name: "vendor",
          test: NODE_MODULES_RE,
          priority: 10,
          minSize: vendorMinSize,
          maxSize: vendorMaxSize,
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
      },
      {
        name: "vendor-rest",
        test: NODE_MODULES_RE,
        priority: 10,
        minSize: vendorMinSize,
        maxSize: vendorMaxSize,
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
  const strictExecutionOrder = userOptions.strictExecutionOrder ?? true;
  const includeVersionInChunkName =
    userOptions.includeVersionInChunkName ?? true;
  const chunkDir = (userOptions.chunkDir ?? "pkg").replace(/^\/+|\/+$/g, "");
  const report = parseEnvBool(
    process.env.CF_CHUNKS_REPORT,
    userOptions.report ?? true
  );
  const reportDir = userOptions.reportDir ?? ".cloudflare/chunk-report";
  const override = userOptions.override ?? Boolean(envStrategy);
  const explicitEnvironments = userOptions.environments;

  /** @type {Set<string>} */
  const activeEnvs = new Set();
  /** @type {Set<string>} */
  const multiEntryEnvs = new Set();
  /** @type {Set<string>} */
  const monolithFallbackEnvs = new Set();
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

      // Report-only passthrough: capture baseline metrics without modifying
      // Rolldown's codeSplitting, strictExecutionOrder, or chunkFileNames.
      if (strategy === "default") {
        return;
      }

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
              includeVersionInChunkName,
            });

      if (strategy === "monolith" && multiInput) {
        monolithFallbackEnvs.add(name);
        console.warn(
          `[cloudflare-chunks] Environment "${name}" has multiple entry points; ` +
            `Rolldown does not support codeSplitting: false on multi-entry builds. ` +
            `Using Rolldown's default baseline for "monolith".`
        );
      }

      const chunkFileNames = chunkDir
        ? `${chunkDir}/[name]-[hash].js`
        : `[name]-[hash].js`;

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

      let next = opts;
      let changed = false;

      // Safety fallback for frameworks (Astro, SvelteKit) that add multiple
      // entries after configEnvironment() runs.
      if (next.codeSplitting === false && multiEntryEnvs.has(envName)) {
        monolithFallbackEnvs.add(envName);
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
      if (badChunks.length > 0) {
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
      /** @type {Map<string, { rawBytes: number, gzipBytes: number }>} */
      const metricsByFile = new Map();
      /** @type {Array<{ fileName: string, nonVendorModuleCount: number }>} */
      const impureVendorChunks = [];

      const chunkSummaries = chunks
        .map((chunk) => {
          const buf = Buffer.from(chunk.code, "utf8");
          const rawBytes = buf.byteLength;
          const gzipBytes = gzipSync(buf, { level: 6 }).byteLength;
          const sha256 = createHash("sha256").update(buf).digest("hex").slice(0, 16);
          const modIds = Object.keys(chunk.modules ?? {});
          const moduleCount = modIds.length;

          metricsByFile.set(chunk.fileName, { rawBytes, gzipBytes });
          totalRawBytes += rawBytes;
          totalGzipBytes += gzipBytes;
          if (chunk.isEntry) {
            entryRawBytes += rawBytes;
          } else if (isVendorChunk(chunk)) {
            vendorRawBytes += rawBytes;
            if (
              chunk.name.startsWith("pkg-") ||
              chunk.name === "vendor" ||
              chunk.name.startsWith("vendor-")
            ) {
              const nonVendor = modIds.filter(
                (id) => !NODE_MODULES_RE.test(id) && !isBundlerOrRuntimeBuiltin(id)
              );
              if (nonVendor.length > 0) {
                impureVendorChunks.push({
                  fileName: chunk.fileName,
                  nonVendorModuleCount: nonVendor.length,
                });
              }
            }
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

      const eager = computeEagerStartup(chunks, metricsByFile);

      if (impureVendorChunks.length > 0) {
        this.warn(
          `[cloudflare-chunks] ${impureVendorChunks.length} vendor chunk(s) in "${envName}" ` +
            `captured non-node_modules modules (${impureVendorChunks.map((c) => `${c.fileName}: ${c.nonVendorModuleCount}`).join(", ")}). ` +
            `This can happen when a framework package imports a virtual manifest or app module.`
        );
      }

      const outDir = path.resolve(rootDir, reportDir);
      const safeEnv = envName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const reportPath = path.join(outDir, `${safeEnv}--${strategy}.json`);

      // Compare against previous build for the same (env, strategy) if present.
      /** @type {{ unchangedChunks: number, totalChunks: number, unchangedBytes: number, totalBytes: number, unchangedPct: number } | null} */
      let diffVsPrevious = null;
      try {
        const prev = JSON.parse(readFileSync(reportPath, "utf8"));
        if (Array.isArray(prev?.chunks)) {
          const prevHashes = new Set(prev.chunks.map((c) => c.sha256));
          let unchangedChunks = 0;
          let unchangedBytes = 0;
          for (const c of chunkSummaries) {
            if (prevHashes.has(c.sha256)) {
              unchangedChunks += 1;
              unchangedBytes += c.rawBytes;
            }
          }
          diffVsPrevious = {
            unchangedChunks,
            totalChunks: chunkSummaries.length,
            unchangedBytes,
            totalBytes: totalRawBytes,
            unchangedPct:
              totalRawBytes > 0
                ? Number(((unchangedBytes / totalRawBytes) * 100).toFixed(1))
                : 100,
          };
        }
      } catch {
        // No previous report for this (env, strategy).
      }

      const payload = {
        schemaVersion: 1,
        timestamp: new Date().toISOString(),
        environment: envName,
        strategy,
        monolithFallback: strategy === "monolith" && monolithFallbackEnvs.has(envName),
        options: {
          heavyHitterMinSize:
            strategy === "adaptive-100k" && heavyHitterMinSize === 50_000
              ? 100_000
              : heavyHitterMinSize,
          vendorMinSize,
          vendorMaxSize,
          strictExecutionOrder:
            strategy !== "monolith" && strategy !== "default"
              ? strictExecutionOrder
              : false,
        },
        rolldownVersion: this.meta?.rolldownVersion ?? null,
        buildDurationMs,
        summary: {
          chunkCount: chunkSummaries.length,
          totalRawBytes,
          totalGzipBytes,
          entryRawBytes,
          vendorRawBytes,
          vendorSharePct:
            totalRawBytes > 0
              ? Number(((vendorRawBytes / totalRawBytes) * 100).toFixed(1))
              : 0,
          eagerChunks: eager.eagerChunks,
          eagerRawBytes: eager.eagerRawBytes,
          eagerGzipBytes: eager.eagerGzipBytes,
        },
        impureVendorChunks,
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

      const diffNote = diffVsPrevious
        ? ` | vs prev build: ${diffVsPrevious.unchangedPct}% bytes unchanged (${diffVsPrevious.unchangedChunks}/${diffVsPrevious.totalChunks} chunks)`
        : "";

      console.log(
        `\n[cloudflare-chunks] env=${envName} strategy=${strategy} ` +
          `chunks=${chunkSummaries.length} raw=${formatKB(totalRawBytes)} ` +
          `gzip=${formatKB(totalGzipBytes)} eager=${formatKB(eager.eagerRawBytes)} (${eager.eagerChunks}ch) ` +
          `entry=${formatKB(entryRawBytes)} vendor=${formatKB(vendorRawBytes)}` +
          (buildDurationMs !== null ? ` build=${buildDurationMs}ms` : "") +
          diffNote
      );
    },
  };
}

export default cloudflareChunks;
