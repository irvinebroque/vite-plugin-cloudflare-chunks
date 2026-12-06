import assert from "node:assert/strict";
import test from "node:test";
import { cloudflareChunks } from "../src/index.mjs";
import { stableChunkFileNames } from "../src/stable-chunk-names.mjs";

function facadeChunk(root, folder, extraModules = []) {
  const facade = `${root}/src/${folder}/index.js`;
  return {
    name: "index",
    facadeModuleId: facade,
    moduleIds: [facade, `${root}/src/shared.js`, ...extraModules],
  };
}

function sharedChunk(name, moduleIds) {
  return { name, facadeModuleId: null, moduleIds };
}

test("facade chunks stay stable across checkouts and import additions while separating same-basename facades", () => {
  const nameA = stableChunkFileNames("/app", "pkg");
  const nameB = stableChunkFileNames("/other/app", "pkg");

  const first = facadeChunk("/app", "a");
  const moved = facadeChunk("/other/app", "a");
  assert.equal(nameA(first), nameB(moved));

  // Adding or removing internal imports inside a facade chunk does NOT rename it.
  assert.equal(nameA(first), nameA(facadeChunk("/app", "a", ["/app/src/new-helper.js"])));
  assert.equal(nameA(first), nameA({ ...first, moduleIds: [first.facadeModuleId] }));

  // Distinct facades with the same basename still get distinct names.
  assert.notEqual(nameA(first), nameA(facadeChunk("/app", "b")));

  // Virtual/prefixed facades with embedded root paths normalize across checkouts.
  const virtualA = {
    name: "\\0virtual:route",
    facadeModuleId: "\0/app/src/pages/index.astro?astro&type=page",
    moduleIds: ["\0/app/src/pages/index.astro?astro&type=page"],
  };
  const virtualB = {
    name: "\\0virtual:route",
    facadeModuleId: "\0/other/app/src/pages/index.astro?astro&type=page",
    moduleIds: ["\0/other/app/src/pages/index.astro?astro&type=page"],
  };
  assert.equal(nameA(virtualA), nameB(virtualB));
  assert.match(nameA(virtualA), /^pkg\/_0virtual_route-[0-9a-f]{16}\.js$/);
});

test("shared chunks normalize monorepo siblings, pnpm virtual store paths, and Windows drive casing", () => {
  const laptop = stableChunkFileNames("/Users/dev/src/me/website", "pkg");
  const ci = stableChunkFileNames("/home/runner/work/me/me/website", "pkg");

  const laptopVendor = sharedChunk("vendor", [
    "/Users/dev/src/me/packages/shared/index.ts",
    "/Users/dev/src/me/node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js",
  ]);
  const ciVendor = sharedChunk("vendor", [
    "/home/runner/work/me/me/node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js",
    "/home/runner/work/me/me/packages/shared/index.ts",
  ]);
  // Checkout-independent AND order-independent in monorepos!
  assert.equal(laptop(laptopVendor), ci(ciVendor));

  // pnpm patch upgrade changes `.pnpm/zod@4.6.8/...` without changing the chunk path.
  const upgradedVendor = sharedChunk("vendor", [
    "/Users/dev/src/me/packages/shared/index.ts",
    "/Users/dev/src/me/node_modules/.pnpm/zod@4.6.8/node_modules/zod/index.js",
  ]);
  assert.equal(laptop(laptopVendor), laptop(upgradedVendor));

  // Disjoint shared chunks with the same name (e.g. maxSize splits) stay distinct.
  assert.notEqual(
    laptop(laptopVendor),
    laptop(sharedChunk("vendor", ["/Users/dev/src/me/node_modules/other/index.js"]))
  );

  // Windows drive-letter casing differences normalize identically.
  const winUpper = stableChunkFileNames("C:\\repo\\app", "pkg");
  const winLower = stableChunkFileNames("c:/repo/app", "pkg");
  assert.equal(
    winUpper(facadeChunk("C:\\repo\\app", "a")),
    winLower(facadeChunk("c:/repo/app", "a"))
  );
});

test("uses stable Worker chunk paths only when opted in, warns on invalid combinations, and leaves entries/client alone", () => {
  const worker = { resolve: { conditions: ["workerd"] } };
  const environment = { command: "build" };
  const configOutput = (plugin) =>
    plugin.configEnvironment("worker", worker, environment)?.build?.rolldownOptions?.output;

  const original = configOutput(cloudflareChunks());
  assert.equal(original.chunkFileNames, "pkg/[name]-[hash].js");

  const plugin = cloudflareChunks({ stableChunkNames: true, chunkDir: "" });
  const edited = configOutput(plugin);
  plugin.configResolved({ root: "/app" });
  assert.match(edited.chunkFileNames(facadeChunk("/app", "a")), /^index-[0-9a-f]{16}\.js$/);
  assert.equal(edited.entryFileNames, undefined);
  assert.equal(plugin.configEnvironment("client", worker, environment), undefined);

  // Baseline, single-entry monolith, and combined entries-aware + stable-names warn explicitly.
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    cloudflareChunks({ strategy: "baseline", stableChunkNames: true });
    configOutput(cloudflareChunks({ strategy: "monolith", stableChunkNames: true }));
    cloudflareChunks({
      strategy: "vendor-split",
      vendorEntriesAware: true,
      stableChunkNames: true,
    });
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(warnings.some((w) => w.includes('Ignoring stableChunkNames on strategy "baseline"')));
  assert.ok(warnings.some((w) => w.includes('Single-entry "monolith"')));
  assert.ok(warnings.some((w) => w.includes("Combining vendorEntriesAware and stableChunkNames")));
});
