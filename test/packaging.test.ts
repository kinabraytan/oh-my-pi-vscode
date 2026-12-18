import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { AGENT_EXTENSION_RELATIVE_PATH, agentExtensionPath } from "../src/bridge/agentExtension";

const repoRoot = path.resolve(__dirname, "..");

function readJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), "utf8")) as Record<
    string,
    unknown
  >;
}

describe("packaging configuration", () => {
  it("keeps the agent extension at the path the provider passes to omp", () => {
    assert.equal(AGENT_EXTENSION_RELATIVE_PATH, path.join("dist", "omp-ide-bridge.mjs"));
    assert.equal(
      agentExtensionPath("/opt/ext with space"),
      path.join("/opt/ext with space", "dist", "omp-ide-bridge.mjs"),
    );
  });

  it("ships the bridge outputs without excluding dist", () => {
    const ignore = fs.readFileSync(path.join(repoRoot, ".vscodeignore"), "utf8");
    const patterns = ignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    for (const pattern of patterns) {
      assert.notEqual(pattern, "dist", "dist must not be ignored");
      assert.notEqual(pattern, "dist/**", "dist must not be ignored");
      assert.notEqual(pattern, "dist/**/*", "dist must not be ignored");
      assert.notEqual(pattern, "**/*.mjs", "the agent extension bundle must not be ignored");
    }
    const manifest = readJson("package.json");
    assert.equal(manifest.main, "./dist/extension.js");
  });

  it("excludes untracked plan and handoff docs while keeping README images", () => {
    const ignore = fs.readFileSync(path.join(repoRoot, ".vscodeignore"), "utf8");
    const patterns = ignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    assert.ok(patterns.includes("docs/plans/**"), "docs/plans/** must be ignored");
    assert.ok(patterns.includes("docs/handoffs/**"), "docs/handoffs/** must be ignored");
    assert.ok(!patterns.some((p) => p === "docs" || p === "docs/**" || p === "**/*.md"), "docs/images must stay packaged");
  });

  it("compiles against recent VS Code types while keeping the 1.85 runtime floor", () => {
    const manifest = readJson("package.json");
    const engines = manifest.engines as Record<string, string>;
    assert.equal(engines.vscode, "^1.85.0");
    const devDependencies = manifest.devDependencies as Record<string, string>;
    // vsce rejects @types/vscode newer than engines.vscode, so modern API types
    // are installed under an alias and mapped to "vscode" in tsconfig.json.
    assert.equal(devDependencies["@types/vscode"], undefined);
    const typesSpec = devDependencies["vscode-types-modern"];
    assert.ok(typesSpec, "vscode-types-modern devDependency is required");
    const match = /(\d+)\.(\d+)/.exec(typesSpec);
    assert.ok(match, `unexpected vscode-types-modern version: ${typesSpec}`);
    const major = Number(match[1]);
    const minor = Number(match[2]);
    assert.ok(
      major > 1 || (major === 1 && minor >= 110),
      `expected @types/vscode >= 1.110, got ${typesSpec}`,
    );
    const tsconfig = readJson("tsconfig.json");
    const compilerOptions = tsconfig.compilerOptions as {
      paths?: Record<string, string[]>;
    };
    assert.deepEqual(compilerOptions.paths?.vscode, [
      "./node_modules/vscode-types-modern/index.d.ts",
    ]);
  });

  it("keeps build, test, and packaging scripts wired", () => {
    const manifest = readJson("package.json");
    const scripts = manifest.scripts as Record<string, string>;
    assert.ok(scripts.typecheck);
    assert.ok(scripts.test);
    assert.ok(scripts.build);
    assert.ok(scripts.package);
    assert.ok(scripts["package:all"]);
    const buildScript = fs.readFileSync(path.join(repoRoot, "esbuild.mjs"), "utf8");
    assert.match(buildScript, /omp-ide-bridge\.ts/);
    assert.match(buildScript, /dist\/omp-ide-bridge\.mjs|outfile: "dist\/omp-ide-bridge\.mjs"/);
  });

  it("documents the integration setup, permissions, supported versions, limitations, and uninstall", () => {
    const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
    assert.match(readme, /Agent integration/);
    assert.match(readme, /1\.110/);
    assert.match(readme, /wrapper/i);
    assert.match(readme, /Uninstall behavior/);
    assert.match(readme, /vscode_edit_file/);
    assert.match(readme, /OMP_IDE_BRIDGE_URL/);
  });
});
