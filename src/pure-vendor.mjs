const NODE_MODULES_RE = /[/\\]node_modules[/\\]/;

/**
 * Runtime/bundler builtin modules that are leaf externals or synthetic helpers
 * and never reference user application code or framework virtual manifests.
 *
 * @param {string} id
 * @returns {boolean}
 */
export function isRuntimeOrBundlerBuiltin(id) {
  return (
    id.startsWith("node:") ||
    id.startsWith("cloudflare:") ||
    id.startsWith("builtin:") ||
    id.startsWith("\0builtin:") ||
    id.startsWith("\0rolldown/") ||
    id.startsWith("\0commonjs")
  );
}

/**
 * Create a memoized checker that returns `true` only when a `node_modules`
 * module's transitive dependency cone stays inside `node_modules`, external
 * modules, and runtime/bundler builtins.
 *
 * Framework packages (e.g. Astro, React Router, TanStack Start, SvelteKit)
 * often contain glue modules inside `node_modules` that import generated
 * virtual manifests (`\0virtual:*`) or user route modules. Because Rolldown's
 * `codeSplitting.groups` defaults to `includeDependenciesRecursively: true`,
 * capturing those glue modules pulls volatile app/manifest code into cached
 * vendor chunks and triggers build-wide hash cascades on route edits.
 *
 * Skipping impure glue modules lets Rolldown keep them alongside the manifest
 * or app chunk they depend on while keeping pure third-party packages in
 * stable, versioned vendor chunks.
 *
 * @returns {{
 *   isPureVendor: (id: string, ctx?: { getModuleInfo?: (id: string) => any }) => boolean,
 *   clear: () => void,
 * }}
 */
export function createPureVendorChecker() {
  /** @type {Map<string, boolean>} */
  const cache = new Map();

  /**
   * @param {string} startId
   * @param {{ getModuleInfo?: (id: string) => any } | undefined} ctx
   * @returns {boolean}
   */
  function isPureVendor(startId, ctx) {
    if (typeof startId !== "string" || !NODE_MODULES_RE.test(startId)) {
      return false;
    }

    if (cache.has(startId)) {
      return cache.get(startId) === true;
    }

    if (!ctx || typeof ctx.getModuleInfo !== "function") {
      return true;
    }

    /** @type {Set<string>} */
    const visited = new Set();
    /** @type {Map<string, string | null>} */
    const parent = new Map([[startId, null]]);
    /** @type {string[]} */
    const stack = [startId];

    /** @param {string} leafId */
    function markChainImpure(leafId) {
      /** @type {string | null | undefined} */
      let cur = leafId;
      while (cur != null) {
        cache.set(cur, false);
        cur = parent.get(cur);
      }
    }

    while (stack.length > 0) {
      const id = /** @type {string} */ (stack.pop());
      if (visited.has(id)) continue;
      visited.add(id);

      const cached = cache.get(id);
      if (cached === true) continue;
      if (cached === false) {
        markChainImpure(id);
        return false;
      }

      if (isRuntimeOrBundlerBuiltin(id)) continue;

      const info = ctx.getModuleInfo(id);
      // External modules (absent from the module graph or `code === null`) are
      // leaf runtime boundaries.
      if (!info || info.code === null) continue;

      if (info.isEntry || !NODE_MODULES_RE.test(id)) {
        markChainImpure(id);
        return false;
      }

      const staticDeps = info.importedIds ?? [];
      const dynamicDeps = info.dynamicallyImportedIds ?? [];

      for (const dep of staticDeps) {
        if (isRuntimeOrBundlerBuiltin(dep)) continue;
        if (!visited.has(dep)) {
          if (!parent.has(dep)) parent.set(dep, id);
          stack.push(dep);
        }
      }

      for (const dep of dynamicDeps) {
        if (isRuntimeOrBundlerBuiltin(dep)) continue;
        if (!visited.has(dep)) {
          if (!parent.has(dep)) parent.set(dep, id);
          stack.push(dep);
        }
      }
    }

    // The entire reachable subgraph stayed inside pure vendor/builtin modules.
    for (const id of visited) {
      if (NODE_MODULES_RE.test(id)) {
        cache.set(id, true);
      }
    }
    return true;
  }

  return {
    isPureVendor,
    clear() {
      cache.clear();
    },
  };
}
