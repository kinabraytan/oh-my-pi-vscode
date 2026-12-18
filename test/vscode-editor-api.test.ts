import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BridgeError } from "../src/bridge/protocol";
import { createVscodeEditorApi, type VscodeEditorHost } from "../src/bridge/vscodeEditorApi";

class FakeUri {
  constructor(readonly fsPath: string) {}

  toString(): string {
    return `file:///${this.fsPath.replace(/\\/g, "/")}`;
  }
}

class FakePosition {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

class FakeRange {
  constructor(
    readonly start: FakePosition,
    readonly end: FakePosition,
  ) {}
}

class FakeSelection {
  constructor(
    readonly anchor: FakePosition,
    readonly active: FakePosition,
  ) {}

  get start(): FakePosition {
    return this.anchor;
  }

  get end(): FakePosition {
    return this.active;
  }

  get isEmpty(): boolean {
    return this.anchor.line === this.active.line && this.anchor.character === this.active.character;
  }
}

class FakeDocument {
  uri: FakeUri;
  languageId = "plaintext";
  isDirty = false;
  isUntitled = false;
  version = 1;
  getTextCalls = 0;

  constructor(
    readonly fsPath: string,
    public text: string,
  ) {
    this.uri = new FakeUri(fsPath);
  }

  get lineCount(): number {
    return this.text.split(/\r\n|\r|\n/).length;
  }

  lineAt(line: number): { text: string; lineNumber: number } {
    const lines = this.text.split(/\r\n|\r|\n/);
    return { text: lines[line] ?? "", lineNumber: line };
  }

  getText(range?: unknown): string {
    this.getTextCalls += 1;
    if (!range) {
      return this.text;
    }
    const { start, end } = range as {
      start: { line: number; character: number };
      end: { line: number; character: number };
    };
    const lines = this.text.split(/\r\n|\r|\n/);
    if (start.line === end.line) {
      return (lines[start.line] ?? "").slice(start.character, end.character);
    }
    const parts: string[] = [];
    for (let line = start.line; line <= end.line; line += 1) {
      const text = lines[line] ?? "";
      if (line === start.line) {
        parts.push(text.slice(start.character));
      } else if (line === end.line) {
        parts.push(text.slice(0, end.character));
      } else {
        parts.push(text);
      }
    }
    return parts.join("\n");
  }
}

class FakeWorkspaceEdit {
  replaces: Array<{ uri: FakeUri; range: FakeRange; newText: string }> = [];

  replace(uri: FakeUri, range: FakeRange, newText: string): void {
    this.replaces.push({ uri, range, newText });
  }
}

class FakeTabInputText {
  constructor(readonly uri: FakeUri) {}
}

type FakeEditor = { document: FakeDocument; selection: FakeSelection };

type ShowCall = {
  doc: FakeDocument;
  options:
    | { preserveFocus?: boolean; preview?: boolean; selection?: FakeSelection }
    | undefined;
};

function createHost(
  options: {
    folders?: unknown[];
    tabs?: Array<{ input: unknown }>;
    openFailures?: string[];
    applyResult?: boolean;
    showError?: Error;
  } = {},
) {
  const state = {
    documents: [] as FakeDocument[],
    activeEditor: undefined as FakeEditor | undefined,
    visibleTextEditors: [] as Array<{ document: FakeDocument }>,
    opened: [] as string[],
    showCalls: [] as ShowCall[],
    applyCalls: [] as FakeWorkspaceEdit[],
    reveals: [] as Array<{ range: unknown; revealType: unknown }>,
  };
  const openFailures = new Set(options.openFailures ?? []);
  const applyResult = options.applyResult ?? true;

  const host = {
    workspace: {
      workspaceFolders: (options.folders ?? []) as never,
      get textDocuments() {
        return state.documents as never;
      },
      async openTextDocument(uri: FakeUri) {
        state.opened.push(uri.fsPath);
        if (openFailures.has(uri.fsPath)) {
          throw new Error("cannot open");
        }
        const existing = state.documents.find((doc) => doc.uri.fsPath === uri.fsPath);
        if (existing) {
          return existing as never;
        }
        const doc = new FakeDocument(uri.fsPath, "");
        state.documents.push(doc);
        return doc as never;
      },
      async applyEdit(edit: FakeWorkspaceEdit) {
        state.applyCalls.push(edit);
        return applyResult;
      },
    },
    window: {
      get activeTextEditor() {
        return state.activeEditor as never;
      },
      get visibleTextEditors() {
        return state.visibleTextEditors as never;
      },
      get tabGroups() {
        return { all: [{ tabs: options.tabs ?? [] }] } as never;
      },
      async showTextDocument(doc: FakeDocument, showOptions?: unknown) {
        state.showCalls.push({ doc, options: showOptions as ShowCall["options"] });
        if (options.showError) {
          throw options.showError;
        }
        return {
          revealRange(range: unknown, revealType: unknown) {
            state.reveals.push({ range, revealType });
          },
        } as never;
      },
    },
    TabInputText: FakeTabInputText as never,
    Uri: { file: (fsPath: string) => new FakeUri(fsPath) as never },
    Position: FakePosition as never,
    Range: FakeRange as never,
    Selection: FakeSelection as never,
    WorkspaceEdit: FakeWorkspaceEdit as never,
    TextEditorRevealType: { InCenter: 2 } as never,
  } as unknown as VscodeEditorHost;

  return { host, state };
}

describe("createVscodeEditorApi", () => {
  it("maps workspace folders and reads active editor content only when needed", () => {
    const { host, state } = createHost({
      folders: [
        { index: 3, name: "beta", uri: new FakeUri("/ws/beta") },
        { name: "alpha", uri: new FakeUri("/ws/alpha") },
      ],
    });
    const api = createVscodeEditorApi(host);

    assert.deepEqual(api.workspaceRoots(), [
      { index: 3, name: "beta", path: "/ws/beta" },
      { index: 1, name: "alpha", path: "/ws/alpha" },
    ]);
    assert.equal(api.activeEditor(), undefined);

    const doc = new FakeDocument("/ws/alpha/a.ts", "hello\nworld");
    state.activeEditor = {
      document: doc,
      selection: new FakeSelection(new FakePosition(0, 0), new FakePosition(0, 0)),
    };
    const withoutText = api.activeEditor(false);
    assert.equal(withoutText?.document.text, "");
    assert.equal(withoutText?.selection.text, "");
    assert.equal(withoutText?.selection.isEmpty, true);
    assert.equal(doc.getTextCalls, 0);

    state.activeEditor = {
      document: doc,
      selection: new FakeSelection(new FakePosition(0, 0), new FakePosition(0, 5)),
    };
    const withSelection = api.activeEditor(false);
    assert.equal(withSelection?.selection.text, "hello");
    assert.equal(withSelection?.selection.isEmpty, false);
    assert.equal(withSelection?.document.text, "");
    assert.equal(doc.getTextCalls, 1);

    const full = api.activeEditor();
    assert.equal(full?.document.text, "hello\nworld");
    assert.equal(full?.selection.text, "hello");
    assert.equal(doc.getTextCalls, 3);
  });

  it("enumerates open editors from tabs with dedupe, skips failures, and falls back", async () => {
    const { host, state } = createHost({
      tabs: [
        { input: new FakeTabInputText(new FakeUri("/ws/a.ts")) },
        { input: { notText: true } },
        { input: new FakeTabInputText(new FakeUri("/ws/a.ts")) },
        { input: new FakeTabInputText(new FakeUri("/ws/b.ts")) },
        { input: new FakeTabInputText(new FakeUri("/ws/missing.ts")) },
      ],
      openFailures: ["/ws/missing.ts"],
    });
    const existingB = new FakeDocument("/ws/b.ts", "b");
    existingB.version = 4;
    state.documents.push(existingB);
    const api = createVscodeEditorApi(host);

    const editors = await api.openEditors();
    assert.deepEqual(
      editors.map((editor) => editor.fsPath),
      ["/ws/a.ts", "/ws/b.ts"],
    );
    assert.equal(editors[1].version, 4);
    assert.deepEqual(state.opened, ["/ws/a.ts", "/ws/missing.ts"]);

    const fallback = createHost({ tabs: [{ input: { notText: true } }] });
    fallback.state.documents.push(new FakeDocument("/ws/only.ts", "x"));
    const fallbackApi = createVscodeEditorApi(fallback.host);
    const fallbackEditors = await fallbackApi.openEditors();
    assert.deepEqual(
      fallbackEditors.map((editor) => editor.fsPath),
      ["/ws/only.ts"],
    );
    assert.deepEqual(fallback.state.opened, []);
  });

  it("opens documents and reveals clamped positions with selection", async () => {
    const { host, state } = createHost();
    const doc = new FakeDocument("/ws/notes.txt", "abc\ndefgh");
    doc.version = 2;
    state.documents.push(doc);
    const api = createVscodeEditorApi(host);

    const snapshot = await api.openDocument("/ws/notes.txt");
    assert.equal(snapshot.text, "abc\ndefgh");
    assert.equal(snapshot.version, 2);

    await api.showDocument("/ws/notes.txt", { preserveFocus: true, line: 99, column: 99 });
    assert.equal(state.showCalls.length, 1);
    assert.equal(state.showCalls[0].options?.preserveFocus, true);
    assert.equal(state.showCalls[0].options?.preview, false);
    const shownSelection = state.showCalls[0].options?.selection;
    assert.ok(shownSelection);
    assert.deepEqual(shownSelection.start, new FakePosition(1, 5));
    assert.deepEqual(shownSelection.end, new FakePosition(1, 5));
    assert.equal(state.reveals.length, 1);
    assert.equal(state.reveals[0].revealType, 2);

    await api.showDocument("/ws/notes.txt", { line: 0, column: 0 });
    const clamped = state.showCalls[1].options?.selection;
    assert.ok(clamped);
    assert.deepEqual(clamped.start, new FakePosition(0, 0));
    assert.equal(state.showCalls[1].options?.preserveFocus, false);

    await api.showDocument("/ws/notes.txt");
    assert.equal(state.showCalls[2].options?.selection, undefined);
    assert.equal(state.reveals.length, 2);
  });

  it("applies edits with version checks, range replacement, and background reveal", async () => {
    const { host, state } = createHost();
    const doc = new FakeDocument("/ws/file.ts", "0123456789\ndone");
    doc.version = 5;
    doc.isDirty = true;
    state.documents.push(doc);
    const api = createVscodeEditorApi(host);

    await assert.rejects(
      api.applyEdits("/ws/file.ts", 4, [
        { start: { line: 0, character: 0 }, end: { line: 0, character: 1 }, newText: "x" },
      ]),
      (err: unknown) => err instanceof BridgeError && err.code === "conflict",
    );
    assert.equal(state.applyCalls.length, 0);

    const result = await api.applyEdits("/ws/file.ts", 5, [
      { start: { line: 0, character: 2 }, end: { line: 0, character: 4 }, newText: "AB" },
      { start: { line: 0, character: 6 }, end: { line: 0, character: 8 }, newText: "" },
    ]);
    assert.equal(result.version, 5);
    assert.equal(result.isDirty, true);
    assert.equal(result.lineCount, 2);
    assert.equal(state.applyCalls.length, 1);
    const edit = state.applyCalls[0];
    assert.equal(edit.replaces.length, 2);
    assert.deepEqual(
      edit.replaces[0].range,
      new FakeRange(new FakePosition(0, 2), new FakePosition(0, 4)),
    );
    assert.equal(edit.replaces[0].newText, "AB");
    assert.equal(edit.replaces[1].newText, "");
    assert.deepEqual(edit.replaces[0].uri, new FakeUri("/ws/file.ts"));
    assert.equal(state.showCalls.length, 1);
    assert.equal(state.showCalls[0].options?.preserveFocus, true);
    assert.equal(state.showCalls[0].options?.preview, false);
    assert.equal(state.showCalls[0].doc, doc);

    state.showCalls.length = 0;
    state.visibleTextEditors.push({ document: doc });
    await api.applyEdits("/ws/file.ts", 5, [
      { start: { line: 1, character: 0 }, end: { line: 1, character: 0 }, newText: "!" },
    ]);
    assert.equal(state.showCalls.length, 0);
  });

  it("maps rejected edits to internal errors and ignores reveal failures", async () => {
    const rejected = createHost({ applyResult: false });
    rejected.state.documents.push(new FakeDocument("/ws/file.ts", "abc"));
    const rejectedApi = createVscodeEditorApi(rejected.host);
    await assert.rejects(
      rejectedApi.applyEdits("/ws/file.ts", 1, [
        { start: { line: 0, character: 0 }, end: { line: 0, character: 1 }, newText: "z" },
      ]),
      (err: unknown) =>
        err instanceof BridgeError &&
        err.code === "internal_error" &&
        /rejected the edit/.test(err.message),
    );

    const revealFails = createHost({ showError: new Error("boom") });
    revealFails.state.documents.push(new FakeDocument("/ws/file.ts", "abc"));
    const revealApi = createVscodeEditorApi(revealFails.host);
    const result = await revealApi.applyEdits("/ws/file.ts", 1, [
      { start: { line: 0, character: 0 }, end: { line: 0, character: 1 }, newText: "z" },
    ]);
    assert.equal(result.version, 1);
    assert.equal(revealFails.state.showCalls.length, 1);
  });
});
