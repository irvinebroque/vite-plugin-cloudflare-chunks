#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { BENCHMARK_CASES } from "../src/benchmark.mjs";

const reportDir = path.resolve(
  process.cwd(),
  process.argv[2] || ".cloudflare/chunk-report"
);

const STRATEGY_ORDER = [
  "baseline",
  "monolith",
  "vendor-split",
  "adaptive-100k",
  "adaptive",
  "per-package",
];

function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function formatDeltaPct(current, baseline) {
  if (!baseline || baseline === 0) return "—";
  const pct = ((current - baseline) / baseline) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

let files;
try {
  files = readdirSync(reportDir).filter((f) => f.endsWith(".json"));
} catch {
  console.error(`No report directory found at ${reportDir}`);
  console.error(
    `Run one or more builds with CF_CHUNKS_STRATEGY=<strategy> first.`
  );
  process.exit(1);
}

if (files.length === 0) {
  console.error(`No JSON reports found in ${reportDir}`);
  process.exit(1);
}

/** @type {Map<string, any[]>} */
const byEnv = new Map();
for (const file of files) {
  try {
    const data = JSON.parse(readFileSync(path.join(reportDir, file), "utf8"));
    if (!data?.environment || !data?.strategy || !data?.summary) continue;
    const list = byEnv.get(data.environment) ?? [];
    list.push(data);
    byEnv.set(data.environment, list);
  } catch {
    // skip invalid json
  }
}

function formatReuse(diff) {
  return diff ? `${diff.unchangedPct}% (${diff.unchangedChunks}/${diff.totalChunks})` : "—";
}

for (const [envName, allReports] of byEnv.entries()) {
  const references = allReports.filter((r) => r.benchmarkCase === "reference");
  const referenceStrategies = new Set(references.map((r) => r.strategy));
  const reports = [
    ...references,
    ...allReports.filter((r) => !r.benchmarkCase && !referenceStrategies.has(r.strategy)),
  ];
  reports.sort((a, b) => {
    const ia = STRATEGY_ORDER.indexOf(a.strategy);
    const ib = STRATEGY_ORDER.indexOf(b.strategy);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const baseline = reports.find((r) => r.strategy === "baseline")
    ?? reports.find((r) => r.strategy === "monolith")
    ?? reports[0];

  console.log(`### Environment: \`${envName}\``);
  if (baseline?.rolldownVersion) {
    console.log(`- Rolldown: \`${baseline.rolldownVersion}\``);
  }
  if (reports.some((r) => r.multiEntryFallback)) {
    console.log("- Multi-entry `monolith` builds use Rolldown’s splitting fallback.");
  }
  console.log("");
  console.log(
    "| Strategy | Chunks | Total Raw | Total Gzip | Static Graph Gzip | Entry Chunks | Vendor Chunks | Build Time | Bytes Unchanged vs Previous |"
  );
  console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|");

  for (const r of reports) {
    const s = r.summary;
    const gzipDelta =
      r === baseline
        ? "baseline"
        : formatDeltaPct(s.totalGzipBytes, baseline?.summary.totalGzipBytes);
    const reuse = formatReuse(r.diffVsPrevious);
    const staticGzip = s.staticGraph ? formatKiB(s.staticGraph.gzipBytes) : "—";
    const buildMs = r.buildDurationMs !== null ? `${r.buildDurationMs} ms` : "—";

    console.log(
      `| \`${r.strategy}\` | ${s.chunkCount} | ${formatKiB(s.totalRawBytes)} | ${formatKiB(s.totalGzipBytes)} (${gzipDelta}) | ${staticGzip} | ${formatKiB(s.entryRawBytes)} | ${formatKiB(s.vendorRawBytes)} | ${buildMs} | ${reuse} |`
    );
  }

  const cases = allReports.filter((r) => r.benchmarkCase && r.benchmarkCase !== "reference");
  if (cases.length) {
    console.log("");
    console.log("| Strategy | No-op | Entry Edit | Route Edit | Dependency Update |");
    console.log("|---|---:|---:|---:|---:|");
    for (const strategy of [...new Set(cases.map((r) => r.strategy))]) {
      const cells = BENCHMARK_CASES.slice(1).map((benchmarkCase) => {
        const result = cases.find((r) => r.strategy === strategy && r.benchmarkCase === benchmarkCase);
        return formatReuse(result?.diffVsReference);
      });
      console.log(`| \`${strategy}\` | ${cells.join(" | ")} |`);
    }
    console.log("");
    console.log("Each case reports bytes unchanged versus its strategy’s reference. A changed no-op rebuild can indicate unstable build inputs.");
  }

  const adaptive =
    reports.find((r) => r.strategy === "adaptive") ??
    reports.find((r) => r.strategy === "adaptive-100k");
  if (adaptive?.chunks?.length) {
    console.log("");
    console.log(
      `<details><summary>Top chunks for <code>${adaptive.strategy}</code> (${adaptive.chunks.length} total)</summary>\n`
    );
    console.log("| Chunk | Role | Raw | Gzip | Modules |");
    console.log("|---|---|---:|---:|---:|");
    for (const c of adaptive.chunks.slice(0, 15)) {
      console.log(
        `| \`${c.fileName}\` | ${c.isEntry ? "entry" : "chunk"} | ${formatKiB(c.rawBytes)} | ${formatKiB(c.gzipBytes)} | ${c.moduleCount} |`
      );
    }
    console.log("\n</details>");
  }
  console.log("");
}
