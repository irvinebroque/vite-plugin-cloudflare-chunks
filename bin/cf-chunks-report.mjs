#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  BENCHMARK_CASES,
  compareChunks,
  compareStrategyNames,
  reportMismatchReasons,
} from "../src/benchmark.mjs";

const reportDir = path.resolve(
  process.cwd(),
  process.argv[2] || ".cloudflare/chunk-report"
);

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
  return diff
    ? `${diff.unchangedPct}% (${diff.unchangedChunks}/${diff.totalChunks})`
    : "—";
}

for (const [envName, allReports] of byEnv.entries()) {
  const references = allReports.filter((r) => r.benchmarkCase === "reference");
  const referenceByStrategy = new Map(references.map((r) => [r.strategy, r]));
  const unlabeled = allReports.filter(
    (r) => !r.benchmarkCase && !referenceByStrategy.has(r.strategy)
  );
  const reports = [...references, ...unlabeled].sort((a, b) =>
    compareStrategyNames(a.strategy, b.strategy)
  );

  const baseline =
    reports.find((r) => r.strategy === "baseline") ??
    reports.find((r) => r.strategy === "monolith") ??
    reports[0];

  const rolldownVersion =
    baseline?.rolldownVersion ??
    allReports.find((r) => r.rolldownVersion)?.rolldownVersion;

  console.log(`### Environment: \`${envName}\``);
  if (rolldownVersion) {
    console.log(`- Rolldown: \`${rolldownVersion}\``);
  }
  if (reports.some((r) => r.multiEntryFallback)) {
    console.log(
      "- Multi-entry `monolith` builds use Rolldown’s splitting fallback."
    );
  }
  const multiEntryGraph = reports.find(
    (r) => (r.summary.staticGraph?.entries?.length ?? 0) > 1
  );
  if (multiEntryGraph) {
    const names = multiEntryGraph.summary.staticGraph.entries
      .map((entry) => `\`${entry.fileName}\``)
      .join(", ");
    console.log(
      `- Static Graph Gzip is the union of all emitted entries (${names}); per-entry totals are in the JSON reports.`
    );
  }
  if (references.length > 0 && unlabeled.length > 0) {
    console.log(
      "- Warning: mixed named `reference` reports and unlabeled reports in this directory; clear the report directory between runs."
    );
  }
  console.log("");

  if (reports.length > 0) {
    const showDiffVsPrevious = reports.some((r) => r.diffVsPrevious != null);
    const headers = [
      "Strategy",
      "Chunks",
      "Total Raw",
      "Total Gzip",
      "Static Graph Gzip",
      "Entry Chunks",
      "Vendor Chunks",
      "Build Time",
      ...(showDiffVsPrevious ? ["Bytes Unchanged vs Previous"] : []),
    ];
    const align = ["---", ...headers.slice(1).map(() => "---:")];
    console.log(`| ${headers.join(" | ")} |`);
    console.log(`|${align.join("|")}|`);

    const baselineStaticGzip = baseline?.summary.staticGraph?.gzipBytes;

    for (const r of reports) {
      const s = r.summary;
      const gzipDelta =
        r === baseline
          ? "baseline"
          : formatDeltaPct(s.totalGzipBytes, baseline?.summary.totalGzipBytes);
      let staticGzip = "—";
      if (s.staticGraph) {
        const staticDelta =
          r === baseline
            ? "baseline"
            : formatDeltaPct(s.staticGraph.gzipBytes, baselineStaticGzip);
        staticGzip =
          staticDelta === "—"
            ? formatKiB(s.staticGraph.gzipBytes)
            : `${formatKiB(s.staticGraph.gzipBytes)} (${staticDelta})`;
      }
      const buildMs =
        r.buildDurationMs !== null ? `${r.buildDurationMs} ms` : "—";

      const cells = [
        `\`${r.strategy}\``,
        String(s.chunkCount),
        formatKiB(s.totalRawBytes),
        `${formatKiB(s.totalGzipBytes)} (${gzipDelta})`,
        staticGzip,
        formatKiB(s.entryRawBytes),
        formatKiB(s.vendorRawBytes),
        buildMs,
        ...(showDiffVsPrevious ? [formatReuse(r.diffVsPrevious)] : []),
      ];
      console.log(`| ${cells.join(" | ")} |`);
    }
  } else {
    console.log(
      "No `reference` or unlabeled reports found for this environment; showing named cases only."
    );
  }

  const cases = allReports.filter(
    (r) => r.benchmarkCase && r.benchmarkCase !== "reference"
  );
  if (cases.length) {
    const caseStrategies = [...new Set(cases.map((r) => r.strategy))].sort(
      compareStrategyNames
    );
    const warnings = [];

    console.log("");
    console.log(
      "| Strategy | No-op | Entry Edit | Route Edit | Dependency Update |"
    );
    console.log("|---|---:|---:|---:|---:|");
    for (const strategy of caseStrategies) {
      const reference = referenceByStrategy.get(strategy);
      const cells = BENCHMARK_CASES.slice(1).map((benchmarkCase) => {
        const result = cases.find(
          (r) => r.strategy === strategy && r.benchmarkCase === benchmarkCase
        );
        if (!result) return "—";

        // Compute live against the current reference when present so diffs
        // stay accurate regardless of build order or rebuilt references.
        const diff =
          reference && Array.isArray(result.chunks)
            ? compareChunks(
                reference.chunks,
                result.chunks,
                result.summary.totalRawBytes
              )
            : reference
              ? result.diffVsReference
              : null;

        if (reference) {
          const reasons = reportMismatchReasons(reference, result);
          if (reasons.length > 0) {
            warnings.push(
              `\`${strategy}\` (${benchmarkCase}): ${reasons.join("; ")}`
            );
          }
        }
        return formatReuse(diff);
      });
      console.log(`| \`${strategy}\` | ${cells.join(" | ")} |`);
    }
    console.log("");
    console.log(
      "Each case reports bytes unchanged versus its strategy’s reference. A changed no-op rebuild can indicate unstable build inputs."
    );
    if (warnings.length > 0) {
      console.log("");
      for (const warning of warnings) {
        console.log(`- Warning: ${warning}`);
      }
    }
  }

  const adaptive =
    reports.find((r) => r.strategy === "adaptive") ??
    reports.find((r) => r.strategy === "adaptive-100k") ??
    reports.find((r) => r.strategy.startsWith("adaptive-"));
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
