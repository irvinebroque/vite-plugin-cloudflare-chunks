import assert from "node:assert/strict";
import test from "node:test";
import { cloudflareChunks } from "../src/index.mjs";

const worker = { resolve: { conditions: ["workerd"] } };
const context = { environment: { name: "worker" }, meta: { rolldownVersion: "1.3.4" } };

function configure(options) {
  const plugin = cloudflareChunks(options);
  const output = plugin.configEnvironment("worker", worker, { command: "build" })
    .build.rolldownOptions.output;
  return { plugin, output };
}

test("opts catch-all vendor groups into grouping by entry", () => {
  for (const strategy of ["vendor-split", "adaptive", "adaptive-100k"]) {
    const { output } = configure({ strategy, vendorEntriesAware: true });
    assert.equal(output.strictExecutionOrder, true);
    assert.equal(output.codeSplitting.groups.at(-1).entriesAware, true);
    assert.ok(output.codeSplitting.groups.slice(0, -1).every((group) => !group.entriesAware));
  }
  assert.equal(configure({ strategy: "vendor-split" }).output.codeSplitting.groups[0].entriesAware, undefined);
  const packages = configure({ strategy: "per-package", vendorEntriesAware: true });
  assert.equal(packages.output.codeSplitting.groups[0].entriesAware, undefined);
  assert.equal(packages.plugin.outputOptions.call(context, packages.output), null);
});

test("composes the existing sanitizer and removes virtual-ID path separators", () => {
  const { plugin, output } = configure({ strategy: "vendor-split", vendorEntriesAware: true });
  const modified = plugin.outputOptions.call(context, {
    ...output,
    sanitizeFileName: (name) => `custom-${name}`,
  });
  assert.equal(modified.sanitizeFileName("vendor~\\0virtual#route"), "custom-vendor~_0virtual_route");
  assert.equal(modified.sanitizeFileName("vendor~\0virtual"), "custom-vendor~_virtual");
  assert.equal(plugin.outputOptions.call({ environment: { name: "client" } }, output), null);
});
