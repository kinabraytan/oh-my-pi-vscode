import * as fs from "node:fs/promises";
import * as path from "node:path";

import { BridgeError, type BridgeHandler } from "./protocol";
import {
  isPathWithin,
  realRootPath,
  relativePathWithin,
  resolveWorkspaceTarget,
  toRelativePath,
  type ResolvedWorkspacePath,
  type WorkspaceRoot,
} from "./workspacePaths";

export type Position = {
  line: number;
  character: number;
};

export type SelectionSnapshot = {
  start: Position;
  end: Position;
  text: string;
  isEmpty: boolean;
};

export type DocumentSummary = {
  uri: string;
  fsPath: string;
  languageId: string;
  isDirty: boolean;
  isUntitled: boolean;
  version: number;
  lineCount: number;
};

export type DocumentSnapshot = DocumentSummary & {
  text: string;
};

export type ActiveEditorSnapshot = {
  document: DocumentSnapshot;
  selection: SelectionSnapshot;
};

export type EditorOpenOptions = {
  preserveFocus?: boolean;
  /** 1-based line number. */
  line?: number;
  /** 1-based column number. */
  column?: number;
};

export type EditSpec = {
  start: Position;
  end: Position;
  newText: string;
};

export type AppliedEditResult = {
  version: number;
  isDirty: boolean;
  lineCount: number;
};

export interface EditorApi {
  workspaceRoots(): WorkspaceRoot[];
  activeEditor(includeText?: boolean): ActiveEditorSnapshot | undefined;
  openEditors(): Promise<DocumentSummary[]>;
  openDocument(fsPath: string): Promise<DocumentSnapshot>;
  showDocument(fsPath: string, options?: EditorOpenOptions): Promise<void>;
  applyEdits(fsPath: string, expectedVersion: number, edits: EditSpec[]): Promise<AppliedEditResult>;
}

type DocumentLocation = {
  root: number | null;
  rootName: string | null;
  relativePath: string | null;
};

const DEFAULT_TREE_DEPTH = 2;
const DEFAULT_TREE_MAX_ENTRIES = 500;
const MAX_TREE_DEPTH = 8;
const MAX_TREE_ENTRIES = 5000;

export function createEditorHandlers(api: EditorApi): Record<string, BridgeHandler> {
  const editLocks = new Map<string, Promise<void>>();
  const withEditLock = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = editLocks.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const next = result.then(
      () => undefined,
      () => undefined,
    );
    editLocks.set(key, next);
    void next.finally(() => {
      if (editLocks.get(key) === next) {
        editLocks.delete(key);
      }
    });
    return result;
  };

  return {
    "editor.getActive": async (params) => {
      const includeText = optionalBoolean(params, "includeText") ?? true;
      const active = api.activeEditor(includeText);
      if (!active) {
        return { editor: null, message: "No active text editor." };
      }
      const roots = prepareRoots(api.workspaceRoots());
      const location = locateDocument(active.document, roots);
      return {
        editor: {
          path: active.document.fsPath,
          ...location,
          uri: active.document.uri,
          languageId: active.document.languageId,
          isDirty: active.document.isDirty,
          isUntitled: active.document.isUntitled,
          version: active.document.version,
          lineCount: active.document.lineCount,
          selection: active.selection,
          ...(includeText ? { text: active.document.text } : {}),
        },
      };
    },

    "editor.listOpenEditors": async () => {
      const roots = prepareRoots(api.workspaceRoots());
      const activeUri = api.activeEditor(false)?.document.uri;
      const editors = await api.openEditors();
      const mapped = editors.map((doc) => ({
        path: doc.fsPath,
        ...locateDocument(doc, roots),
        uri: doc.uri,
        languageId: doc.languageId,
        isDirty: doc.isDirty,
        isUntitled: doc.isUntitled,
        version: doc.version,
        lineCount: doc.lineCount,
        isActive: activeUri !== undefined && doc.uri === activeUri,
      }));
      return {
        editors: mapped,
        count: mapped.length,
        ...(mapped.length === 0 ? { message: "No editors are open." } : {}),
      };
    },

    "editor.getWorkspaceTree": async (params) => {
      const roots = api.workspaceRoots();
      const workspaceFolders = roots.map((root) => ({
        index: root.index,
        name: root.name,
        path: root.path,
      }));
      if (roots.length === 0) {
        return {
          workspaceFolders: [],
          entries: [],
          truncated: false,
          message: "No workspace folder is open.",
        };
      }

      const rootOption = optionalInteger(params, "root", 0);
      if (rootOption !== undefined && !roots.some((root) => root.index === rootOption)) {
        throw new BridgeError("invalid_params", `Workspace root ${rootOption} does not exist.`);
      }
      const pathOption = optionalString(params, "path");
      const maxDepth = clamp(
        optionalInteger(params, "maxDepth", 0) ?? DEFAULT_TREE_DEPTH,
        0,
        MAX_TREE_DEPTH,
      );
      const maxEntries = clamp(
        optionalInteger(params, "maxEntries", 0) ?? DEFAULT_TREE_MAX_ENTRIES,
        1,
        MAX_TREE_ENTRIES,
      );

      const state: TreeWalkState = {
        entries: [],
        truncated: false,
        maxDepth,
        maxEntries,
        visited: new Set<string>(),
      };

      if (pathOption !== undefined) {
        const target = await resolveWorkspaceTarget(roots, pathOption, rootOption);
        const stat = await statTarget(target.realPath, pathOption);
        if (!stat.isDirectory()) {
          throw new BridgeError("invalid_params", `Path is not a directory: ${pathOption}`);
        }
        const realRoot = await realRootPath(target.root);
        if (realRoot === undefined) {
          throw new BridgeError("not_found", `Workspace root is not available: ${target.root.path}`);
        }
        state.visited.add(target.realPath);
        await walkDirectory(
          state,
          target.root,
          realRoot,
          target.path,
          0,
        );
      } else {
        const selectedRoots =
          rootOption === undefined
            ? roots
            : roots.filter((root) => root.index === rootOption);
        for (let index = 0; index < selectedRoots.length; index += 1) {
          const root = selectedRoots[index];
          const realRoot = await realRootPath(root);
          if (realRoot === undefined) {
            continue;
          }
          if (state.visited.has(realRoot)) {
            continue;
          }
          state.visited.add(realRoot);
          await walkDirectory(
            state,
            root,
            realRoot,
            path.resolve(root.path),
            0,
          );
          if (state.entries.length >= state.maxEntries) {
            if (index < selectedRoots.length - 1) {
              state.truncated = true;
            }
            break;
          }
        }
      }

      return {
        workspaceFolders,
        entries: state.entries,
        truncated: state.truncated,
      };
    },

    "editor.readFile": async (params) => {
      const inputPath = requireString(params, "path");
      const rootOption = optionalInteger(params, "root", 0);
      const { target, doc } = await resolveWorkspaceFile(api, inputPath, rootOption);
      return {
        ...documentDetails(target, doc),
        languageId: doc.languageId,
        isDirty: doc.isDirty,
        isUntitled: doc.isUntitled,
        version: doc.version,
        lineCount: doc.lineCount,
        text: doc.text,
      };
    },

    "editor.openFile": async (params) => {
      const inputPath = requireString(params, "path");
      const rootOption = optionalInteger(params, "root", 0);
      const preserveFocus = optionalBoolean(params, "preserveFocus");
      const line = optionalInteger(params, "line", 1);
      const column = optionalInteger(params, "column", 1);
      const { target, doc } = await resolveWorkspaceFile(api, inputPath, rootOption);
      await api.showDocument(target.path, { preserveFocus, line, column });
      return {
        opened: true,
        ...documentDetails(target, doc),
        version: doc.version,
        isDirty: doc.isDirty,
      };
    },

    "editor.editFile": async (params) => {
      const inputPath = requireString(params, "path");
      const rootOption = optionalInteger(params, "root", 0);
      const expectedVersion = requireInteger(params, "expectedVersion", 0);
      const edits = parseEdits(params.edits);
      const target = await resolveWorkspaceFilePath(api, inputPath, rootOption);
      return withEditLock(target.realPath, async () => {
        const doc = await api.openDocument(target.path);
        if (doc.version !== expectedVersion) {
          throw staleVersionError(expectedVersion, doc.version);
        }
        validateEditsAgainstDocument(doc, edits);

        const applied = await api.applyEdits(target.path, expectedVersion, edits);
        return {
          ...documentDetails(target, doc),
          previousVersion: expectedVersion,
          version: applied.version,
          applied: edits.length,
          isDirty: applied.isDirty,
          lineCount: applied.lineCount,
        };
      });
    },
  };
}

export function staleVersionError(expectedVersion: number, currentVersion: number): BridgeError {
  return new BridgeError(
    "conflict",
    `Document changed since it was read (expected version ${expectedVersion}, current version ${currentVersion}). Re-read the file before editing.`,
  );
}

async function resolveWorkspaceFile(
  api: EditorApi,
  inputPath: string,
  rootOption: number | undefined,
): Promise<{ target: ResolvedWorkspacePath; doc: DocumentSnapshot }> {
  const target = await resolveWorkspaceFilePath(api, inputPath, rootOption);
  const doc = await api.openDocument(target.path);
  return { target, doc };
}

async function resolveWorkspaceFilePath(
  api: EditorApi,
  inputPath: string,
  rootOption: number | undefined,
): Promise<ResolvedWorkspacePath> {
  const roots = api.workspaceRoots();
  const target = await resolveWorkspaceTarget(roots, inputPath, rootOption);
  const stat = await statTarget(target.realPath, inputPath);
  if (!stat.isFile()) {
    throw new BridgeError("invalid_params", `Path is not a file: ${inputPath}`);
  }
  return target;
}

function documentDetails(target: ResolvedWorkspacePath, doc: DocumentSnapshot) {
  return {
    path: target.path,
    relativePath: target.relativePath,
    root: target.root.index,
    rootName: target.root.name,
    uri: doc.uri,
  };
}

type LocatedRoot = { root: WorkspaceRoot; resolved: string };

function prepareRoots(roots: WorkspaceRoot[]): LocatedRoot[] {
  return roots.map((root) => ({ root, resolved: path.resolve(root.path) }));
}

function locateDocument(doc: DocumentSummary, roots: LocatedRoot[]): DocumentLocation {
  if (doc.isUntitled || !doc.fsPath) {
    return { root: null, rootName: null, relativePath: null };
  }
  const resolved = path.resolve(doc.fsPath);
  for (const { root, resolved: rootPath } of roots) {
    const relativePath = relativePathWithin(rootPath, resolved);
    if (relativePath !== undefined) {
      return {
        root: root.index,
        rootName: root.name,
        relativePath,
      };
    }
  }
  return { root: null, rootName: null, relativePath: null };
}

function parseEdits(value: unknown): EditSpec[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BridgeError("invalid_params", "edits must be a non-empty array.");
  }
  return value.map((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new BridgeError("invalid_params", `edits[${index}] must be an object.`);
    }
    const edit = raw as Record<string, unknown>;
    const startLine = requireInteger(edit, "startLine", 0, `edits[${index}]`);
    const startCharacter = requireInteger(edit, "startCharacter", 0, `edits[${index}]`);
    const endLine = requireInteger(edit, "endLine", 0, `edits[${index}]`);
    const endCharacter = requireInteger(edit, "endCharacter", 0, `edits[${index}]`);
    if (typeof edit.text !== "string") {
      throw new BridgeError("invalid_params", `edits[${index}].text must be a string.`);
    }
    return {
      start: { line: startLine, character: startCharacter },
      end: { line: endLine, character: endCharacter },
      newText: edit.text,
    };
  });
}

function validateEditsAgainstDocument(doc: DocumentSnapshot, edits: EditSpec[]): void {
  const lineTexts = doc.text.split(/\r\n|\r|\n/);
  const checkPosition = (position: Position, label: string): void => {
    if (
      !Number.isInteger(position.line) ||
      !Number.isInteger(position.character) ||
      position.line < 0 ||
      position.line >= doc.lineCount ||
      position.character < 0 ||
      position.character > (lineTexts[position.line]?.length ?? 0)
    ) {
      throw new BridgeError(
        "invalid_params",
        `${label} (line ${position.line}, character ${position.character}) is outside the document (${doc.lineCount} lines, version ${doc.version}).`,
      );
    }
  };

  for (const edit of edits) {
    checkPosition(edit.start, "Edit start");
    checkPosition(edit.end, "Edit end");
    if (comparePositions(edit.start, edit.end) > 0) {
      throw new BridgeError("invalid_params", "Edit start must not come after edit end.");
    }
  }

  const sorted = [...edits].sort((a, b) => comparePositions(a.start, b.start));
  for (let index = 1; index < sorted.length; index += 1) {
    if (comparePositions(sorted[index - 1].end, sorted[index].start) > 0) {
      throw new BridgeError("invalid_params", "Edits must not overlap.");
    }
  }
}

function comparePositions(a: Position, b: Position): number {
  if (a.line !== b.line) {
    return a.line - b.line;
  }
  return a.character - b.character;
}

type TreeEntry = {
  root: number;
  rootName: string;
  name: string;
  path: string;
  relativePath: string;
  type: "file" | "directory" | "symlink";
  depth: number;
};

type TreeWalkState = {
  entries: TreeEntry[];
  truncated: boolean;
  maxDepth: number;
  maxEntries: number;
  visited: Set<string>;
};

async function walkDirectory(
  state: TreeWalkState,
  root: WorkspaceRoot,
  realRoot: string,
  dirLexical: string,
  dirDepth: number,
): Promise<void> {
  if (dirDepth >= state.maxDepth) {
    return;
  }
  if (state.entries.length >= state.maxEntries) {
    state.truncated = true;
    return;
  }
  let dirents: import("node:fs").Dirent[];
  try {
    dirents = await fs.readdir(dirLexical, { withFileTypes: true });
  } catch {
    return;
  }
  dirents.sort((a, b) => {
    const aDirectory = a.isDirectory() || a.isSymbolicLink();
    const bDirectory = b.isDirectory() || b.isSymbolicLink();
    if (aDirectory !== bDirectory) {
      return aDirectory ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const candidates = await Promise.all(
    dirents.map(async (dirent) => {
      if (dirent.name === ".git" && (dirent.isDirectory() || dirent.isSymbolicLink())) {
        return undefined;
      }
      const childLexical = path.join(dirLexical, dirent.name);
      let childReal: string;
      try {
        childReal = await fs.realpath(childLexical);
      } catch {
        return undefined;
      }
      if (!isPathWithin(realRoot, childReal)) {
        return undefined;
      }
      const isSymbolicLink = dirent.isSymbolicLink();
      let isDirectory = dirent.isDirectory();
      if (isSymbolicLink) {
        try {
          isDirectory = (await fs.stat(childReal)).isDirectory();
        } catch {
          return undefined;
        }
      }
      return { dirent, childLexical, childReal, isSymbolicLink, isDirectory };
    }),
  );

  const lexicalRoot = path.resolve(root.path);
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    if (state.entries.length >= state.maxEntries) {
      state.truncated = true;
      return;
    }
    const { dirent, childLexical, childReal, isSymbolicLink, isDirectory } = candidate;
    const relativePath = isPathWithin(lexicalRoot, childLexical)
      ? toRelativePath(lexicalRoot, childLexical)
      : toRelativePath(realRoot, childReal);
    const entryDepth = dirDepth + 1;
    state.entries.push({
      root: root.index,
      rootName: root.name,
      name: dirent.name,
      path: childLexical,
      relativePath,
      type: isSymbolicLink ? "symlink" : isDirectory ? "directory" : "file",
      depth: entryDepth,
    });

    if (isDirectory && entryDepth < state.maxDepth) {
      if (state.visited.has(childReal)) {
        continue;
      }
      state.visited.add(childReal);
      await walkDirectory(state, root, realRoot, childLexical, entryDepth);
    }
  }
}

async function statTarget(realPath: string, inputPath: string): Promise<import("node:fs").Stats> {
  try {
    return await fs.stat(realPath);
  } catch {
    throw new BridgeError("not_found", `File not found: ${inputPath}`);
  }
}

function requireString(
  params: Record<string, unknown>,
  key: string,
  label = "params",
): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new BridgeError("invalid_params", `${label}.${key} must be a non-empty string.`);
  }
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new BridgeError("invalid_params", `params.${key} must be a string.`);
  }
  return value;
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new BridgeError("invalid_params", `params.${key} must be a boolean.`);
  }
  return value;
}

function requireInteger(
  params: Record<string, unknown>,
  key: string,
  min: number,
  label = "params",
): number {
  const value = params[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new BridgeError(
      "invalid_params",
      `${label}.${key} must be an integer greater than or equal to ${min}.`,
    );
  }
  return value;
}

function optionalInteger(
  params: Record<string, unknown>,
  key: string,
  min: number,
): number | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new BridgeError(
      "invalid_params",
      `params.${key} must be an integer greater than or equal to ${min}.`,
    );
  }
  return value;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
