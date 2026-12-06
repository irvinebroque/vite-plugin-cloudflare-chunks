#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const reportDir = path.resolve(
  process.cwd(),
  process.argv[2] || ".cloudflare/chunk-report"
);

const STRATEGY_ORDER = [
  "default",
  "monolith",
  "vendor-split",
  "adaptive-100k",
  "adaptive",
  "per-package",
];

function formatKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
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

for (const [envName, reports] of byEnv.entries()) {
  reports.sort((a, b) => {
    const ia = STRATEGY_ORDER.indexOf(a.strategy);
    const ib = STRATEGY_ORDER.indexOf(b.strategy);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const baseline =
    reports.find((r) => r.strategy === "default") ??
    reports.find((r) => r.strategy === "monolith") ??
    reports[0];

  const baselineLabel = baseline?.strategy === "default" ? "default" : "monolith";
  const hasEager = reports.some((r) => typeof r.summary?.eagerRawBytes === "number");

  console.log(`### Environment: \`${envName}\``);
  if (baseline?.rolldownVersion) {
    console.log(`- Rolldown: \`${baseline.rolldownVersion}\``);
  }
  console.log("");
  if (hasEager) {
    console.log(
      `| Strategy | Chunks | Total Raw | Total Gzip (vs ${baselineLabel}) | Eager Startup (vs ${baselineLabel}) | Entry Chunk | Vendor Chunks | Build Time | App-Edit Cache Reuse |`
    );
    console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  } else {
    console.log(
      `| Strategy | Chunks | Total Raw | Total Gzip (vs ${baselineLabel}) | Entry Chunk | Vendor Chunks | Build Time | App-Edit Cache Reuse |`
    );
    console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
  }

  for (const r of reports) {
    const s = r.summary;
    const strategyLabel =
      r.strategy === "monolith" && r.monolithFallback
        ? `\`monolith\` *(fallback)*`
        : `\`${r.strategy}\``;
    const gzipDelta =
      r === baseline
        ? "baseline"
        : formatDeltaPct(s.totalGzipBytes, baseline.summary.totalGzipBytes);
    const reuse = r.diffVsPrevious
      ? `${r.diffVsPrevious.unchangedPct}% (${r.diffVsPrevious.unchangedChunks}/${r.diffVsPrevious.totalChunks})`
      : "—";
    const buildMs = r.buildDurationMs !== null ? `${r.buildDurationMs} ms` : "—";

    if (hasEager) {
      let eagerCell = "—";
      if (typeof s.eagerRawBytes === "number") {
        const eagerDelta =
          r === baseline
            ? "baseline"
            : formatDeltaPct(s.eagerRawBytes, baseline.summary.eagerRawBytes);
        eagerCell = `${formatKB(s.eagerRawBytes)} (${eagerDelta})`;
      }
      console.log(
        `| ${strategyLabel} | ${s.chunkCount} | ${formatKB(s.totalRawBytes)} | ${formatKB(s.totalGzipBytes)} (${gzipDelta}) | ${eagerCell} | ${formatKB(s.entryRawBytes)} | ${formatKB(s.vendorRawBytes)} | ${buildMs} | ${reuse} |`
      );
    } else {
      console.log(
        `| ${strategyLabel} | ${s.chunkCount} | ${formatKB(s.totalRawBytes)} | ${formatKB(s.totalGzipBytes)} (${gzipDelta}) | ${formatKB(s.entryRawBytes)} | ${formatKB(s.vendorRawBytes)} | ${buildMs} | ${reuse} |`
      );
    }
  }

  const impureNotes = reports.filter(
    (r) => Array.isArray(r.impureVendorChunks) && r.impureVendorChunks.length > 0
  );
  if (impureNotes.length > 0) {
    console.log("");
    console.log(
      `> **Warning:** Non-\`node_modules\` modules were captured inside vendor chunks in: ` +
        impureNotes
          .map(
            (r) =>
              `\`${r.strategy}\` (${r.impureVendorChunks.length} chunk${r.impureVendorChunks.length === 1 ? "" : "s"})`
          )
          .join(", ") +
        "."
    );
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
        `| \`${c.fileName}\` | ${c.isEntry ? "entry" : "chunk"} | ${formatKB(c.rawBytes)} | ${formatKB(c.gzipBytes)} | ${c.moduleCount} |`
      );
    }
    console.log("\n</details>");
  }
  console.log("");
}
