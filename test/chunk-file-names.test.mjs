import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cloudflareChunks } from "../src/index.mjs";

function runOutputOptions(pluginOptions, incomingOutputOptions) {
  const plugin = cloudflareChunks(pluginOptions);
  plugin.configEnvironment(
    "ssr",
    { resolve: { conditions: ["workerd"] } },
    { command: "build" }
  );
  const ctx = {
    environment: { name: "ssr" },
    meta: { rolldownVersion: "1.3.4" },
  };
  const updated = plugin.outputOptions.call(ctx, incomingOutputOptions);
  return updated ?? incomingOutputOptions;
}

describe("output.chunkFileNames wrapping", () => {
  it("routes plugin-owned vendor chunks to chunkDir while delegating app chunks to an existing function", () => {
    // Mirrors Astro's chunkFileNames(chunkInfo) sanitization + chunks/ folder
    const astroChunkFileNames = (chunkInfo) => {
      const clean = chunkInfo.name.split("@_@")[0];
      return `chunks/${clean}_[hash].mjs`;
    };

    const output = runOutputOptions(
      { strategy: "adaptive" },
      { chunkFileNames: astroChunkFileNames }
    );

    assert.equal(typeof output.chunkFileNames, "function");
    assert.equal(
      output.chunkFileNames({ name: "pkg-zod-v4.6.7" }),
      "pkg/[name]-[hash].js"
    );
    assert.equal(
      output.chunkFileNames({ name: "vendor-rest" }),
      "pkg/[name]-[hash].js"
    );
    assert.equal(
      output.chunkFileNames({ name: "vendor" }),
      "pkg/[name]-[hash].js"
    );
    assert.equal(
      output.chunkFileNames({ name: "vendor-async" }),
      "pkg/[name]-[hash].js"
    );
    assert.equal(
      output.chunkFileNames({ name: "graphql@_@ts" }),
      "chunks/graphql_[hash].mjs"
    );
    assert.equal(
      output.chunkFileNames({ name: "router" }),
      "chunks/router_[hash].mjs"
    );
  });

  it("preserves an existing string chunkFileNames for non-vendor chunks", () => {
    const output = runOutputOptions(
      { strategy: "adaptive" },
      { chunkFileNames: "chunks/[name]-[hash].mjs" }
    );

    assert.equal(
      output.chunkFileNames({ name: "pkg-react-v19.3.1" }),
      "pkg/[name]-[hash].js"
    );
    assert.equal(
      output.chunkFileNames({ name: "app-shared" }),
      "chunks/[name]-[hash].mjs"
    );
  });

  it("falls back to chunkDir pattern when no prior chunkFileNames was configured", () => {
    const output = runOutputOptions({ strategy: "adaptive" }, {});

    assert.equal(
      output.chunkFileNames({ name: "pkg-react-v19.3.1" }),
      "pkg/[name]-[hash].js"
    );
    assert.equal(
      output.chunkFileNames({ name: "shared" }),
      "pkg/[name]-[hash].js"
    );
  });

  it("respects flat chunkDir: ''", () => {
    const output = runOutputOptions(
      { strategy: "adaptive", chunkDir: "" },
      { chunkFileNames: "chunks/[name].mjs" }
    );

    assert.equal(
      output.chunkFileNames({ name: "pkg-zod-v4.6.7" }),
      "[name]-[hash].js"
    );
    assert.equal(
      output.chunkFileNames({ name: "app" }),
      "chunks/[name].mjs"
    );
  });

  it("does not modify chunkFileNames in monolith mode", () => {
    const astroChunkFileNames = () => "chunks/[name]_[hash].mjs";
    const output = runOutputOptions(
      { strategy: "monolith" },
      { chunkFileNames: astroChunkFileNames }
    );

    assert.equal(output.chunkFileNames, astroChunkFileNames);
  });

  it("does not inject chunkFileNames in configEnvironment", () => {
    const plugin = cloudflareChunks({ strategy: "adaptive" });
    const envConfig = plugin.configEnvironment(
      "ssr",
      { resolve: { conditions: ["workerd"] } },
      { command: "build" }
    );
    assert.equal(
      "chunkFileNames" in envConfig.build.rolldownOptions.output,
      false
    );
  });
});
