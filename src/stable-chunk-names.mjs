import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";

const WINDOWS_DRIVE_RE = /^([A-Za-z]):\//;
const VIRTUAL_ABS_PREFIX_RE =
  /^(\0(?:[A-Za-z0-9._+-]+:)?|[A-Za-z0-9._+-]{2,}:)(?=\/|[A-Za-z]:[\\/])/;
const NODE_MODULES_SEG_RE = /(?:^|\/)node_modules\//g;

function toPosix(p) {
  return p
    .replaceAll("\\", "/")
    .replace(WINDOWS_DRIVE_RE, (_, drive) => `${drive.toLowerCase()}:/`);
}

function stripTrailingSlashes(p) {
  return p === "/" || /^[a-z]:\/$/.test(p) ? p : p.replace(/\/+$/, "");
}

function isAbsolutePosix(p) {
  return p.startsWith("/") || WINDOWS_DRIVE_RE.test(p);
}

function relativeToRoot(posixPath, rootPath) {
  if (!isAbsolutePosix(posixPath) || !isAbsolutePosix(rootPath)) return null;
  const rootDrive = WINDOWS_DRIVE_RE.exec(rootPath)?.[1];
  const pathDrive = WINDOWS_DRIVE_RE.exec(posixPath)?.[1];
  if (rootDrive !== pathDrive) return null;
  const rel = path.posix.relative(rootPath, posixPath);
  if (rel === "") return ".";
  return rel.startsWith("../") || rel === ".." ? rel : `./${rel}`;
}

export function stableChunkFileNames(root, directory) {
  const roots = [stripTrailingSlashes(toPosix(root))];
  try {
    const realRoot = stripTrailingSlashes(toPosix(realpathSync(root)));
    if (!roots.includes(realRoot)) roots.push(realRoot);
  } catch {
    // Root may be virtual or non-existent in unit tests.
  }

  const prefix = directory ? `${directory}/` : "";

  function normalizeFsPath(rawPath) {
    const posixPath = toPosix(rawPath);

    // Normalize through the LAST `node_modules/` segment so hoisted monorepo
    // installs and pnpm `.pnpm/<pkg>@<ver>/node_modules/` stores produce
    // checkout- and patch-version-independent keys.
    let lastNmEnd = -1;
    for (const match of posixPath.matchAll(NODE_MODULES_SEG_RE)) {
      lastNmEnd = match.index + match[0].length;
    }
    if (lastNmEnd !== -1) {
      return `node_modules/${posixPath.slice(lastNmEnd)}`;
    }

    let best = null;
    for (const candidateRoot of roots) {
      const rel = relativeToRoot(posixPath, candidateRoot);
      if (rel !== null && (best === null || rel.length < best.length)) {
        best = rel;
      }
    }
    return best ?? posixPath;
  }

  function normalizeEmbeddedRoots(text) {
    let out = toPosix(text);
    for (const candidateRoot of roots) {
      if (candidateRoot !== "/" && !/^[a-z]:\/$/.test(candidateRoot)) {
        out = out.replaceAll(`${candidateRoot}/`, "./");
      }
    }
    return out;
  }

  function moduleKey(id) {
    if (id == null) return null;
    const prefixMatch = VIRTUAL_ABS_PREFIX_RE.exec(id);
    const virtualPrefix = prefixMatch ? prefixMatch[1] : "";
    const rest = virtualPrefix ? id.slice(virtualPrefix.length) : id;

    const suffixIdx = rest.search(/[?#]/);
    const filePart = suffixIdx === -1 ? rest : rest.slice(0, suffixIdx);
    const suffix = suffixIdx === -1 ? "" : normalizeEmbeddedRoots(rest.slice(suffixIdx));

    return `${virtualPrefix}${normalizeFsPath(filePart)}${suffix}`;
  }

  return (chunk) => {
    const name =
      chunk.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "chunk";
    const facadeKey = moduleKey(chunk.facadeModuleId);
    // Facade chunks (such as dynamic route modules) are uniquely identified by
    // their facade module ID, so adding or removing internal imports does not
    // rename the chunk and cascade into importers. Non-facade shared chunks
    // fall back to their name plus sorted, normalized module membership.
    const key =
      facadeKey !== null
        ? JSON.stringify(["facade", facadeKey])
        : JSON.stringify([
            "shared",
            chunk.name,
            [...new Set((chunk.moduleIds ?? []).map(moduleKey))].sort(),
          ]);
    const identity = createHash("sha256").update(key).digest("hex").slice(0, 16);
    return `${prefix}${name}-${identity}.js`;
  };
}
