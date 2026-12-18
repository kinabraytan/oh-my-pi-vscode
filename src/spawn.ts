import * as fs from "node:fs";

import { BRIDGE_ENV_TOKEN, BRIDGE_ENV_URL, type BridgeCredentials } from "./bridge/protocol";

export type WindowsShellKind = "powershell" | "cmd";

export type SpawnCommandOptions = {
  platform?: NodeJS.Platform;
  extensionPath?: string;
  windowsShell?: WindowsShellKind;
  shell?: string;
};

export function buildSpawnCommand(
  executable: string,
  options: SpawnCommandOptions = {},
): { file: string; args: string[] } {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return buildWindowsSpawnCommand(executable, options);
  }

  const shell = options.shell ?? process.env.SHELL ?? "/bin/bash";
  const command = appendExtensionFlag(executable, options.extensionPath, quotePosix);
  return { file: shell, args: ["-l", "-c", command] };
}

function buildWindowsSpawnCommand(
  executable: string,
  options: SpawnCommandOptions,
): { file: string; args: string[] } {
  const { kind, file } = detectWindowsShell(options);
  const quote = kind === "cmd" ? quoteCmd : quotePowerShell;
  const command = appendExtensionFlag(executable, options.extensionPath, quote);
  if (kind === "cmd") {
    return { file, args: ["/d", "/c", command] };
  }
  return { file, args: ["-NoLogo", "-Command", command] };
}

function detectWindowsShell(options: SpawnCommandOptions): { kind: WindowsShellKind; file: string } {
  if (options.windowsShell === "cmd") {
    return { kind: "cmd", file: cmdExecutable() };
  }
  const absoluteCandidates = [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  ];
  if (options.windowsShell === "powershell") {
    return { kind: "powershell", file: findPowershell(absoluteCandidates) };
  }
  const detectedPowershell = absoluteCandidates.find((candidate) => fs.existsSync(candidate));
  if (detectedPowershell) {
    return { kind: "powershell", file: detectedPowershell };
  }
  const comspec = comspecCmd();
  if (comspec) {
    return { kind: "cmd", file: comspec };
  }
  return { kind: "powershell", file: "powershell.exe" };
}

function findPowershell(candidates: string[]): string {
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? "powershell.exe";
}

function comspecCmd(): string | undefined {
  const comspec = process.env.COMSPEC;
  return comspec?.toLowerCase().endsWith("cmd.exe") ? comspec : undefined;
}

function cmdExecutable(): string {
  return comspecCmd() ?? "cmd.exe";
}

function appendExtensionFlag(
  executable: string,
  extensionPath: string | undefined,
  quote: (value: string) => string,
): string {
  if (!extensionPath) {
    return executable;
  }
  return `${executable} --extension ${quote(extensionPath)}`;
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteCmd(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function buildPtyEnv(
  profile = "",
  credentials?: BridgeCredentials | null,
): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
  if (profile) {
    env.OMP_PROFILE = profile;
  }
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ASAR;
  if (credentials) {
    env[BRIDGE_ENV_URL] = credentials.endpoint;
    env[BRIDGE_ENV_TOKEN] = credentials.token;
  } else {
    delete env[BRIDGE_ENV_URL];
    delete env[BRIDGE_ENV_TOKEN];
  }
  return env;
}
