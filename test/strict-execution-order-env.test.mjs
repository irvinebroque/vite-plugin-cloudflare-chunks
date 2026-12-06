import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { cloudflareChunks } from "../src/index.mjs";

const ENV_KEY = "CF_CHUNKS_STRICT_EXECUTION_ORDER";
const ORIGINAL = process.env[ENV_KEY];

afterEach(() => {
  if (ORIGINAL === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = ORIGINAL;
  }
});

function resolveStrict(userOptions) {
  const plugin = cloudflareChunks(userOptions);
  const envConfig = plugin.configEnvironment(
    "ssr",
    { resolve: { conditions: ["workerd"] } },
    { command: "build" }
  );
  return envConfig.build.rolldownOptions.output.strictExecutionOrder;
}

describe("CF_CHUNKS_STRICT_EXECUTION_ORDER env var", () => {
  it("defaults to true when neither env nor option is set", () => {
    delete process.env[ENV_KEY];
    assert.equal(resolveStrict({ strategy: "adaptive" }), true);
  });

  it("respects userOptions.strictExecutionOrder when env var is unset", () => {
    delete process.env[ENV_KEY];
    assert.equal(
      resolveStrict({ strategy: "adaptive", strictExecutionOrder: false }),
      false
    );
  });

  it("allows CF_CHUNKS_STRICT_EXECUTION_ORDER=0 or false to disable strictExecutionOrder", () => {
    process.env[ENV_KEY] = "0";
    assert.equal(resolveStrict({ strategy: "adaptive" }), false);

    process.env[ENV_KEY] = "false";
    assert.equal(
      resolveStrict({ strategy: "adaptive", strictExecutionOrder: true }),
      false
    );
  });

  it("allows CF_CHUNKS_STRICT_EXECUTION_ORDER=1 or true to override option false", () => {
    process.env[ENV_KEY] = "1";
    assert.equal(
      resolveStrict({ strategy: "adaptive", strictExecutionOrder: false }),
      true
    );

    process.env[ENV_KEY] = "true";
    assert.equal(
      resolveStrict({ strategy: "adaptive", strictExecutionOrder: false }),
      true
    );
  });

  it("falls back to option/default on unrecognized env values and leaves monolith unset", () => {
    process.env[ENV_KEY] = "maybe";
    assert.equal(
      resolveStrict({ strategy: "adaptive", strictExecutionOrder: false }),
      false
    );

    process.env[ENV_KEY] = "1";
    assert.equal(resolveStrict({ strategy: "monolith" }), undefined);
  });
});
