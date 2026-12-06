import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { cloudflareChunks } from "../src/index.mjs";

const cli = fileURLToPath(new URL("../bin/cf-chunks-report.mjs", import.meta.url));

async function loadVite() {
  try {
    return await import("vite");
  } catch {
    // Allow external harnesses to expose Vite via NODE_PATH when running
    // integration tests against this zero-dependency package.
    for (const dir of (process.env.NODE_PATH || "").split(":").filter(Boolean)) {
      try {
        const req = createRequire(join(dir, "_probe.cjs"));
        return await import(pathToFileURL(req.resolve("vite")).href);
      } catch {
        // try next NODE_PATH entry
      }
    }
    return null;
  }
}

function makePayload(label, count = 400) {
  const items = Array.from(
    { length: count },
    (_, i) => `"${label}-${i}-${((i + 17) * 2654435761 >>> 0).toString(36)}"`
  ).join(",");
  return `const TABLE = [${items}];`;
}

function writeSharedRouterFixture(root) {
  mkdirSync(join(root, "src/routes"), { recursive: true });
  mkdirSync(join(root, "node_modules/eager-lib"), { recursive: true });
  mkdirSync(join(root, "node_modules/lazy-lib"), { recursive: true });

  writeFileSync(
    join(root, "node_modules/eager-lib/package.json"),
    JSON.stringify({ name: "eager-lib", version: "1.0.0", type: "module", main: "index.js" })
  );
  writeFileSync(
    join(root, "node_modules/eager-lib/index.js"),
    `${makePayload("eager", 500)}\nexport function eagerTag(i = 0) { return TABLE[i % TABLE.length]; }\n`
  );

  writeFileSync(
    join(root, "node_modules/lazy-lib/package.json"),
    JSON.stringify({ name: "lazy-lib", version: "1.0.0", type: "module", main: "index.js" })
  );
  writeFileSync(
    join(root, "node_modules/lazy-lib/index.js"),
    `${makePayload("lazy", 600)}\nexport function lazyTag(id, i = 0) { return id + ":" + TABLE[i % TABLE.length]; }\n`
  );

  const routeNames = Array.from({ length: 6 }, (_, i) => `route-${i}`);
  for (const route of routeNames) {
    writeFileSync(
      join(root, `src/routes/${route}.js`),
      `import { lazyTag } from "lazy-lib";\nexport function handle() { return lazyTag("${route}:v1"); }\n`
    );
  }

  const cases = routeNames
    .map((route) => `  if (path === "/${route}") return (await import("./routes/${route}.js")).handle();`)
    .join("\n");
  writeFileSync(
    join(root, "src/entry.js"),
    `import { eagerTag } from "eager-lib";
export default {
  async fetch(path) {
${cases}
    return "home:" + eagerTag() + ":v1";
  },
};
`
  );
}

function collectJsFiles(dir, prefix = "") {
  const out = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of collectJsFiles(full, rel)) out.set(k, v);
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      out.set(rel, readFileSync(full, "utf8"));
    }
  }
  return out;
}

test("Vite 8 / Rolldown integration: baseline matches no-plugin output and exposes staticGraph growth", async (t) => {
  const vite = await loadVite();
  if (!vite) {
    t.skip("vite not installed in this checkout");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "cf-chunks-vite-pr5-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeSharedRouterFixture(root);

  const reportDir = join(root, "reports");
  const buildWorker = async (outName, plugins) => {
    const outDir = join(root, outName);
    const builder = await vite.createBuilder({
      root,
      logLevel: "silent",
      plugins,
      environments: {
        worker: {
          resolve: { conditions: ["workerd", "module", "browser"], noExternal: true },
          build: {
            outDir,
            emptyOutDir: true,
            minify: false,
            rolldownOptions: {
              input: join(root, "src/entry.js"),
              output: { entryFileNames: "[name].js" },
            },
          },
        },
      },
    });
    await builder.build(builder.environments.worker);
    return collectJsFiles(outDir);
  };

  // 1. Passive baseline must emit identical JS filenames and bytes as no-plugin Vite.
  const withoutPlugin = await buildWorker("dist-no-plugin", []);
  const withBaseline = await buildWorker("dist-baseline", [
    cloudflareChunks({ strategy: "baseline", benchmarkCase: "reference", reportDir }),
  ]);
  assert.deepEqual([...withBaseline.entries()].sort(), [...withoutPlugin.entries()].sort());

  // 2. Compare vendor-split against baseline on reference, no-op, and route-edit.
  await buildWorker("dist-vendor", [
    cloudflareChunks({
      strategy: "vendor-split",
      benchmarkCase: "reference",
      vendorMinSize: 1_000,
      override: true,
      reportDir,
    }),
  ]);
  await buildWorker("dist-baseline-noop", [
    cloudflareChunks({ strategy: "baseline", benchmarkCase: "no-op", reportDir }),
  ]);
  await buildWorker("dist-vendor-noop", [
    cloudflareChunks({
      strategy: "vendor-split",
      benchmarkCase: "no-op",
      vendorMinSize: 1_000,
      override: true,
      reportDir,
    }),
  ]);

  // Edit a lazy route.
  const route0 = join(root, "src/routes/route-0.js");
  const originalRoute0 = readFileSync(route0, "utf8");
  writeFileSync(route0, originalRoute0.replace("v1", "v2"));
  await buildWorker("dist-baseline-route-edit", [
    cloudflareChunks({ strategy: "baseline", benchmarkCase: "route-edit", reportDir }),
  ]);
  await buildWorker("dist-vendor-route-edit", [
    cloudflareChunks({
      strategy: "vendor-split",
      benchmarkCase: "route-edit",
      vendorMinSize: 1_000,
      override: true,
      reportDir,
    }),
  ]);
  writeFileSync(route0, originalRoute0);

  const baselineRef = JSON.parse(readFileSync(join(reportDir, "worker--baseline--reference.json"), "utf8"));
  const vendorRef = JSON.parse(readFileSync(join(reportDir, "worker--vendor-split--reference.json"), "utf8"));
  assert.ok(vendorRef.summary.vendorRawBytes > 10_000, "expected real vendor chunk to be emitted");
  // Global vendor-split pulls lazy-lib into the eager static import graph.
  assert.ok(
    vendorRef.summary.staticGraph.gzipBytes > baselineRef.summary.staticGraph.gzipBytes * 1.5,
    `expected vendor-split staticGraph gzip (${vendorRef.summary.staticGraph.gzipBytes}) >> baseline (${baselineRef.summary.staticGraph.gzipBytes})`
  );

  const markdown = execFileSync(process.execPath, [cli, reportDir], { encoding: "utf8" });
  assert.match(markdown, /`baseline`.*\(baseline\)/);
  assert.match(markdown, /`vendor-split`.*\(\+/);
  assert.match(markdown, /\| `baseline` \| 100% /);
  assert.doesNotMatch(markdown, /Bytes Unchanged vs Previous/);
});

test("Vite 8 / Rolldown integration: vendorEntriesAware keeps virtual route loaders out of vendor and sanitizes framework route names", async (t) => {
  const vite = await loadVite();
  if (!vite) {
    t.skip("vite not installed in this checkout");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "cf-chunks-vite-pr6-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src/routes"), { recursive: true });
  mkdirSync(join(root, "node_modules/fake-framework"), { recursive: true });
  mkdirSync(join(root, "node_modules/eager-lib"), { recursive: true });
  mkdirSync(join(root, "node_modules/lazy-lib"), { recursive: true });

  // Framework package in node_modules imports a virtual route manifest.
  // With includeDependenciesRecursively: true (default), Rolldown pulls the
  // virtual route manifest into the vendor chunk and cascades route edits.
  writeFileSync(
    join(root, "node_modules/fake-framework/package.json"),
    JSON.stringify({ name: "fake-framework", version: "1.0.0", type: "module", main: "index.js" })
  );
  writeFileSync(
    join(root, "node_modules/fake-framework/index.js"),
    `${makePayload("fw", 350)}
import { loadRoute } from "virtual:route-manifest";
export async function dispatch(path) {
  return TABLE[0] + ":" + (await loadRoute(path));
}
`
  );

  writeFileSync(
    join(root, "node_modules/eager-lib/package.json"),
    JSON.stringify({ name: "eager-lib", version: "1.0.0", type: "module", main: "index.js" })
  );
  writeFileSync(
    join(root, "node_modules/eager-lib/index.js"),
    `${makePayload("eager", 450)}\nexport function eagerTag() { return TABLE[0]; }\n`
  );

  writeFileSync(
    join(root, "node_modules/lazy-lib/package.json"),
    JSON.stringify({ name: "lazy-lib", version: "1.0.0", type: "module", main: "index.js" })
  );
  writeFileSync(
    join(root, "node_modules/lazy-lib/index.js"),
    `${makePayload("lazy", 600)}\nexport function lazyTag(id) { return id + ":" + TABLE[0]; }\n`
  );

  // Include framework-style route filenames (+page, [slug], $id) to exercise sanitizeFileName.
  const routeFiles = ["+page.js", "[slug].js", "$id.js", "about.js", "contact.js", "pricing.js"];
  for (const file of routeFiles) {
    writeFileSync(
      join(root, "src/routes", file),
      `import { lazyTag } from "lazy-lib";\nexport function handle() { return lazyTag(${JSON.stringify(file + ":v1")}); }\n`
    );
  }

  writeFileSync(
    join(root, "src/entry.js"),
    `import { dispatch } from "fake-framework";
import { eagerTag } from "eager-lib";
export default {
  async fetch(path) {
    if (path === "/") return "home:" + eagerTag();
    return dispatch(path);
  },
};
`
  );

  const virtualManifestPlugin = {
    name: "virtual-route-manifest",
    resolveId(id) {
      if (id === "virtual:route-manifest") return "\0virtual:route-manifest";
    },
    load(id) {
      if (id !== "\0virtual:route-manifest") return null;
      const branches = routeFiles
        .map(
          (file) =>
            `  if (path === ${JSON.stringify("/" + file)}) return (await import(${JSON.stringify("./src/routes/" + file)})).handle();`
        )
        .join("\n");
      return `export async function loadRoute(path) {\n${branches}\n  return "404";\n}\n`;
    },
  };

  const reportDir = join(root, "reports");
  const buildWorker = async (outName, pluginOpts) => {
    const outDir = join(root, outName);
    const builder = await vite.createBuilder({
      root,
      logLevel: "silent",
      plugins: [virtualManifestPlugin, cloudflareChunks({ reportDir, override: true, ...pluginOpts })],
      environments: {
        worker: {
          resolve: { conditions: ["workerd", "module", "browser"], noExternal: true },
          build: {
            outDir,
            emptyOutDir: true,
            minify: false,
            rolldownOptions: {
              input: join(root, "src/entry.js"),
              output: { entryFileNames: "[name].js" },
            },
          },
        },
      },
    });
    await builder.build(builder.environments.worker);
    return { outDir, files: collectJsFiles(outDir) };
  };

  await buildWorker("dist-baseline", { strategy: "baseline", benchmarkCase: "reference" });
  await buildWorker("dist-global", {
    strategy: "vendor-split",
    benchmarkCase: "reference",
    vendorMinSize: 1_000,
  });
  const awareRef = await buildWorker("dist-aware", {
    strategy: "vendor-split",
    benchmarkCase: "reference",
    vendorMinSize: 1_000,
    vendorEntriesAware: true,
  });

  // Verify zero unsanitized characters (+, [, ], $, \, control) leak into emitted filenames.
  for (const fileName of awareRef.files.keys()) {
    assert.doesNotMatch(
      fileName,
      /[\\+[\]$#?%<>:"|*\u0000-\u001f]/,
      `unexpected unsanitized character in emitted filename: ${fileName}`
    );
  }

  // Runtime execution check: import the emitted Worker entry and call every route.
  const builtEntry = await import(pathToFileURL(join(awareRef.outDir, "entry.js")).href);
  assert.match(await builtEntry.default.fetch("/"), /^home:eager-/);
  assert.match(await builtEntry.default.fetch("/+page.js"), /\+page\.js:v1:lazy-/);
  assert.match(await builtEntry.default.fetch("/[slug].js"), /\[slug\]\.js:v1:lazy-/);
  assert.match(await builtEntry.default.fetch("/$id.js"), /\$id\.js:v1:lazy-/);

  // Edit one lazy route and compare byte retention.
  const slugRoute = join(root, "src/routes/[slug].js");
  writeFileSync(slugRoute, readFileSync(slugRoute, "utf8").replace("v1", "v2"));
  await buildWorker("dist-global-edit", {
    strategy: "vendor-split",
    benchmarkCase: "route-edit",
    vendorMinSize: 1_000,
  });
  await buildWorker("dist-aware-edit", {
    strategy: "vendor-split",
    benchmarkCase: "route-edit",
    vendorMinSize: 1_000,
    vendorEntriesAware: true,
  });

  const baselineReport = JSON.parse(readFileSync(join(reportDir, "worker--baseline--reference.json"), "utf8"));
  const globalReport = JSON.parse(readFileSync(join(reportDir, "worker--vendor-split--reference.json"), "utf8"));
  const awareReport = JSON.parse(
    readFileSync(join(reportDir, "worker--vendor-split-entries-aware--reference.json"), "utf8")
  );
  const globalEdit = JSON.parse(readFileSync(join(reportDir, "worker--vendor-split--route-edit.json"), "utf8"));
  const awareEdit = JSON.parse(
    readFileSync(join(reportDir, "worker--vendor-split-entries-aware--route-edit.json"), "utf8")
  );

  // Entry-aware + includeDependenciesRecursively: false keeps staticGraph much smaller
  // than global vendor-split (within ~1 KiB of baseline) and dramatically improves route-edit retention.
  assert.ok(
    awareReport.summary.staticGraph.gzipBytes < globalReport.summary.staticGraph.gzipBytes,
    `expected aware staticGraph (${awareReport.summary.staticGraph.gzipBytes}) < global (${globalReport.summary.staticGraph.gzipBytes})`
  );
  assert.ok(
    Math.abs(awareReport.summary.staticGraph.gzipBytes - baselineReport.summary.staticGraph.gzipBytes) < 1500,
    `expected aware staticGraph (${awareReport.summary.staticGraph.gzipBytes}) close to baseline (${baselineReport.summary.staticGraph.gzipBytes})`
  );
  assert.ok(
    awareEdit.diffVsReference.unchangedPct > globalEdit.diffVsReference.unchangedPct + 30,
    `expected aware route-edit retention (${awareEdit.diffVsReference.unchangedPct}%) >> global (${globalEdit.diffVsReference.unchangedPct}%)`
  );

  // Verify cf-chunks-report sorts vendor-split-entries-aware directly after vendor-split in both tables.
  const markdown = execFileSync(process.execPath, [cli, reportDir], { encoding: "utf8" });
  const casesSection = markdown.slice(markdown.indexOf("| Strategy | No-op"));
  assert.ok(
    casesSection.indexOf("| `vendor-split` |") <
      casesSection.indexOf("| `vendor-split-entries-aware` |")
  );
});
