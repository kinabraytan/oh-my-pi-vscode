import * as fs from "node:fs/promises";
import * as path from "node:path";

import { BridgeError } from "./protocol";

export type WorkspaceRoot = {
  index: number;
  name: string;
  path: string;
};

export type ResolvedWorkspacePath = {
  root: WorkspaceRoot;
  /** Lexical absolute path used to identify the file in VS Code. */
  path: string;
  /** Symlink-resolved canonical path used for containment checks. */
  realPath: string;
  /** Path relative to the workspace root, using forward slashes. */
  relativePath: string;
};

type RootInfo = {
  root: WorkspaceRoot;
  lexical: string;
  real: string;
};

export function relativePathWithin(base: string, target: string): string | undefined {
  const relative = path.relative(base, target);
  if (relative === "") {
    return ".";
  }
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return undefined;
  }
  return relative.split(path.sep).join("/") || ".";
}

export function isPathWithin(base: string, target: string): boolean {
  return relativePathWithin(base, target) !== undefined;
}

export function toRelativePath(base: string, target: string): string {
  const relative = path.relative(base, target);
  return relative.split(path.sep).join("/") || ".";
}

async function resolveRootInfo(root: WorkspaceRoot): Promise<RootInfo | undefined> {
  const lexical = path.resolve(root.path);
  try {
    return { root, lexical, real: await fs.realpath(lexical) };
  } catch {
    return undefined;
  }
}

async function resolveRootInfos(roots: WorkspaceRoot[]): Promise<RootInfo[]> {
  const infos = await Promise.all(roots.map(resolveRootInfo));
  return infos.filter((info): info is RootInfo => info !== undefined);
}

export async function realRootPath(root: WorkspaceRoot): Promise<string | undefined> {
  return (await resolveRootInfo(root))?.real;
}

function describeTarget(
  info: RootInfo,
  lexicalPath: string,
  realPath: string,
): ResolvedWorkspacePath {
  return {
    root: info.root,
    path: lexicalPath,
    realPath,
    relativePath: toRelativePath(info.real, realPath),
  };
}

/**
 * Resolves a user-supplied path inside the workspace roots, rejecting paths
 * that escape their root after symlink resolution.
 */
export async function resolveWorkspaceTarget(
  roots: WorkspaceRoot[],
  inputPath: string,
  rootIndex?: number,
): Promise<ResolvedWorkspacePath> {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new BridgeError("invalid_params", "A non-empty path is required.");
  }
  if (inputPath.includes("\0")) {
    throw new BridgeError("invalid_params", "Path must not contain NUL characters.");
  }
  if (roots.length === 0) {
    throw new BridgeError("not_found", "No workspace folder is open.");
  }

  let selected: RootInfo | undefined;
  let infos: RootInfo[];
  if (rootIndex !== undefined) {
    const matchingRoot = roots.find((root) => root.index === rootIndex);
    if (!matchingRoot) {
      throw new BridgeError("invalid_params", `Workspace root ${rootIndex} does not exist.`);
    }
    const info = await resolveRootInfo(matchingRoot);
    if (!info) {
      throw new BridgeError("not_found", `Workspace root is not available: ${matchingRoot.path}`);
    }
    selected = info;
    infos = [info];
  } else {
    infos = await resolveRootInfos(roots);
  }
  if (infos.length === 0) {
    throw new BridgeError("not_found", "No workspace folder is available on disk.");
  }

  if (selected) {
    const candidate = path.isAbsolute(inputPath)
      ? path.resolve(inputPath)
      : path.resolve(selected.lexical, inputPath);
    const realPath = await realpathOrThrow(candidate, inputPath);
    if (!isPathWithin(selected.real, realPath)) {
      throw new BridgeError(
        "outside_workspace",
        `Path is outside the workspace: ${inputPath}`,
      );
    }
    return describeTarget(selected, candidate, realPath);
  }

  if (path.isAbsolute(inputPath)) {
    const candidate = path.resolve(inputPath);
    const realPath = await realpathOrThrow(candidate, inputPath);
    const owner = infos.find((info) => isPathWithin(info.real, realPath));
    if (!owner) {
      throw new BridgeError(
        "outside_workspace",
        `Path is outside the workspace: ${inputPath}`,
      );
    }
    return describeTarget(owner, candidate, realPath);
  }

  const attempts = await Promise.all(
    infos.map(async (info) => {
      const candidate = path.resolve(info.lexical, inputPath);
      try {
        return { info, candidate, realPath: await fs.realpath(candidate) };
      } catch {
        return undefined;
      }
    }),
  );
  let sawOutside = false;
  for (const attempt of attempts) {
    if (!attempt) {
      continue;
    }
    if (!isPathWithin(attempt.info.real, attempt.realPath)) {
      sawOutside = true;
      continue;
    }
    return describeTarget(attempt.info, attempt.candidate, attempt.realPath);
  }

  if (sawOutside) {
    throw new BridgeError("outside_workspace", `Path is outside the workspace: ${inputPath}`);
  }
  throw new BridgeError("not_found", `File not found in workspace: ${inputPath}`);
}

async function realpathOrThrow(candidate: string, inputPath: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch {
    throw new BridgeError("not_found", `File not found: ${inputPath}`);
  }
}
