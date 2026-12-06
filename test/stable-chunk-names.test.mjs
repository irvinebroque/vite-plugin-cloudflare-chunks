import assert from "node:assert/strict";
import test from "node:test";
import { cloudflareChunks } from "../src/index.mjs";
import { stableChunkFileNames } from "../src/stable-chunk-names.mjs";

function chunk(root, folder) {
  const facade = `${root}/src/${folder}/index.js`;
  return { name: "index", facadeModuleId: facade, moduleIds: [facade, `${root}/src/shared.js`] };
}

test("uses a checkout-relative, order-independent identity and separates same-name chunks", () => {
  const name = stableChunkFileNames("/app", "pkg");
  const first = chunk("/app", "a");
  const moved = chunk("/other/app", "a");
  assert.equal(name(first), stableChunkFileNames("/other/app", "pkg")(moved));
  assert.equal(name(first), name({ ...first, moduleIds: first.moduleIds.toReversed() }));
  assert.notEqual(name(first), name(chunk("/app", "b")));
  assert.notEqual(name(first), name({ ...first, moduleIds: [...first.moduleIds, "/app/src/new.js"] }));
  assert.match(name({ ...first, name: "\\0virtual:route" }), /^pkg\/_0virtual_route-[0-9a-f]{16}\.js$/);
});

test("uses stable Worker chunk paths only when opted in and leaves entry paths alone", () => {
  const worker = { resolve: { conditions: ["workerd"] } };
  const environment = { command: "build" };
  const configOutput = (plugin) =>
    plugin.configEnvironment("worker", worker, environment).build.rolldownOptions.output;

  const original = configOutput(cloudflareChunks());
  assert.equal(original.chunkFileNames, "pkg/[name]-[hash].js");

  const plugin = cloudflareChunks({ stableChunkNames: true, chunkDir: "" });
  const edited = configOutput(plugin);
  plugin.configResolved({ root: "/app" });
  assert.match(edited.chunkFileNames(chunk("/app", "a")), /^index-[0-9a-f]{16}\.js$/);
  assert.equal(edited.entryFileNames, undefined);
  assert.equal(plugin.configEnvironment("client", worker, environment), undefined);
});
