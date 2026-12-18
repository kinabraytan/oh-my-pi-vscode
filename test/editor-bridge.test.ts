import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";

import {
  createEditorHandlers,
  type ActiveEditorSnapshot,
  type AppliedEditResult,
  type DocumentSnapshot,
  type DocumentSummary,
  type EditSpec,
  type EditorApi,
  type EditorOpenOptions,
  type SelectionSnapshot,
} from "../src/bridge/editorService";
import { BridgeError, type BridgeHandler } from "../src/bridge/protocol";
import type { WorkspaceRoot } from "../src/bridge/workspacePaths";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function lineCount(text: string): number {
  return text.split(/\r\n|\r|\n/).length;
}

function offsetAt(text: string, line: number, character: number): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let index = 0; index < line; index += 1) {
    offset += (lines[index] ?? "").length + 1;
  }
  return offset + character;
}

class FakeEditorApi implements EditorApi {
  roots: WorkspaceRoot[] = [];
  docs = new Map<string, DocumentSnapshot>();
  openEditorsList: DocumentSummary[] = [];
  active: ActiveEditorSnapshot | undefined;
  openDocumentCalls: string[] = [];
  showDocumentCalls: Array<{ fsPath: string; options?: EditorOpenOptions }> = [];
  applyEditsCalls: Array<{ fsPath: string; expectedVersion: number; edits: EditSpec[] }> = [];
  versions = new Map<string, number>();

  workspaceRoots(): WorkspaceRoot[] {
    return this.roots;
  }

  activeEditor(): ActiveEditorSnapshot | undefined {
    return this.active;
  }

  async openEditors(): Promise<DocumentSummary[]> {
    return this.openEditorsList;
  }

  async openDocument(fsPath: string): Promise<DocumentSnapshot> {
    this.openDocumentCalls.push(fsPath);
    const key = path.resolve(fsPath);
    const existing = this.docs.get(key);
    if (existing) {
      return { ...existing };
    }
    const text = fs.readFileSync(key, "utf8");
    const version = this.versions.get(key) ?? 1;
    this.versions.set(key, version);
    const doc: DocumentSnapshot = {
      uri: pathToFileURL(key).toString(),
      fsPath: key,
      languageId: "plaintext",
      isDirty: false,
      isUntitled: false,
      version,
      lineCount: lineCount(text),
      text,
    };
    this.docs.set(key, doc);
    return { ...doc };
  }

  async showDocument(fsPath: string, options?: EditorOpenOptions): Promise<void> {
    this.showDocumentCalls.push({ fsPath, options });
  }

  async applyEdits(
    fsPath: string,
    expectedVersion: number,
    edits: EditSpec[],
  ): Promise<AppliedEditResult> {
    this.applyEditsCalls.push({ fsPath, expectedVersion, edits });
    const key = path.resolve(fsPath);
    const doc = this.docs.get(key);
    if (!doc) {
      throw new BridgeError("not_found", `File not found: ${fsPath}`);
    }
    if (doc.version !== expectedVersion) {
      throw new BridgeError("conflict", "Document changed since it was read.");
    }
    const ordered = edits
      .map((edit) => ({
        start: offsetAt(doc.text, edit.start.line, edit.start.character),
        end: offsetAt(doc.text, edit.end.line, edit.end.character),
        newText: edit.newText,
      }))
      .sort((a, b) => b.start - a.start);
    let text = doc.text;
    for (const edit of ordered) {
      text = text.slice(0, edit.start) + edit.newText + text.slice(edit.end);
    }
    const updated: DocumentSnapshot = {
      ...doc,
      text,
      version: doc.version + 1,
      isDirty: true,
      lineCount: lineCount(text),
    };
    this.docs.set(key, updated);
    return {
      version: updated.version,
      isDirty: updated.isDirty,
      lineCount: updated.lineCount,
    };
  }

  setDocument(
    fsPath: string,
    text: string,
    options: { version?: number; isDirty?: boolean } = {},
  ): DocumentSnapshot {
    const key = path.resolve(fsPath);
    const doc: DocumentSnapshot = {
      uri: pathToFileURL(key).toString(),
      fsPath: key,
      languageId: "plaintext",
      isDirty: options.isDirty ?? false,
      isUntitled: false,
      version: options.version ?? 1,
      lineCount: lineCount(text),
      text,
    };
    this.docs.set(key, doc);
    return doc;
  }
}

class DelayedEditApi extends FakeEditorApi {
  editStarted: (() => void) | undefined;
  releaseEdit: (() => void) | undefined;

  async applyEdits(
    fsPath: string,
    expectedVersion: number,
    edits: EditSpec[],
  ): Promise<AppliedEditResult> {
    this.editStarted?.();
    await new Promise<void>((resolve) => {
      this.releaseEdit = resolve;
    });
    return super.applyEdits(fsPath, expectedVersion, edits);
  }
}

function call(
  handlers: Record<string, BridgeHandler>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const handler = handlers[method];
  assert.ok(handler, `missing handler ${method}`);
  return Promise.resolve(handler(params, new AbortController().signal));
}

async function expectBridgeError(
  action: Promise<unknown>,
  code: BridgeError["code"],
  pattern?: RegExp,
): Promise<BridgeError> {
  try {
    await action;
  } catch (err) {
    assert.ok(err instanceof BridgeError, `expected BridgeError, got ${String(err)}`);
    assert.equal(err.code, code);
    if (pattern) {
      assert.match(err.message, pattern);
    }
    return err;
  }
  assert.fail("expected a BridgeError");
}

function root(index: number, name: string, rootPath: string): WorkspaceRoot {
  return { index, name, path: rootPath };
}

function selectionFor(
  doc: DocumentSnapshot,
  start: { line: number; character: number },
  end: { line: number; character: number },
): SelectionSnapshot {
  const lines = doc.text.split("\n");
  let text: string;
  if (start.line === end.line) {
    text = (lines[start.line] ?? "").slice(start.character, end.character);
  } else {
    text = doc.text.slice(offsetAt(doc.text, start.line, start.character), offsetAt(doc.text, end.line, end.character));
  }
  return {
    start,
    end,
    text,
    isEmpty: start.line === end.line && start.character === end.character,
  };
}

describe("editor bridge handlers", () => {
  it("returns selected text and unsaved editor content", async () => {
    const api = new FakeEditorApi();
    const workspaceDir = makeTempDir("omp-editor-active-");
    api.roots = [root(0, "workspace", workspaceDir)];
    const filePath = path.join(workspaceDir, "alpha.txt");
    fs.writeFileSync(filePath, "saved line\nsecond line\n");
    const doc = api.setDocument(filePath, "saved line\nUNSAVED second line\nthird line\n", {
      version: 4,
      isDirty: true,
    });
    api.active = {
      document: doc,
      selection: selectionFor(doc, { line: 1, character: 0 }, { line: 1, character: 20 }),
    };
    const handlers = createEditorHandlers(api);

    const result = (await call(handlers, "editor.getActive")) as {
      editor: Record<string, unknown>;
    };
    assert.equal(result.editor.path, filePath);
    assert.equal(result.editor.relativePath, "alpha.txt");
    assert.equal(result.editor.root, 0);
    assert.equal(result.editor.rootName, "workspace");
    assert.equal(result.editor.isDirty, true);
    assert.equal(result.editor.version, 4);
    assert.equal(result.editor.text, doc.text);
    assert.equal(
      (result.editor.selection as SelectionSnapshot).text,
      "UNSAVED second line",
    );

    const withoutText = (await call(handlers, "editor.getActive", {
      includeText: false,
    })) as { editor: Record<string, unknown> };
    assert.equal("text" in withoutText.editor, false);

    const read = (await call(handlers, "editor.readFile", {
      path: "alpha.txt",
    })) as { text: string; version: number; isDirty: boolean; relativePath: string };
    assert.equal(read.text, doc.text);
    assert.equal(read.version, 4);
    assert.equal(read.isDirty, true);
    assert.equal(read.relativePath, "alpha.txt");
  });

  it("returns clear results for an empty editor and an empty workspace", async () => {
    const api = new FakeEditorApi();
    api.roots = [];
    const handlers = createEditorHandlers(api);

    const active = (await call(handlers, "editor.getActive")) as {
      editor: unknown;
      message?: string;
    };
    assert.equal(active.editor, null);
    assert.match(active.message ?? "", /No active text editor/);

    const open = (await call(handlers, "editor.listOpenEditors")) as {
      editors: unknown[];
      count: number;
      message?: string;
    };
    assert.deepEqual(open.editors, []);
    assert.equal(open.count, 0);
    assert.match(open.message ?? "", /No editors are open/);

    const tree = (await call(handlers, "editor.getWorkspaceTree")) as {
      workspaceFolders: unknown[];
      entries: unknown[];
      truncated: boolean;
      message?: string;
    };
    assert.deepEqual(tree.workspaceFolders, []);
    assert.deepEqual(tree.entries, []);
    assert.equal(tree.truncated, false);
    assert.match(tree.message ?? "", /No workspace folder/);

    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "missing.txt" }),
      "not_found",
      /No workspace folder/,
    );
  });

  it("lists open editors with dirty, untitled, and active state", async () => {
    const api = new FakeEditorApi();
    const workspaceDir = makeTempDir("omp-editor-list-");
    api.roots = [root(0, "workspace", workspaceDir)];
    const filePath = path.join(workspaceDir, "alpha.txt");
    fs.writeFileSync(filePath, "alpha\n");
    const doc = api.setDocument(filePath, "alpha changed\n", { version: 3, isDirty: true });
    api.openEditorsList = [
      {
        uri: doc.uri,
        fsPath: doc.fsPath,
        languageId: doc.languageId,
        isDirty: true,
        isUntitled: false,
        version: 3,
        lineCount: doc.lineCount,
      },
      {
        uri: "untitled:Untitled-1",
        fsPath: "",
        languageId: "plaintext",
        isDirty: true,
        isUntitled: true,
        version: 1,
        lineCount: 1,
      },
    ];
    api.active = {
      document: doc,
      selection: selectionFor(doc, { line: 0, character: 0 }, { line: 0, character: 0 }),
    };
    const handlers = createEditorHandlers(api);

    const result = (await call(handlers, "editor.listOpenEditors")) as {
      editors: Array<Record<string, unknown>>;
      count: number;
    };
    assert.equal(result.count, 2);
    assert.equal(result.editors[0].relativePath, "alpha.txt");
    assert.equal(result.editors[0].root, 0);
    assert.equal(result.editors[0].isDirty, true);
    assert.equal(result.editors[0].isActive, true);
    assert.equal(result.editors[1].isUntitled, true);
    assert.equal(result.editors[1].root, null);
    assert.equal(result.editors[1].relativePath, null);
    assert.equal(result.editors[1].isActive, false);
  });

  it("builds a workspace tree that distinguishes multiple roots", async () => {
    const api = new FakeEditorApi();
    const rootA = makeTempDir("omp-editor-root-a-");
    const rootB = makeTempDir("omp-editor-root-b-");
    fs.mkdirSync(path.join(rootA, "src"));
    fs.writeFileSync(path.join(rootA, "src", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(rootA, "readme.md"), "a\n");
    fs.mkdirSync(path.join(rootA, ".git"));
    fs.writeFileSync(path.join(rootA, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(rootB, "src"));
    fs.writeFileSync(path.join(rootB, "src", "b.ts"), "export const b = 2;\n");
    api.roots = [root(0, "root-a", rootA), root(1, "root-b", rootB)];
    const handlers = createEditorHandlers(api);

    const tree = (await call(handlers, "editor.getWorkspaceTree")) as {
      workspaceFolders: Array<{ index: number; name: string; path: string }>;
      entries: Array<{
        root: number;
        rootName: string;
        name: string;
        relativePath: string;
        type: string;
        depth: number;
      }>;
      truncated: boolean;
    };

    assert.deepEqual(tree.workspaceFolders, [
      { index: 0, name: "root-a", path: rootA },
      { index: 1, name: "root-b", path: rootB },
    ]);
    assert.equal(tree.truncated, false);
    const aEntry = tree.entries.find(
      (entry) => entry.root === 0 && entry.relativePath === "src/a.ts",
    );
    const bEntry = tree.entries.find(
      (entry) => entry.root === 1 && entry.relativePath === "src/b.ts",
    );
    assert.ok(aEntry);
    assert.ok(bEntry);
    assert.equal(aEntry.rootName, "root-a");
    assert.equal(bEntry.rootName, "root-b");
    assert.equal(aEntry.depth, 2);
    assert.equal(aEntry.type, "file");
    assert.equal(
      tree.entries.some((entry) => entry.name === ".git"),
      false,
    );

    const onlyB = (await call(handlers, "editor.getWorkspaceTree", {
      root: 1,
    })) as { entries: Array<{ root: number }> };
    assert.ok(onlyB.entries.length > 0);
    assert.ok(onlyB.entries.every((entry) => entry.root === 1));

    const nested = (await call(handlers, "editor.getWorkspaceTree", {
      path: "src",
      root: 1,
      maxDepth: 1,
    })) as { entries: Array<{ relativePath: string; root: number }> };
    assert.deepEqual(
      nested.entries.map((entry) => `${entry.root}:${entry.relativePath}`),
      ["1:src/b.ts"],
    );

    const limited = (await call(handlers, "editor.getWorkspaceTree", {
      maxEntries: 1,
    })) as { entries: unknown[]; truncated: boolean };
    assert.equal(limited.entries.length, 1);
    assert.equal(limited.truncated, true);
  });

  it("opens and edits the intended workspace document while preserving unrelated unsaved content", async () => {
    const api = new FakeEditorApi();
    const workspaceDir = makeTempDir("omp-editor-edit-");
    api.roots = [root(0, "workspace", workspaceDir)];
    const filePath = path.join(workspaceDir, "notes.txt");
    fs.writeFileSync(filePath, "line1\nline2\nline3\n");
    const handlers = createEditorHandlers(api);

    const opened = (await call(handlers, "editor.openFile", {
      path: "notes.txt",
      line: 2,
      column: 3,
    })) as Record<string, unknown>;
    assert.equal(opened.opened, true);
    assert.equal(opened.path, filePath);
    assert.equal(opened.root, 0);
    assert.deepEqual(api.showDocumentCalls, [
      { fsPath: filePath, options: { preserveFocus: undefined, line: 2, column: 3 } },
    ]);

    const initial = (await call(handlers, "editor.readFile", {
      path: "notes.txt",
    })) as { version: number };
    assert.equal(initial.version, 1);

    const doc = api.setDocument(filePath, "UNRELATED UNSAVED\nline2\nline3\n", {
      version: 7,
      isDirty: true,
    });
    assert.equal(doc.version, 7);

    const edited = (await call(handlers, "editor.editFile", {
      path: "notes.txt",
      expectedVersion: 7,
      edits: [
        {
          startLine: 1,
          startCharacter: 0,
          endLine: 1,
          endCharacter: 5,
          text: "changed",
        },
      ],
    })) as Record<string, unknown>;
    assert.equal(edited.applied, 1);
    assert.equal(edited.version, 8);
    assert.equal(edited.isDirty, true);
    assert.equal(edited.relativePath, "notes.txt");
    const updated = api.docs.get(path.resolve(filePath));
    assert.ok(updated);
    assert.equal(updated.text, "UNRELATED UNSAVED\nchanged\nline3\n");
    assert.equal(updated.version, 8);
    assert.equal(api.applyEditsCalls.length, 1);
    assert.equal(api.applyEditsCalls[0].expectedVersion, 7);
  });

  it("rejects stale and invalid edits without overwriting unsaved changes", async () => {
    const api = new FakeEditorApi();
    const baseDir = makeTempDir("omp-editor-stale-");
    const workspaceDir = path.join(baseDir, "workspace");
    fs.mkdirSync(workspaceDir);
    const outsideFile = path.join(baseDir, "outside.txt");
    fs.writeFileSync(outsideFile, "secret\n");
    const filePath = path.join(workspaceDir, "notes.txt");
    fs.writeFileSync(filePath, "original\n");
    api.roots = [root(0, "workspace", workspaceDir)];
    const doc = api.setDocument(filePath, "UNSAVED original\n", { version: 5, isDirty: true });
    const handlers = createEditorHandlers(api);

    await expectBridgeError(
      call(handlers, "editor.editFile", {
        path: "notes.txt",
        expectedVersion: 4,
        edits: [{ startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 1, text: "x" }],
      }),
      "conflict",
      /expected version 4, current version 5/,
    );
    assert.equal(api.applyEditsCalls.length, 0);
    assert.equal(api.docs.get(path.resolve(filePath))?.text, doc.text);

    await expectBridgeError(
      call(handlers, "editor.editFile", {
        path: "notes.txt",
        expectedVersion: 5,
        edits: [{ startLine: 9, startCharacter: 0, endLine: 9, endCharacter: 1, text: "x" }],
      }),
      "invalid_params",
      /outside the document/,
    );
    await expectBridgeError(
      call(handlers, "editor.editFile", {
        path: "notes.txt",
        expectedVersion: 5,
        edits: [{ startLine: 0, startCharacter: 5, endLine: 0, endCharacter: 2, text: "x" }],
      }),
      "invalid_params",
      /must not come after/,
    );
    await expectBridgeError(
      call(handlers, "editor.editFile", {
        path: "notes.txt",
        expectedVersion: 5,
        edits: [
          { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 5, text: "a" },
          { startLine: 0, startCharacter: 4, endLine: 0, endCharacter: 8, text: "b" },
        ],
      }),
      "invalid_params",
      /must not overlap/,
    );
    await expectBridgeError(
      call(handlers, "editor.editFile", {
        path: "notes.txt",
        expectedVersion: 5,
        edits: [],
      }),
      "invalid_params",
      /non-empty array/,
    );
    assert.equal(api.applyEditsCalls.length, 0);
    assert.equal(api.docs.get(path.resolve(filePath))?.text, doc.text);

    await expectBridgeError(
      call(handlers, "editor.editFile", {
        path: outsideFile,
        expectedVersion: 1,
        edits: [{ startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 1, text: "x" }],
      }),
      "outside_workspace",
    );
    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "../outside.txt" }),
      "outside_workspace",
    );
    await expectBridgeError(
      call(handlers, "editor.openFile", { path: "../outside.txt" }),
      "outside_workspace",
    );
    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "." }),
      "invalid_params",
      /not a file/,
    );
  });

  it("rejects symlinks that resolve outside the workspace root", async () => {
    const api = new FakeEditorApi();
    const baseDir = makeTempDir("omp-editor-symlink-");
    const workspaceDir = path.join(baseDir, "workspace");
    fs.mkdirSync(workspaceDir);
    const outsideFile = path.join(baseDir, "outside.txt");
    fs.writeFileSync(outsideFile, "secret\n");
    const linkPath = path.join(workspaceDir, "escape.txt");
    let linked = false;
    try {
      fs.symlinkSync(outsideFile, linkPath, "file");
      linked = true;
    } catch {
      linked = false;
    }
    if (!linked) {
      return;
    }
    api.roots = [root(0, "workspace", workspaceDir)];
    const handlers = createEditorHandlers(api);

    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "escape.txt" }),
      "outside_workspace",
    );
    const tree = (await call(handlers, "editor.getWorkspaceTree", {
      maxDepth: 2,
    })) as { entries: Array<{ name: string }> };
    assert.equal(
      tree.entries.some((entry) => entry.name === "escape.txt"),
      false,
    );
  });

  it("allows empty replacement text to delete a range", async () => {
    const api = new FakeEditorApi();
    const workspaceDir = makeTempDir("omp-editor-delete-");
    api.roots = [root(0, "workspace", workspaceDir)];
    const filePath = path.join(workspaceDir, "notes.txt");
    fs.writeFileSync(filePath, "abcdef\n");
    api.setDocument(filePath, "abcdef\n", { version: 2 });
    const handlers = createEditorHandlers(api);

    const edited = (await call(handlers, "editor.editFile", {
      path: "notes.txt",
      expectedVersion: 2,
      edits: [{ startLine: 0, startCharacter: 1, endLine: 0, endCharacter: 4, text: "" }],
    })) as { applied: number; version: number };

    assert.equal(edited.applied, 1);
    assert.equal(edited.version, 3);
    assert.equal(api.docs.get(path.resolve(filePath))?.text, "aef\n");
  });

  it("serializes concurrent edits to the same file", async () => {
    const api = new DelayedEditApi();
    const workspaceDir = makeTempDir("omp-editor-concurrent-");
    api.roots = [root(0, "workspace", workspaceDir)];
    const filePath = path.join(workspaceDir, "notes.txt");
    fs.writeFileSync(filePath, "original\n");
    api.setDocument(filePath, "original\n", { version: 1 });
    const handlers = createEditorHandlers(api);

    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    api.editStarted = () => startedResolve?.();

    const edit = () =>
      call(handlers, "editor.editFile", {
        path: "notes.txt",
        expectedVersion: 1,
        edits: [{ startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 8, text: "changed" }],
      });

    const first = edit();
    await started;
    const second = edit();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(api.openDocumentCalls.length, 1);
    assert.ok(api.releaseEdit);
    api.releaseEdit();

    const firstResult = (await first) as { version: number };
    assert.equal(firstResult.version, 2);
    await expectBridgeError(second, "conflict", /expected version 1, current version 2/);
    assert.equal(api.openDocumentCalls.length, 2);
  });

  it("reports truncation when a directory's children are omitted", async () => {
    const api = new FakeEditorApi();
    const workspaceDir = makeTempDir("omp-editor-truncate-");
    fs.mkdirSync(path.join(workspaceDir, "nested"));
    fs.writeFileSync(path.join(workspaceDir, "nested", "child.txt"), "x");
    api.roots = [root(0, "workspace", workspaceDir)];
    const handlers = createEditorHandlers(api);

    const tree = (await call(handlers, "editor.getWorkspaceTree", {
      maxEntries: 1,
    })) as { entries: Array<{ relativePath: string }>; truncated: boolean };

    assert.deepEqual(
      tree.entries.map((entry) => entry.relativePath),
      ["nested"],
    );
    assert.equal(tree.truncated, true);
  });

  it("confines root-scoped paths to the selected workspace root", async () => {
    const api = new FakeEditorApi();
    const rootA = makeTempDir("omp-editor-root-a-");
    const rootB = makeTempDir("omp-editor-root-b-");
    fs.writeFileSync(path.join(rootA, "shared.txt"), "root A\n");
    fs.writeFileSync(path.join(rootB, "shared.txt"), "root B\n");
    fs.writeFileSync(path.join(rootB, "only-b.txt"), "only B\n");
    const missingRoot = path.join(makeTempDir("omp-editor-root-missing-"), "gone");
    api.roots = [
      root(0, "a", rootA),
      root(1, "b", rootB),
      root(2, "missing", missingRoot),
    ];
    const handlers = createEditorHandlers(api);

    const selected = (await call(handlers, "editor.readFile", {
      path: "only-b.txt",
      root: 1,
    })) as { text: string; root: number };
    assert.equal(selected.root, 1);
    assert.equal(selected.text, "only B\n");

    await expectBridgeError(
      call(handlers, "editor.readFile", {
        path: path.join(rootB, "only-b.txt"),
        root: 0,
      }),
      "outside_workspace",
    );

    const firstMatch = (await call(handlers, "editor.readFile", {
      path: "shared.txt",
    })) as { text: string; root: number };
    assert.equal(firstMatch.root, 0);
    assert.equal(firstMatch.text, "root A\n");

    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "anything.txt", root: 2 }),
      "not_found",
      /Workspace root is not available/,
    );
    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "only-b.txt", root: 9 }),
      "invalid_params",
      /does not exist/,
    );
    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "" }),
      "invalid_params",
    );
    await expectBridgeError(
      call(handlers, "editor.readFile", { path: "bad\0name" }),
      "invalid_params",
      /NUL/,
    );
  });
});
