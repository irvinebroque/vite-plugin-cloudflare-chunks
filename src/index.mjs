import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createPackageNamer } from "./package-name.mjs";

const VALID_STRATEGIES = new Set([
  "adaptive",
  "adaptive-100k",
  "vendor-split",
  "per-package",
  "monolith",
]);

const NODE_MODULES_RE = /[/\\]node_modules[/\\]/;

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
 * Rolldown added `codeSplitting.groups[].tags` (including `$initial`) in
 * 1.0.0-rc.16. All Rolldown 1.x GA releases (Vite 8+) support it; older
 * pre-1.0.0-rc.16 builds reject the unknown `tags` key.
 * @param {string | undefined} rolldownVersion
 * @returns {boolean}
 */
function supportsGroupTags(rolldownVersion) {
  if (!rolldownVersion) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?/.exec(rolldownVersion);
  if (!m) return true;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const rc = m[4] !== undefined ? Number(m[4]) : null;
  if (major > 1) return true;
  if (major < 1) return false;
  if (minor > 0 || patch > 0) return true;
  // 1.0.0 GA (no prerelease) or 1.0.0-rc.16+
  return rc === null ? !rolldownVersion.includes("-") : rc >= 16;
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
          tags: ["$initial"],
          priority: 20,
          minSize: vendorMinSize,
          maxSize: vendorMaxSize,
        },
        {
          name: "vendor-async",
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
          debugName: "cf-per-package-initial",
          test: NODE_MODULES_RE,
          tags: ["$initial"],
          priority: 20,
          minSize: 0,
        },
        {
          name: (id) => pkgNamer(id),
          debugName: "cf-per-package-async",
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
        debugName: "cf-heavy-hitters-initial",
        test: NODE_MODULES_RE,
        tags: ["$initial"],
        priority: 30,
        minSize: heavyMin,
      },
      {
        name: (id) => pkgNamer(id),
        debugName: "cf-heavy-hitters-async",
        test: NODE_MODULES_RE,
        priority: 20,
        minSize: heavyMin,
      },
      {
        name: "vendor-rest",
        test: NODE_MODULES_RE,
        tags: ["$initial"],
        priority: 15,
        minSize: vendorMinSize,
        maxSize: vendorMaxSize,
      },
      {
        name: "vendor-async",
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
        console.warn(
          `[cloudflare-chunks] Environment "${envName}" has multiple entry points; ` +
            `clearing codeSplitting: false and using Rolldown's default baseline for "monolith".`
        );
        next = { ...next, codeSplitting: undefined };
        changed = true;
      }

      // Strip `debugName` on Rolldown < 1.3 and `tags` on pre-1.0.0-rc.16
      // where the schema rejects unknown keys on codeSplitting.groups[].
      if (
        next.codeSplitting &&
        typeof next.codeSplitting === "object" &&
        Array.isArray(next.codeSplitting.groups)
      ) {
        const stripDebugName = !supportsGroupDebugName(this.meta?.rolldownVersion);
        const stripTags = !supportsGroupTags(this.meta?.rolldownVersion);

        if (stripDebugName || stripTags) {
          let groups = next.codeSplitting.groups;
          if (stripTags) {
            // Keep only the `$initial` group (with `tags` removed) when tags
            // are unsupported so we don't leave redundant duplicate groups.
            groups = groups
              .filter((g) => !(g && typeof g === "object" && !("tags" in g)))
              .map((g) => {
                if (g && typeof g === "object" && "tags" in g) {
                  const { tags: _omitTags, ...rest } = g;
                  return rest;
                }
                return g;
              });
          }
          if (stripDebugName) {
            groups = groups.map((g) => {
              if (g && typeof g === "object" && "debugName" in g) {
                const { debugName: _omit, ...rest } = g;
                return rest;
              }
              return g;
            });
          }
          next = {
            ...next,
            codeSplitting: { ...next.codeSplitting, groups },
          };
          changed = true;
        }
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
        options: {
          heavyHitterMinSize:
            strategy === "adaptive-100k" && heavyHitterMinSize === 50_000
              ? 100_000
              : heavyHitterMinSize,
          vendorMinSize,
          vendorMaxSize,
          strictExecutionOrder: strategy !== "monolith" ? strictExecutionOrder : false,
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

      const diffNote = diffVsPrevious
        ? ` | vs prev build: ${diffVsPrevious.unchangedPct}% bytes unchanged (${diffVsPrevious.unchangedChunks}/${diffVsPrevious.totalChunks} chunks)`
        : "";

      console.log(
        `\n[cloudflare-chunks] env=${envName} strategy=${strategy} ` +
          `chunks=${chunkSummaries.length} raw=${formatKB(totalRawBytes)} ` +
          `gzip=${formatKB(totalGzipBytes)} entry=${formatKB(entryRawBytes)} ` +
          `vendor=${formatKB(vendorRawBytes)}` +
          (buildDurationMs !== null ? ` build=${buildDurationMs}ms` : "") +
          diffNote
      );
    },
  };
}

export default cloudflareChunks;
