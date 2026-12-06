import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { cloudflareChunks } from "../src/index.mjs";

const REPORT_CLI = path.resolve(
  import.meta.dirname,
  "../bin/cf-chunks-report.mjs"
);

describe("report metrics: eager startup, default baseline, and impure-vendor warnings", () => {
  it("treats strategy: 'default' as a report-only passthrough", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "cf-chunks-default-"));
    try {
      const plugin = cloudflareChunks({
        strategy: "default",
        reportDir: tmp,
      });
      plugin.configResolved({ root: tmp });

      const envConfig = plugin.configEnvironment(
        "ssr",
        { resolve: { conditions: ["workerd"] } },
        { command: "build" }
      );
      assert.equal(envConfig, undefined);

      const warnings = [];
      const ctx = {
        environment: { name: "ssr", config: { build: {} } },
        meta: { rolldownVersion: "1.3.4" },
        warn: (msg) => warnings.push(msg),
        error: (msg) => {
          throw new Error(msg);
        },
      };

      plugin.buildStart.call(ctx, { input: { entry: "src/worker.ts" } });
      plugin.generateBundle.call(
        ctx,
        {},
        {
          "entry.mjs": {
            type: "chunk",
            fileName: "entry.mjs",
            name: "entry",
            isEntry: true,
            code: "import './shared.mjs'; export default {};",
            imports: ["shared.mjs", "cloudflare:workers"],
            dynamicImports: ["lazy.mjs"],
            modules: { "/app/src/worker.ts": {} },
          },
          "shared.mjs": {
            type: "chunk",
            fileName: "shared.mjs",
            name: "shared",
            isEntry: false,
            code: "export const shared = 1;",
            imports: [],
            dynamicImports: [],
            modules: { "/app/src/shared.ts": {} },
          },
          "lazy.mjs": {
            type: "chunk",
            fileName: "lazy.mjs",
            name: "lazy",
            isEntry: false,
            code: "export const lazy = '" + "x".repeat(4000) + "';",
            imports: [],
            dynamicImports: [],
            modules: { "/app/src/lazy.ts": {} },
          },
        }
      );

      assert.equal(warnings.length, 0);
      const report = JSON.parse(
        readFileSync(path.join(tmp, "ssr--default.json"), "utf8")
      );
      assert.equal(report.strategy, "default");
      assert.equal(report.summary.chunkCount, 3);
      // Only entry.mjs + shared.mjs are statically reachable; lazy.mjs is excluded.
      assert.equal(report.summary.eagerChunks, 2);
      assert.ok(report.summary.eagerRawBytes < report.summary.totalRawBytes);
      assert.equal(
        report.summary.eagerRawBytes,
        Buffer.byteLength("import './shared.mjs'; export default {};") +
          Buffer.byteLength("export const shared = 1;")
      );
      assert.deepEqual(report.impureVendorChunks, []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("warns and records impureVendorChunks when a vendor chunk captures non-node_modules modules", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "cf-chunks-impure-"));
    try {
      const plugin = cloudflareChunks({
        strategy: "adaptive",
        reportDir: tmp,
      });
      plugin.configResolved({ root: tmp });
      plugin.configEnvironment(
        "ssr",
        { resolve: { conditions: ["workerd"] } },
        { command: "build" }
      );

      const warnings = [];
      const ctx = {
        environment: { name: "ssr", config: { build: {} } },
        meta: { rolldownVersion: "1.3.4" },
        warn: (msg) => warnings.push(msg),
        error: (msg) => {
          throw new Error(msg);
        },
      };

      plugin.buildStart.call(ctx, { input: "src/worker.ts" });
      plugin.generateBundle.call(
        ctx,
        {},
        {
          "entry.mjs": {
            type: "chunk",
            fileName: "entry.mjs",
            name: "entry",
            isEntry: true,
            code: "export default {};",
            imports: ["pkg/pkg-astro-v7.4.13-abc.js", "pkg/pkg-zod-v4.6.7-def.js"],
            modules: { "/app/src/worker.ts": {} },
          },
          "pkg/pkg-astro-v7.4.13-abc.js": {
            type: "chunk",
            fileName: "pkg/pkg-astro-v7.4.13-abc.js",
            name: "pkg-astro-v7.4.13",
            isEntry: false,
            code: "export const a = 1;",
            imports: [],
            modules: {
              "/app/node_modules/astro/index.js": {},
              "\0virtual:astro:manifest": {},
              "builtin:esm-external-require-util": {},
            },
          },
          "pkg/pkg-zod-v4.6.7-def.js": {
            type: "chunk",
            fileName: "pkg/pkg-zod-v4.6.7-def.js",
            name: "pkg-zod-v4.6.7",
            isEntry: false,
            code: "export const z = 1;",
            imports: [],
            modules: {
              "/app/node_modules/zod/index.js": {},
              "\0rolldown/runtime.js": {},
            },
          },
        }
      );

      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /pkg-astro-v7\.4\.13-abc\.js: 1/);

      const report = JSON.parse(
        readFileSync(path.join(tmp, "ssr--adaptive.json"), "utf8")
      );
      assert.deepEqual(report.impureVendorChunks, [
        { fileName: "pkg/pkg-astro-v7.4.13-abc.js", nonVendorModuleCount: 1 },
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders Eager Startup column, default baseline, monolith fallback label, and impure warning in cf-chunks-report", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "cf-chunks-cli-"));
    try {
      writeFileSync(
        path.join(tmp, "ssr--default.json"),
        JSON.stringify({
          environment: "ssr",
          strategy: "default",
          rolldownVersion: "1.3.4",
          buildDurationMs: 2000,
          summary: {
            chunkCount: 100,
            totalRawBytes: 1024 * 1000,
            totalGzipBytes: 1024 * 200,
            entryRawBytes: 1024 * 100,
            vendorRawBytes: 1024 * 300,
            eagerChunks: 10,
            eagerRawBytes: 1024 * 400,
            eagerGzipBytes: 1024 * 80,
          },
          impureVendorChunks: [],
          diffVsPrevious: {
            unchangedChunks: 98,
            totalChunks: 100,
            unchangedPct: 90.0,
          },
          chunks: [],
        })
      );
      writeFileSync(
        path.join(tmp, "ssr--monolith.json"),
        JSON.stringify({
          environment: "ssr",
          strategy: "monolith",
          monolithFallback: true,
          rolldownVersion: "1.3.4",
          buildDurationMs: 2100,
          summary: {
            chunkCount: 100,
            totalRawBytes: 1024 * 1000,
            totalGzipBytes: 1024 * 200,
            entryRawBytes: 1024 * 100,
            vendorRawBytes: 1024 * 300,
            eagerChunks: 10,
            eagerRawBytes: 1024 * 400,
            eagerGzipBytes: 1024 * 80,
          },
          impureVendorChunks: [],
          diffVsPrevious: null,
          chunks: [],
        })
      );
      writeFileSync(
        path.join(tmp, "ssr--adaptive.json"),
        JSON.stringify({
          environment: "ssr",
          strategy: "adaptive",
          rolldownVersion: "1.3.4",
          buildDurationMs: 1800,
          summary: {
            chunkCount: 90,
            totalRawBytes: 1024 * 1050,
            totalGzipBytes: 1024 * 210,
            entryRawBytes: 1024 * 60,
            vendorRawBytes: 1024 * 500,
            eagerChunks: 12,
            eagerRawBytes: 1024 * 600,
            eagerGzipBytes: 1024 * 120,
          },
          impureVendorChunks: [
            { fileName: "pkg/pkg-astro-v7.4.13-abc.js", nonVendorModuleCount: 2 },
          ],
          diffVsPrevious: {
            unchangedChunks: 89,
            totalChunks: 90,
            unchangedPct: 95.0,
          },
          chunks: [],
        })
      );

      const md = execFileSync(process.execPath, [REPORT_CLI, tmp], {
        encoding: "utf8",
      });
      assert.match(md, /Total Gzip \(vs default\)/);
      assert.match(md, /Eager Startup \(vs default\)/);
      assert.match(md, /`monolith` \*\(fallback\)\*/);
      assert.match(md, /600\.0 KB \(\+50\.0%\)/);
      assert.match(md, /Non-`node_modules` modules were captured inside vendor chunks/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stays backward compatible with older report JSON files lacking eagerRawBytes", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "cf-chunks-legacy-"));
    try {
      writeFileSync(
        path.join(tmp, "worker--monolith.json"),
        JSON.stringify({
          environment: "worker",
          strategy: "monolith",
          rolldownVersion: "1.2.18",
          buildDurationMs: 170,
          summary: {
            chunkCount: 1,
            totalRawBytes: 1024 * 500,
            totalGzipBytes: 1024 * 100,
            entryRawBytes: 1024 * 500,
            vendorRawBytes: 0,
          },
          diffVsPrevious: null,
          chunks: [],
        })
      );

      const md = execFileSync(process.execPath, [REPORT_CLI, tmp], {
        encoding: "utf8",
      });
      assert.match(md, /Total Gzip \(vs monolith\)/);
      assert.doesNotMatch(md, /Eager Startup/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
