import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareChunks, compareStrategyNames } from "../src/benchmark.mjs";
import { cloudflareChunks } from "../src/index.mjs";

const workerConfig = {
  resolve: { conditions: ["workerd"] },
  build: {
    rolldownOptions: {
      output: { codeSplitting: { groups: [] }, chunkFileNames: "custom/[name].mjs" },
    },
  },
};
const context = { environment: { name: "ssr" }, meta: { rolldownVersion: "1.3.4" } };
const cli = fileURLToPath(new URL("../bin/cf-chunks-report.mjs", import.meta.url));

function bundle(entryCode = "entry", routeCode = "route") {
  return Object.fromEntries(
    [
      {
        fileName: "main.cjs",
        code: entryCode,
        isEntry: true,
        imports: ["shared.js", "cloudflare:workers"],
        dynamicImports: ["route.js"],
      },
      { fileName: "other.mjs", code: "second", isEntry: true, imports: ["shared.js"] },
      { fileName: "shared.js", code: "shared", imports: ["main.cjs"] },
      { fileName: "route.js", code: routeCode },
    ].map((chunk) => [chunk.fileName, { type: "chunk", name: chunk.fileName, ...chunk }])
  );
}

function record(root, benchmarkCase, output, strategy = "baseline", extraOptions = {}) {
  const plugin = cloudflareChunks({
    strategy,
    benchmarkCase,
    reportDir: root,
    ...extraOptions,
  });
  plugin.configResolved({ root });
  const config = plugin.configEnvironment("ssr", workerConfig, { command: "build" });
  if (strategy === "baseline") {
    assert.equal(config, undefined);
    assert.equal(
      plugin.outputOptions.call(context, workerConfig.build.rolldownOptions.output),
      null
    );
  }
  plugin.generateBundle.call(context, workerConfig.build.rolldownOptions.output, output);
  const trimmedCase = benchmarkCase?.trim();
  const label = trimmedCase ? `--${trimmedCase}` : "";
  return JSON.parse(readFileSync(join(root, `ssr--${strategy}${label}.json`), "utf8"));
}

test("records untouched baseline, per-entry staticGraph, and sorted case tables", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cf-chunks-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const reference = record(directory, "reference", bundle());
  assert.equal(reference.options.heavyHitterMinSize, null);
  assert.equal(reference.options.vendorMinSize, null);
  assert.equal(reference.options.vendorMaxSize, null);
  assert.equal(reference.summary.staticGraph.chunkCount, 3);
  assert.equal(reference.summary.staticGraph.rawBytes, 17);
  assert.ok(reference.summary.staticGraph.gzipBytes < reference.summary.totalGzipBytes);
  assert.deepEqual(
    reference.summary.staticGraph.entries.map((e) => [e.fileName, e.chunkCount, e.rawBytes]),
    [
      ["main.cjs", 2, 11],
      ["other.mjs", 3, 17],
    ]
  );

  // Record a second strategy in reverse order to verify Table 2 follows STRATEGY_ORDER.
  const vendorBundle = Object.fromEntries(
    [
      {
        fileName: "main.js",
        code: "entry",
        isEntry: true,
        imports: ["pkg/vendor.js"],
      },
      {
        fileName: "pkg/vendor.js",
        code: Array.from({ length: 64 }, (_, i) => `vendor_symbol_${i}_${(i * 7919).toString(36)}`).join(";"),
      },
    ].map((chunk) => [chunk.fileName, { type: "chunk", name: chunk.fileName, ...chunk }])
  );
  record(directory, "reference", vendorBundle, "vendor-split", { override: true });
  record(directory, "no-op", vendorBundle, "vendor-split", { override: true });
  assert.equal(record(directory, "no-op", bundle()).diffVsReference.unchangedPct, 100);
  assert.equal(
    record(directory, "entry-edit", bundle("edited")).diffVsReference.unchangedChunks,
    3
  );
  assert.equal(
    record(directory, "route-edit", bundle("entry", "changed")).diffVsReference.unchangedChunks,
    3
  );

  const report = execFileSync(process.execPath, [cli, directory], { encoding: "utf8" });
  assert.match(report, /Static Graph Gzip/);
  // Named-case workflow omits the empty "Bytes Unchanged vs Previous" column.
  assert.doesNotMatch(report, /Bytes Unchanged vs Previous/);
  assert.match(report, /No-op \| Entry Edit \| Route Edit \| Dependency Update/);
  assert.match(report, /100% \(4\/4\)/);
  assert.match(report, /73\.9% \(3\/4\)/);
  assert.match(report, /\(baseline\)/);
  // Static Graph Gzip includes delta vs baseline for non-baseline rows.
  assert.match(report, /`vendor-split`.*KiB \(\+[0-9.]+%\)/);
  // Table 2 sorts baseline before vendor-split (matching STRATEGY_ORDER, not alphabetical).
  const casesSection = report.slice(report.indexOf("| Strategy | No-op"));
  assert.ok(
    casesSection.indexOf("| `baseline` |") < casesSection.indexOf("| `vendor-split` |")
  );
});

test("computes case diffs live regardless of build order and warns on stale or mismatched cases", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cf-chunks-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // Build route-edit BEFORE reference -> build-time diffVsReference is null,
  // but cf-chunks-report computes it live once reference exists and flags staleness.
  const earlyEdit = record(directory, "route-edit", bundle("entry", "changed"));
  assert.equal(earlyEdit.diffVsReference, null);

  // Without a reference, CLI does not print an empty Table 1 header.
  const withoutRef = execFileSync(process.execPath, [cli, directory], { encoding: "utf8" });
  assert.match(withoutRef, /No `reference` or unlabeled reports found/);
  assert.doesNotMatch(withoutRef, /\| Strategy \| Chunks \|/);

  // Force earlier timestamp so staleness check is deterministic even within 1ms.
  const editPath = join(directory, "ssr--baseline--route-edit.json");
  const editJson = JSON.parse(readFileSync(editPath, "utf8"));
  editJson.timestamp = "2026-01-01T00:00:00.000Z";
  editJson.options.strictExecutionOrder = true;
  writeFileSync(editPath, JSON.stringify(editJson, null, 2));

  record(directory, "reference", bundle());
  const withRef = execFileSync(process.execPath, [cli, directory], { encoding: "utf8" });
  assert.match(withRef, /70\.8% \(3\/4\)/);
  assert.match(withRef, /Warning: `baseline` \(route-edit\):/);
  assert.match(withRef, /options differ \(strictExecutionOrder\)/);
  assert.match(withRef, /built before current reference/);
});

test("retains legacy unlabeled comparisons, validates cases, and counts duplicate hashes as a multiset", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cf-chunks-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  assert.equal(record(directory, undefined, bundle()).diffVsPrevious, null);
  assert.equal(record(directory, undefined, bundle()).diffVsPrevious.unchangedPct, 100);
  const legacyReport = execFileSync(process.execPath, [cli, directory], { encoding: "utf8" });
  assert.match(legacyReport, /Bytes Unchanged vs Previous/);
  assert.match(legacyReport, /100% \(4\/4\)/);

  // Trims option whitespace and rejects unknown benchmarkCase.
  assert.equal(record(directory, "  no-op  ", bundle()).benchmarkCase, "no-op");
  assert.throws(() => cloudflareChunks({ benchmarkCase: "bogus" }), /Unknown benchmark case/);

  // Multiset comparison: 1 chunk with hash "aaa" in previous vs 2 chunks with hash "aaa" now.
  const diff = compareChunks(
    [{ fileName: "a.js", sha256: "aaa", rawBytes: 10 }],
    [
      { fileName: "a.js", sha256: "aaa", rawBytes: 10 },
      { fileName: "b.js", sha256: "aaa", rawBytes: 10 },
    ],
    20
  );
  assert.equal(diff.unchangedChunks, 1);
  assert.equal(diff.unchangedBytes, 10);
  assert.equal(diff.unchangedPct, 50);
  assert.equal(diff.samePathUnchangedChunks, 1);
  assert.equal(diff.samePathUnchangedPct, 50);

  // Suffixed strategies sort directly after their base strategy.
  const sorted = [
    "per-package",
    "vendor-split-stable-names",
    "adaptive-entries-aware",
    "vendor-split",
    "adaptive-100k",
    "vendor-split-entries-aware",
    "baseline",
  ].sort(compareStrategyNames);
  assert.deepEqual(sorted, [
    "baseline",
    "vendor-split",
    "vendor-split-entries-aware",
    "vendor-split-stable-names",
    "adaptive-100k",
    "adaptive-entries-aware",
    "per-package",
  ]);
});
