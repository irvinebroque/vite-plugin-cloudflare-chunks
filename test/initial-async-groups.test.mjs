import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cloudflareChunks } from "../src/index.mjs";

function resolveGroups(strategy, rolldownVersion = "1.3.4") {
  const plugin = cloudflareChunks({ strategy });
  const envConfig = plugin.configEnvironment(
    "ssr",
    { resolve: { conditions: ["workerd"] } },
    { command: "build" }
  );
  const output = envConfig.build.rolldownOptions.output;
  const ctx = {
    environment: { name: "ssr" },
    meta: { rolldownVersion },
  };
  const updated = plugin.outputOptions.call(ctx, output);
  const finalOutput = updated ?? output;
  return finalOutput.codeSplitting?.groups;
}

describe("$initial vs async vendor group separation", () => {
  it("splits adaptive into $initial and async heavy-hitter + catch-all groups", () => {
    const groups = resolveGroups("adaptive");
    assert.equal(groups.length, 4);

    assert.equal(groups[0].debugName, "cf-heavy-hitters-initial");
    assert.deepEqual(groups[0].tags, ["$initial"]);
    assert.equal(groups[0].priority, 30);

    assert.equal(groups[1].debugName, "cf-heavy-hitters-async");
    assert.equal(groups[1].tags, undefined);
    assert.equal(groups[1].priority, 20);

    assert.equal(groups[2].name, "vendor-rest");
    assert.deepEqual(groups[2].tags, ["$initial"]);
    assert.equal(groups[2].priority, 15);

    assert.equal(groups[3].name, "vendor-async");
    assert.equal(groups[3].tags, undefined);
    assert.equal(groups[3].priority, 10);
  });

  it("splits vendor-split into vendor ($initial) and vendor-async", () => {
    const groups = resolveGroups("vendor-split");
    assert.equal(groups.length, 2);
    assert.equal(groups[0].name, "vendor");
    assert.deepEqual(groups[0].tags, ["$initial"]);
    assert.ok(groups[0].priority > groups[1].priority);
    assert.equal(groups[1].name, "vendor-async");
    assert.equal(groups[1].tags, undefined);
  });

  it("splits per-package into $initial and async groups", () => {
    const groups = resolveGroups("per-package");
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0].tags, ["$initial"]);
    assert.equal(groups[1].tags, undefined);
    assert.ok(groups[0].priority > groups[1].priority);
  });

  it("retains tags on Rolldown 1.1.x while stripping debugName", () => {
    const groups = resolveGroups("adaptive", "1.1.5");
    assert.equal(groups.length, 4);
    assert.deepEqual(groups[0].tags, ["$initial"]);
    assert.equal("debugName" in groups[0], false);
  });

  it("falls back cleanly on pre-1.0.0-rc.16 Rolldown builds without tags support", () => {
    const groups = resolveGroups("adaptive", "1.0.0-rc.10");
    assert.equal(groups.length, 2);
    assert.equal("tags" in groups[0], false);
    assert.equal(groups[1].name, "vendor-rest");
    assert.equal("tags" in groups[1], false);
  });
});
