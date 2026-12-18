import * as esbuild from "esbuild";

const prod = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

/** @type {import('esbuild').BuildOptions} */
const baseOptions = {
  bundle: true,
  platform: "node",
  sourcemap: prod ? false : "inline",
  minify: prod,
  logLevel: "info",
};

/** @type {import('esbuild').BuildOptions} */
const extensionOptions = {
  ...baseOptions,
  entryPoints: ["src/extension.ts"],
  format: "cjs",
  outfile: "dist/extension.js",
  external: ["vscode", "@lydell/node-pty"],
};

/** @type {import('esbuild').BuildOptions} */
const agentExtensionOptions = {
  ...baseOptions,
  entryPoints: ["src/agent-extension/omp-ide-bridge.ts"],
  format: "esm",
  target: "es2022",
  outfile: "dist/omp-ide-bridge.mjs",
};

if (watch) {
  const extensionContext = await esbuild.context(extensionOptions);
  const agentExtensionContext = await esbuild.context(agentExtensionOptions);
  await Promise.all([extensionContext.watch(), agentExtensionContext.watch()]);
  console.log("[esbuild] watching...");
} else {
  await Promise.all([
    esbuild.build(extensionOptions),
    esbuild.build(agentExtensionOptions),
  ]);
  console.log("[esbuild] build complete");
}
