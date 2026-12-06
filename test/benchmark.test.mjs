import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
  return Object.fromEntries([
    { fileName: "main.cjs", code: entryCode, isEntry: true, imports: ["shared.js", "cloudflare:workers"], dynamicImports: ["route.js"] },
    { fileName: "other.mjs", code: "second", isEntry: true, imports: ["shared.js"] },
    { fileName: "shared.js", code: "shared", imports: ["main.cjs"] },
    { fileName: "route.js", code: routeCode },
  ].map((chunk) => [chunk.fileName, { type: "chunk", name: chunk.fileName, ...chunk }]));
}

function record(root, benchmarkCase, output, strategy = "baseline") {
  const plugin = cloudflareChunks({ strategy, benchmarkCase, reportDir: root });
  plugin.configResolved({ root });
  const config = plugin.configEnvironment("ssr", workerConfig, { command: "build" });
  if (strategy === "baseline") {
    assert.equal(config, undefined);
    assert.equal(plugin.outputOptions.call(context, workerConfig.build.rolldownOptions.output), null);
  }
  plugin.generateBundle.call(context, workerConfig.build.rolldownOptions.output, output);
  const label = benchmarkCase ? `--${benchmarkCase}` : "";
  return JSON.parse(readFileSync(join(root, `ssr--${strategy}${label}.json`)));
}

test("records the untouched Worker baseline and pairs each edit with its reference", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cf-chunks-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const reference = record(directory, "reference", bundle());
  assert.equal(reference.summary.staticGraph.chunkCount, 3);
  assert.equal(reference.summary.staticGraph.rawBytes, 17);
  assert.ok(reference.summary.staticGraph.gzipBytes < reference.summary.totalGzipBytes);
  assert.equal(record(directory, "no-op", bundle()).diffVsReference.unchangedPct, 100);
  assert.equal(record(directory, "entry-edit", bundle("edited")).diffVsReference.unchangedChunks, 3);
  assert.equal(record(directory, "route-edit", bundle("entry", "changed")).diffVsReference.unchangedChunks, 3);

  const report = execFileSync(process.execPath, [cli, directory], { encoding: "utf8" });
  assert.match(report, /Static Graph Gzip/);
  assert.match(report, /No-op.*Entry Edit.*Route Edit.*Dependency Update/);
  assert.match(report, /100% \(4\/4\)/);
  assert.match(report, /73.9% \(3\/4\)/);
  assert.match(report, /\(baseline\)/);
});

test("leaves comparisons blank when a reference is missing and retains legacy comparisons", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cf-chunks-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.equal(record(directory, "route-edit", bundle()).diffVsReference, null);
  assert.equal(record(directory, undefined, bundle()).diffVsPrevious, null);
  assert.equal(record(directory, undefined, bundle()).diffVsPrevious.unchangedPct, 100);
});
