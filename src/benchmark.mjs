import { readFileSync } from "node:fs";

export const BENCHMARK_CASES = [
  "reference",
  "no-op",
  "entry-edit",
  "route-edit",
  "dependency-update",
];

export const STRATEGY_ORDER = [
  "baseline",
  "monolith",
  "vendor-split",
  "adaptive-100k",
  "adaptive",
  "per-package",
];

const SUFFIX_ORDER = [
  "",
  "-entries-aware",
  "-stable-names",
  "-entries-aware-stable-names",
];

// Match longest base names first so "adaptive-100k" matches before "adaptive".
const SORTED_BASES = [...STRATEGY_ORDER].sort((a, b) => b.length - a.length);

function parseStrategySortKey(strategy) {
  for (const base of SORTED_BASES) {
    if (strategy === base || strategy.startsWith(`${base}-`)) {
      const suffix = strategy.slice(base.length);
      const suffixIdx = SUFFIX_ORDER.indexOf(suffix);
      return [
        STRATEGY_ORDER.indexOf(base),
        suffixIdx === -1 ? SUFFIX_ORDER.length : suffixIdx,
        suffix,
      ];
    }
  }
  return [STRATEGY_ORDER.length, SUFFIX_ORDER.length, strategy];
}

export function compareStrategyNames(a, b) {
  const ka = parseStrategySortKey(a);
  const kb = parseStrategySortKey(b);
  if (ka[0] !== kb[0]) return ka[0] - kb[0];
  if (ka[1] !== kb[1]) return ka[1] - kb[1];
  return ka[2].localeCompare(kb[2]);
}

function walkStaticGraph(seeds, byName, sizes) {
  const queue = [...seeds];
  const seen = new Set();
  let rawBytes = 0;
  let gzipBytes = 0;

  while (queue.length) {
    const chunk = queue.pop();
    if (seen.has(chunk.fileName)) continue;
    seen.add(chunk.fileName);
    const size = sizes.get(chunk.fileName);
    rawBytes += size.rawBytes;
    gzipBytes += size.gzipBytes;
    for (const imported of chunk.imports ?? []) {
      const dependency = byName.get(imported);
      if (dependency && !seen.has(imported)) queue.push(dependency);
    }
  }
  return { chunkCount: seen.size, rawBytes, gzipBytes };
}

export function staticGraph(chunks, summaries) {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const sizes = new Map(summaries.map((chunk) => [chunk.fileName, chunk]));
  const entryChunks = chunks
    .filter((chunk) => chunk.isEntry)
    .sort((a, b) => a.fileName.localeCompare(b.fileName));
  const combined = walkStaticGraph(entryChunks, byName, sizes);
  const entries = entryChunks.map((entry) => ({
    fileName: entry.fileName,
    ...walkStaticGraph([entry], byName, sizes),
  }));
  return { ...combined, entries };
}

export function compareChunks(previousChunks, currentChunks, totalBytes) {
  if (!Array.isArray(previousChunks)) return null;

  // Match content hashes as a multiset so duplicate chunks cannot over-count.
  const hashCounts = new Map();
  const pathHashes = new Map();
  for (const chunk of previousChunks) {
    hashCounts.set(chunk.sha256, (hashCounts.get(chunk.sha256) ?? 0) + 1);
    if (chunk.fileName) pathHashes.set(chunk.fileName, chunk.sha256);
  }

  let unchangedChunks = 0;
  let unchangedBytes = 0;
  let samePathUnchangedChunks = 0;
  let samePathUnchangedBytes = 0;

  for (const chunk of currentChunks) {
    const remaining = hashCounts.get(chunk.sha256) ?? 0;
    if (remaining > 0) {
      hashCounts.set(chunk.sha256, remaining - 1);
      unchangedChunks += 1;
      unchangedBytes += chunk.rawBytes;
    }
    if (chunk.fileName && pathHashes.get(chunk.fileName) === chunk.sha256) {
      samePathUnchangedChunks += 1;
      samePathUnchangedBytes += chunk.rawBytes;
    }
  }

  const pct = (bytes) =>
    totalBytes ? Number(((bytes / totalBytes) * 100).toFixed(1)) : 100;

  return {
    unchangedChunks,
    totalChunks: currentChunks.length,
    unchangedBytes,
    totalBytes,
    unchangedPct: pct(unchangedBytes),
    samePathUnchangedChunks,
    samePathUnchangedBytes,
    samePathUnchangedPct: pct(samePathUnchangedBytes),
  };
}

export function compareWithReport(reportPath, chunks, totalBytes) {
  try {
    const previous = JSON.parse(readFileSync(reportPath, "utf8"));
    return compareChunks(previous?.chunks, chunks, totalBytes);
  } catch {
    return null;
  }
}

export function reportMismatchReasons(reference, candidate) {
  const reasons = [];
  if (!reference || !candidate) return reasons;

  if (
    reference.rolldownVersion &&
    candidate.rolldownVersion &&
    reference.rolldownVersion !== candidate.rolldownVersion
  ) {
    reasons.push(
      `Rolldown version changed (${reference.rolldownVersion} vs ${candidate.rolldownVersion})`
    );
  }

  const refOpts = reference.options ?? {};
  const candOpts = candidate.options ?? {};
  const optionKeys = new Set([...Object.keys(refOpts), ...Object.keys(candOpts)]);
  const changedKeys = [...optionKeys]
    .sort()
    .filter((key) => refOpts[key] !== candOpts[key]);
  if (changedKeys.length > 0) {
    reasons.push(`options differ (${changedKeys.join(", ")})`);
  }

  const refTime = Date.parse(reference.timestamp ?? "");
  const candTime = Date.parse(candidate.timestamp ?? "");
  if (Number.isFinite(refTime) && Number.isFinite(candTime) && candTime < refTime) {
    reasons.push("built before current reference");
  }

  return reasons;
}
