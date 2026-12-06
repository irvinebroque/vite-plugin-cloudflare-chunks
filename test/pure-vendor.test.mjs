import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPureVendorChecker } from "../src/pure-vendor.mjs";
import { cloudflareChunks } from "../src/index.mjs";

/**
 * Build a minimal Rolldown ChunkingContext stub from a module adjacency map.
 * @param {Record<string, { importedIds?: string[], dynamicallyImportedIds?: string[], isEntry?: boolean, code?: string | null }>} graph
 */
function mockCtx(graph) {
  return {
    getModuleInfo(id) {
      if (!(id in graph)) return null;
      const entry = graph[id];
      return {
        id,
        code: entry.code === undefined ? "export {};" : entry.code,
        isEntry: entry.isEntry ?? false,
        importedIds: entry.importedIds ?? [],
        dynamicallyImportedIds: entry.dynamicallyImportedIds ?? [],
      };
    },
  };
}

describe("createPureVendorChecker", () => {
  it("accepts pure node_modules packages, externals, and runtime builtins", () => {
    const { isPureVendor } = createPureVendorChecker();
    const ctx = mockCtx({
      "/app/node_modules/zod/index.js": {
        importedIds: [
          "/app/node_modules/zod/core.js",
          "node:crypto",
          "cloudflare:workers",
          "builtin:esm-external-require-util",
          "\0rolldown/runtime.js",
          "sharp", // absent from graph -> external
        ],
      },
      "/app/node_modules/zod/core.js": {
        importedIds: ["/app/node_modules/zod/external-null.js"],
      },
      "/app/node_modules/zod/external-null.js": {
        code: null,
      },
    });

    assert.equal(isPureVendor("/app/node_modules/zod/index.js", ctx), true);
    assert.equal(isPureVendor("/app/node_modules/zod/core.js", ctx), true);
  });

  it("handles cyclic pure node_modules graphs without infinite recursion", () => {
    const { isPureVendor } = createPureVendorChecker();
    const ctx = mockCtx({
      "/app/node_modules/pkg-a/a.js": {
        importedIds: ["/app/node_modules/pkg-a/b.js"],
      },
      "/app/node_modules/pkg-a/b.js": {
        importedIds: ["/app/node_modules/pkg-a/a.js"],
      },
    });

    assert.equal(isPureVendor("/app/node_modules/pkg-a/a.js", ctx), true);
    assert.equal(isPureVendor("/app/node_modules/pkg-a/b.js", ctx), true);
  });

  it("rejects node_modules glue that statically imports virtual manifests or app code", () => {
    const { isPureVendor } = createPureVendorChecker();
    const ctx = mockCtx({
      // Pure framework runtime helper (imported by routes)
      "/app/node_modules/astro/dist/runtime/server/index.js": {
        importedIds: ["/app/node_modules/html-escaper/index.js"],
      },
      "/app/node_modules/html-escaper/index.js": {},
      // Framework server glue importing virtual manifest
      "/app/node_modules/@astrojs/cloudflare/dist/entrypoints/server.js": {
        importedIds: [
          "/app/node_modules/astro/dist/app/entrypoint.js",
          "\0virtual:astro:manifest",
        ],
      },
      "/app/node_modules/astro/dist/app/entrypoint.js": {
        importedIds: [
          "/app/node_modules/astro/dist/runtime/server/index.js",
          "\0virtual:astro:routes",
        ],
      },
      "\0virtual:astro:manifest": {
        dynamicallyImportedIds: ["/app/src/pages/robots.txt.ts"],
      },
      "\0virtual:astro:routes": {
        dynamicallyImportedIds: ["/app/src/pages/robots.txt.ts"],
      },
      "/app/src/pages/robots.txt.ts": {},
    });

    assert.equal(
      isPureVendor("/app/node_modules/astro/dist/runtime/server/index.js", ctx),
      true
    );
    assert.equal(
      isPureVendor("/app/node_modules/astro/dist/app/entrypoint.js", ctx),
      false
    );
    assert.equal(
      isPureVendor(
        "/app/node_modules/@astrojs/cloudflare/dist/entrypoints/server.js",
        ctx
      ),
      false
    );
  });

  it("rejects node_modules modules that dynamically import app/virtual modules", () => {
    const { isPureVendor } = createPureVendorChecker();
    const ctx = mockCtx({
      "/app/node_modules/framework/loader.js": {
        dynamicallyImportedIds: ["\0virtual:app-routes"],
      },
      "\0virtual:app-routes": {},
    });

    assert.equal(
      isPureVendor("/app/node_modules/framework/loader.js", ctx),
      false
    );
  });

  it("does not poison pure sibling branches in diamond graphs", () => {
    const { isPureVendor } = createPureVendorChecker();
    const ctx = mockCtx({
      "/app/node_modules/framework/root.js": {
        importedIds: [
          "/app/node_modules/framework/pure-leaf.js",
          "/app/node_modules/framework/glue.js",
        ],
      },
      "/app/node_modules/framework/pure-leaf.js": {},
      "/app/node_modules/framework/glue.js": {
        importedIds: ["\0virtual:routes"],
      },
      "\0virtual:routes": {},
    });

    assert.equal(
      isPureVendor("/app/node_modules/framework/root.js", ctx),
      false
    );
    assert.equal(
      isPureVendor("/app/node_modules/framework/pure-leaf.js", ctx),
      true
    );
  });

  it("rejects entry modules and non-node_modules ids", () => {
    const { isPureVendor } = createPureVendorChecker();
    const ctx = mockCtx({
      "/app/node_modules/framework/entry.js": { isEntry: true },
      "/app/src/worker.ts": {},
    });

    assert.equal(
      isPureVendor("/app/node_modules/framework/entry.js", ctx),
      false
    );
    assert.equal(isPureVendor("/app/src/worker.ts", ctx), false);
  });

  it("wires pure-vendor filtering into all splitting strategies", () => {
    const ctx = mockCtx({
      "/app/node_modules/zod/index.js": {},
      "/app/node_modules/astro/app.js": {
        importedIds: ["\0virtual:astro:manifest"],
      },
      "\0virtual:astro:manifest": {},
    });

    for (const strategy of [
      "vendor-split",
      "adaptive",
      "adaptive-100k",
      "per-package",
    ]) {
      const plugin = cloudflareChunks({ strategy });
      const envConfig = plugin.configEnvironment(
        "ssr",
        { resolve: { conditions: ["workerd"] } },
        { command: "build" }
      );
      const groups = envConfig.build.rolldownOptions.output.codeSplitting.groups;
      assert.ok(Array.isArray(groups) && groups.length > 0);
      for (const group of groups) {
        assert.equal(typeof group.name, "function");
        assert.equal(group.name("/app/node_modules/astro/app.js", ctx), null);
        assert.ok(
          typeof group.name("/app/node_modules/zod/index.js", ctx) === "string"
        );
      }
    }
  });
});
