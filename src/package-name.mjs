import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Strip query strings, hashes, and leading Vite/Rolldown virtual prefixes
 * so filesystem lookup works on real paths.
 * @param {string} id
 * @returns {string}
 */
function cleanModuleId(id) {
  let clean = id;
  const q = clean.indexOf("?");
  if (q !== -1) clean = clean.slice(0, q);
  const h = clean.indexOf("#");
  if (h !== -1) clean = clean.slice(0, h);
  return clean;
}

/**
 * Sanitize a package name + version into a safe, readable chunk filename token.
 * e.g. "@cloudflare/workers-types", "4.20260101.0" -> "cloudflare--workers-types-v4.20260101.0"
 * @param {string} name
 * @param {string | null} version
 * @returns {string}
 */
function toChunkToken(name, version) {
  const safeName = name
    .replace(/^@/, "")
    .replace(/\//g, "--")
    .replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!version) return safeName;
  const safeVer = version.replace(/[^a-zA-Z0-9._-]/g, "-");
  return `${safeName}-v${safeVer}`;
}

/**
 * Create a cached, package-manager-agnostic (npm, pnpm, yarn, bun) package namer.
 *
 * Walks up from a module's directory to the nearest `package.json` with a `name`
 * field (stopping at the `node_modules` boundary), caches results per directory,
 * and falls back to parsing the last `node_modules/<pkg>` segment if needed.
 *
 * Including the version ensures multiple installed majors of the same package
 * (e.g. zod@3 and zod@4) stay in separate chunks instead of colliding.
 *
 * @param {{ includeVersion?: boolean }} [opts]
 * @returns {(id: string) => string | undefined}
 */
export function createPackageNamer(opts = {}) {
  const includeVersion = opts.includeVersion ?? true;
  /** @type {Map<string, { name: string, version: string | null } | null>} */
  const dirCache = new Map();

  /**
   * @param {string} dir
   * @returns {{ name: string, version: string | null } | null}
   */
  function findNearestPackage(dir) {
    if (dirCache.has(dir)) return dirCache.get(dir) ?? null;

    const visited = [];
    let current = dir;
    /** @type {{ name: string, version: string | null } | null} */
    let found = null;

    let fallbackStub = null;

    while (true) {
      if (dirCache.has(current)) {
        found = dirCache.get(current) ?? fallbackStub;
        break;
      }
      visited.push(current);

      const base = path.basename(current);
      if (base === "node_modules") {
        found = fallbackStub;
        break;
      }

      const pkgPath = path.join(current, "package.json");
      try {
        const raw = readFileSync(pkgPath, "utf8");
        const parsed = JSON.parse(raw);
        if (typeof parsed.name === "string" && parsed.name.length > 0) {
          const hasVersion =
            typeof parsed.version === "string" && parsed.version.length > 0;
          if (hasVersion) {
            found = { name: parsed.name, version: parsed.version };
            break;
          }
          // Subpath stub package.json (e.g. solid-js/web/package.json) without
          // a version — remember it as fallback and keep walking up to the root package.
          if (!fallbackStub) {
            fallbackStub = { name: parsed.name, version: null };
          }
        }
      } catch {
        // No readable package.json at this level; walk up.
      }

      const parent = path.dirname(current);
      if (parent === current) {
        found = fallbackStub;
        break;
      }
      current = parent;
    }

    for (const d of visited) {
      dirCache.set(d, found);
    }
    return found;
  }

  /**
   * Fallback parser using the LAST `node_modules` segment (safe for pnpm `.pnpm/`).
   * @param {string} cleanId
   * @returns {{ name: string, version: string | null } | null}
   */
  function fallbackFromPath(cleanId) {
    const parts = cleanId.replace(/\\/g, "/").split("/");
    const i = parts.lastIndexOf("node_modules");
    if (i === -1) return null;

    let seg = parts[i + 1];
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) return null;
    if (seg.startsWith("@")) {
      const rest = parts[i + 2];
      if (!rest) return null;
      seg = `${seg}/${rest}`;
    }
    if (seg === "@" || seg.endsWith("/")) return null;

    let version = null;
    if (parts[i - 2] === ".pnpm" && parts[i - 1]) {
      const stripped = parts[i - 1].replace(/^@[^+@]+\+/, "");
      const at = stripped.indexOf("@");
      if (at > 0) version = stripped.slice(at + 1).split("_")[0] || null;
    }
    return { name: seg, version };
  }

  return function packageChunkName(id) {
    if (typeof id !== "string" || id.length === 0) return undefined;
    if (id.startsWith("\0")) return undefined;

    const clean = cleanModuleId(id);
    if (!/[\\/]node_modules[\\/]/.test(clean)) return undefined;

    const pkg =
      findNearestPackage(path.dirname(clean)) ?? fallbackFromPath(clean);
    if (!pkg) return undefined;

    return `pkg-${toChunkToken(pkg.name, includeVersion ? pkg.version : null)}`;
  };
}
