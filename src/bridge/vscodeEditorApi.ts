import type * as vscode from "vscode";

import {
  staleVersionError,
  type ActiveEditorSnapshot,
  type AppliedEditResult,
  type DocumentSnapshot,
  type DocumentSummary,
  type EditSpec,
  type EditorApi,
  type EditorOpenOptions,
  type SelectionSnapshot,
} from "./editorService";
import { BridgeError } from "./protocol";
import type { WorkspaceRoot } from "./workspacePaths";

export type VscodeEditorHost = {
  workspace: {
    readonly workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined;
    readonly textDocuments: readonly vscode.TextDocument[];
    openTextDocument(uri: vscode.Uri): Thenable<vscode.TextDocument>;
    applyEdit(edit: vscode.WorkspaceEdit): Thenable<boolean>;
  };
  window: {
    readonly activeTextEditor: vscode.TextEditor | undefined;
    readonly visibleTextEditors: readonly vscode.TextEditor[];
    readonly tabGroups?: { readonly all?: readonly vscode.TabGroup[] } | undefined;
    showTextDocument(
      document: vscode.TextDocument,
      options?: vscode.TextDocumentShowOptions,
    ): Thenable<vscode.TextEditor>;
  };
  TabInputText: typeof vscode.TabInputText;
  Uri: { file(path: string): vscode.Uri };
  Position: new (line: number, character: number) => vscode.Position;
  Range: new (start: vscode.Position, end: vscode.Position) => vscode.Range;
  Selection: new (anchor: vscode.Position, active: vscode.Position) => vscode.Selection;
  WorkspaceEdit: new () => vscode.WorkspaceEdit;
  TextEditorRevealType: { InCenter: vscode.TextEditorRevealType };
};

function documentSummary(doc: vscode.TextDocument): DocumentSummary {
  return {
    uri: doc.uri.toString(),
    fsPath: doc.uri.fsPath,
    languageId: doc.languageId,
    isDirty: doc.isDirty,
    isUntitled: doc.isUntitled,
    version: doc.version,
    lineCount: doc.lineCount,
  };
}

function documentSnapshot(doc: vscode.TextDocument, includeText = true): DocumentSnapshot {
  return {
    ...documentSummary(doc),
    text: includeText ? doc.getText() : "",
  };
}

function selectionSnapshot(doc: vscode.TextDocument, selection: vscode.Selection): SelectionSnapshot {
  return {
    start: { line: selection.start.line, character: selection.start.character },
    end: { line: selection.end.line, character: selection.end.character },
    text: selection.isEmpty ? "" : doc.getText(selection),
    isEmpty: selection.isEmpty,
  };
}

function clampPosition(
  host: VscodeEditorHost,
  doc: vscode.TextDocument,
  line: number,
  column: number,
): vscode.Position {
  const targetLine = Math.max(0, Math.min(line - 1, doc.lineCount - 1));
  const lineText = doc.lineAt(targetLine).text;
  const targetCharacter = Math.max(0, Math.min(column - 1, lineText.length));
  return new host.Position(targetLine, targetCharacter);
}

export function createVscodeEditorApi(host: VscodeEditorHost): EditorApi {
  return {
    workspaceRoots(): WorkspaceRoot[] {
      const folders = host.workspace.workspaceFolders ?? [];
      return folders.map((folder, position) => ({
        index: typeof folder.index === "number" ? folder.index : position,
        name: folder.name,
        path: folder.uri.fsPath,
      }));
    },

    activeEditor(includeText = true): ActiveEditorSnapshot | undefined {
      const editor = host.window.activeTextEditor;
      if (!editor) {
        return undefined;
      }
      const doc = editor.document;
      return {
        document: documentSnapshot(doc, includeText),
        selection: selectionSnapshot(doc, editor.selection),
      };
    },

    async openEditors(): Promise<DocumentSummary[]> {
      const summaries = new Map<string, DocumentSummary>();
      const openDocuments = new Map(
        host.workspace.textDocuments.map((doc) => [doc.uri.toString(), doc]),
      );
      const tabs = host.window.tabGroups?.all?.flatMap((group) => group.tabs) ?? [];

      if (tabs.length > 0) {
        const keys: string[] = [];
        const uriByKey = new Map<string, vscode.Uri>();
        for (const tab of tabs) {
          if (!(tab.input instanceof host.TabInputText)) {
            continue;
          }
          const uri = tab.input.uri;
          const key = uri.toString();
          if (uriByKey.has(key)) {
            continue;
          }
          uriByKey.set(key, uri);
          keys.push(key);
        }
        const opened = await Promise.all(
          keys.map(async (key) => {
            const existing = openDocuments.get(key);
            if (existing) {
              return existing;
            }
            try {
              return await host.workspace.openTextDocument(uriByKey.get(key)!);
            } catch {
              return undefined;
            }
          }),
        );
        for (let index = 0; index < keys.length; index += 1) {
          const doc = opened[index];
          if (doc) {
            summaries.set(keys[index], documentSummary(doc));
          }
        }
      }

      if (summaries.size === 0) {
        for (const doc of host.workspace.textDocuments) {
          summaries.set(doc.uri.toString(), documentSummary(doc));
        }
      }

      return [...summaries.values()];
    },

    async openDocument(fsPath: string): Promise<DocumentSnapshot> {
      const doc = await host.workspace.openTextDocument(host.Uri.file(fsPath));
      return documentSnapshot(doc);
    },

    async showDocument(fsPath: string, options?: EditorOpenOptions): Promise<void> {
      const doc = await host.workspace.openTextDocument(host.Uri.file(fsPath));
      const position =
        options?.line !== undefined
          ? clampPosition(host, doc, options.line, options.column ?? 1)
          : undefined;
      const selection = position ? new host.Selection(position, position) : undefined;
      const editor = await host.window.showTextDocument(doc, {
        preserveFocus: options?.preserveFocus ?? false,
        preview: false,
        selection,
      });
      if (selection) {
        editor.revealRange(selection, host.TextEditorRevealType.InCenter);
      }
    },

    async applyEdits(
      fsPath: string,
      expectedVersion: number,
      edits: EditSpec[],
    ): Promise<AppliedEditResult> {
      const doc = await host.workspace.openTextDocument(host.Uri.file(fsPath));
      if (doc.version !== expectedVersion) {
        throw staleVersionError(expectedVersion, doc.version);
      }
      const workspaceEdit = new host.WorkspaceEdit();
      for (const edit of edits) {
        workspaceEdit.replace(
          doc.uri,
          new host.Range(
            new host.Position(edit.start.line, edit.start.character),
            new host.Position(edit.end.line, edit.end.character),
          ),
          edit.newText,
        );
      }
      const applied = await host.workspace.applyEdit(workspaceEdit);
      if (!applied) {
        throw new BridgeError("internal_error", "VS Code rejected the edit.");
      }
      const docUri = doc.uri.toString();
      const visible = host.window.visibleTextEditors.some(
        (editor) => editor.document.uri.toString() === docUri,
      );
      if (!visible) {
        try {
          await host.window.showTextDocument(doc, { preview: false, preserveFocus: true });
        } catch {}
      }
      return {
        version: doc.version,
        isDirty: doc.isDirty,
        lineCount: doc.lineCount,
      };
    },
  };
}
