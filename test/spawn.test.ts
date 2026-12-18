import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { buildPtyEnv, buildSpawnCommand } from "../src/spawn";

describe("buildSpawnCommand", () => {
  it("uses login shell on unix", () => {
    if (process.platform === "win32") {
      return;
    }

    const result = buildSpawnCommand("omp");
    assert.ok(result.args[0] === "-l" && result.args[1] === "-c");
    assert.equal(result.args[2], "omp");
  });

  it("preserves executable arguments in shell command", () => {
    if (process.platform === "win32") {
      return;
    }

    const result = buildSpawnCommand("omp --verbose");
    assert.equal(result.args[2], "omp --verbose");
  });

  it("returns windows command shape on win32", () => {
    if (process.platform !== "win32") {
      return;
    }

    const result = buildSpawnCommand("omp");
    assert.ok(result.file.length > 0);
    assert.ok(result.args.length > 0);
  });

  it("appends a quoted extension flag on POSIX and preserves existing arguments", () => {
    const extensionPath = "/opt/oh my pi/dist/omp-ide-bridge.mjs";
    const result = buildSpawnCommand("omp --verbose", {
      platform: "linux",
      shell: "/bin/bash",
      extensionPath,
    });

    assert.equal(result.file, "/bin/bash");
    assert.deepEqual(result.args, [
      "-l",
      "-c",
      "omp --verbose --extension '/opt/oh my pi/dist/omp-ide-bridge.mjs'",
    ]);
  });

  it("escapes single quotes in POSIX extension paths", () => {
    const result = buildSpawnCommand("omp", {
      platform: "darwin",
      shell: "/bin/zsh",
      extensionPath: "/Users/O'Brien/oh my pi/bridge.mjs",
    });

    assert.equal(result.args[2], "omp --extension '/Users/O'\\''Brien/oh my pi/bridge.mjs'");
  });

  it("quotes extension paths for Windows PowerShell", () => {
    const extensionPath = "C:\\Users\\Test User\\O'Brien\\oh-my-pi-vscode\\dist\\omp-ide-bridge.mjs";
    const result = buildSpawnCommand("omp --verbose", {
      platform: "win32",
      windowsShell: "powershell",
      extensionPath,
    });

    assert.deepEqual(result.args, [
      "-NoLogo",
      "-Command",
      "omp --verbose --extension 'C:\\Users\\Test User\\O''Brien\\oh-my-pi-vscode\\dist\\omp-ide-bridge.mjs'",
    ]);
  });

  it("quotes extension paths for Windows cmd", () => {
    const extensionPath = "C:\\Users\\Test User\\oh-my-pi-vscode\\dist\\omp-ide-bridge.mjs";
    const result = buildSpawnCommand("omp --verbose", {
      platform: "win32",
      windowsShell: "cmd",
      extensionPath,
    });

    assert.deepEqual(result.args, [
      "/d",
      "/c",
      'omp --verbose --extension "C:\\Users\\Test User\\oh-my-pi-vscode\\dist\\omp-ide-bridge.mjs"',
    ]);
  });

  it("passes paths containing spaces through the real platform shell intact", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp spawn test "));
    try {
      const script = path.join(dir, "echo args.js");
      fs.writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
      const extensionPath = path.join(dir, "extension dir", "omp-ide-bridge.mjs");
      const command = `node ${quoteCommandPath(script)} --verbose`;
      const result = buildSpawnCommand(command, { extensionPath });
      const child = spawnSync(result.file, result.args, { encoding: "utf8" });

      assert.equal(child.status, 0, child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), [
        "--verbose",
        "--extension",
        extensionPath,
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function quoteCommandPath(filePath: string): string {
  if (process.platform === "win32") {
    return `"${filePath}"`;
  }
  return `'${filePath.replace(/'/g, `'\\''`)}'`;
}

describe("buildPtyEnv", () => {
  it("sets terminal env and strips electron flags", () => {
    const env = buildPtyEnv();
    assert.equal(env.TERM, "xterm-256color");
    assert.equal(env.COLORTERM, "truecolor");
    assert.equal(env.LANG, "C.UTF-8");
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(env.ELECTRON_NO_ASAR, undefined);
  });

  it("sets OMP_PROFILE when a profile is given", () => {
    const env = buildPtyEnv("martha");
    assert.equal(env.OMP_PROFILE, "martha");
  });

  it("leaves the inherited OMP_PROFILE untouched when no profile is set", () => {
    const env = buildPtyEnv("");
    assert.equal(env.OMP_PROFILE, process.env.OMP_PROFILE);
  });

  it("passes bridge credentials only when a session is active", () => {
    const credentials = { endpoint: "http://127.0.0.1:1234", token: "session-token" };
    const env = buildPtyEnv("", credentials);
    assert.equal(env.OMP_IDE_BRIDGE_URL, credentials.endpoint);
    assert.equal(env.OMP_IDE_BRIDGE_TOKEN, credentials.token);
  });

  it("strips inherited bridge credentials when no session is active", () => {
    const previousUrl = process.env.OMP_IDE_BRIDGE_URL;
    const previousToken = process.env.OMP_IDE_BRIDGE_TOKEN;
    process.env.OMP_IDE_BRIDGE_URL = "http://127.0.0.1:9999";
    process.env.OMP_IDE_BRIDGE_TOKEN = "stale-token";
    try {
      const env = buildPtyEnv("");
      assert.equal(env.OMP_IDE_BRIDGE_URL, undefined);
      assert.equal(env.OMP_IDE_BRIDGE_TOKEN, undefined);
    } finally {
      if (previousUrl === undefined) {
        delete process.env.OMP_IDE_BRIDGE_URL;
      } else {
        process.env.OMP_IDE_BRIDGE_URL = previousUrl;
      }
      if (previousToken === undefined) {
        delete process.env.OMP_IDE_BRIDGE_TOKEN;
      } else {
        process.env.OMP_IDE_BRIDGE_TOKEN = previousToken;
      }
    }
  });
});
