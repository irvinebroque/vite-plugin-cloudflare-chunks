import { createHash } from "node:crypto";

export function stableChunkFileNames(root, directory) {
  const rootPrefix = root.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const prefix = directory ? `${directory}/` : "";

  function moduleKey(id) {
    if (id == null) return null;
    const normalized = id.replaceAll("\\", "/");
    return normalized.startsWith(rootPrefix)
      ? `./${normalized.slice(rootPrefix.length)}`
      : normalized;
  }

  return (chunk) => {
    const name = chunk.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "chunk";
    const key = JSON.stringify([
      chunk.name,
      moduleKey(chunk.facadeModuleId),
      chunk.moduleIds.map(moduleKey).sort(),
    ]);
    const identity = createHash("sha256").update(key).digest("hex").slice(0, 16);
    return `${prefix}${name}-${identity}.js`;
  };
}
