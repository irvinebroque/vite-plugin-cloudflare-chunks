import { readFileSync } from "node:fs";

export const BENCHMARK_CASES = [
  "reference",
  "no-op",
  "entry-edit",
  "route-edit",
  "dependency-update",
];

export function staticGraph(chunks, summaries) {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const sizes = new Map(summaries.map((chunk) => [chunk.fileName, chunk]));
  const queue = chunks.filter((chunk) => chunk.isEntry);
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

export function compareWithReport(reportPath, chunks, totalBytes) {
  try {
    const previous = JSON.parse(readFileSync(reportPath, "utf8"));
    if (!Array.isArray(previous?.chunks)) return null;

    const hashes = new Set(previous.chunks.map((chunk) => chunk.sha256));
    const unchanged = chunks.filter((chunk) => hashes.has(chunk.sha256));
    const unchangedBytes = unchanged.reduce((sum, chunk) => sum + chunk.rawBytes, 0);
    return {
      unchangedChunks: unchanged.length,
      totalChunks: chunks.length,
      unchangedBytes,
      totalBytes,
      unchangedPct: totalBytes
        ? Number(((unchangedBytes / totalBytes) * 100).toFixed(1))
        : 100,
    };
  } catch {
    return null;
  }
}
