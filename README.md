# Oh My Pi for VS Code

Embedded terminal panel for [Oh My Pi](https://github.com/can1357/oh-my-pi). Runs `omp` in a dedicated sidebar terminal powered by xterm.js and a real pseudo-terminal (PTY).

This extension does **not** use VS Code's built-in terminal panel. It renders its own terminal inside a webview.

## Preview

**Embedded sidebar terminal running omp**

![Terminal panel](docs/images/panel.png)

**Send line of code from the editor**

![Send Selection to omp](docs/images/send-line.png)

## Requirements

- VS Code 1.85+ (desktop — macOS, Linux, or Windows)
- `omp` installed and available, or configured via settings
- Not supported in VS Code for the Web

## Usage

### Opening the terminal

Any of these opens the panel:

- Click the **Oh My Pi** icon in the activity bar
- Run **Oh My Pi for VS Code: Open Terminal** from the Command Palette
- Press **Cmd+Shift+Alt+I** (macOS) / **Ctrl+Shift+Alt+I** (Windows/Linux)

`omp` launches as soon as the panel opens. To restart it manually, click the toolbar button or run **Restart Terminal** from the Command Palette. If `omp` exits on its own, just press any key to relaunch it.

### Inside the terminal

| Action | Shortcut |
|--------|----------|
| Paste | Cmd/Ctrl+V or middle-click |
| Find | Cmd/Ctrl+F (or the search toolbar button) |
| New line in the `omp` composer | Shift+Enter |

The find bar supports case-sensitive, whole-word, and regex matching with a live result counter. Press **Enter** / **Shift+Enter** to jump to the next / previous match, and **Esc** to close.

**Clickable links** — URLs open in your external browser. File paths — with an optional `:line` or `:line:col` suffix — open directly in the editor.

### Sending code from the editor

Available from the editor's right-click menu or the Command Palette:

| Command | What it sends |
|---------|---------------|
| **Send Line(s) to omp** | A workspace-relative line reference like `path/to/file.ts:20` (single line) or `path/to/file.ts:20-25` (selection range), then Enter. |
| **Send Selection to omp** | The exact selected text — or the active line if nothing is selected. |
| **Send File Path to omp** | The workspace-relative file path, then Enter. |

### Agent integration (editor and browser tools)

When the panel starts `omp`, the extension also starts a private loopback bridge for that VS Code window and loads a bundled omp extension with `--extension <extension>/dist/omp-ide-bridge.mjs`. The child process receives a fresh endpoint and bearer token through its environment (`OMP_IDE_BRIDGE_URL` and `OMP_IDE_BRIDGE_TOKEN`) — never through command arguments, files, logs, or terminal output. No manual omp configuration is required.

From the existing sidebar session, omp can call these tools:

| Tool | Purpose | Approval tier |
|------|---------|---------------|
| `vscode_get_active_editor` | Active editor path, root, selection, version, and in-memory text (including unsaved changes) | read |
| `vscode_list_open_editors` | Open text editors with dirty state, version, and active marker | read |
| `vscode_get_workspace_tree` | Workspace folders (multi-root aware) and a bounded file tree | read |
| `vscode_read_file` | Read a workspace file from VS Code's in-memory document state | read |
| `vscode_open_file` | Open a workspace file in VS Code without discarding unsaved changes | write |
| `vscode_edit_file` | Apply range edits through VS Code using a document-version precondition | write |
| `vscode_open_browser_page`, `vscode_read_page`, `vscode_screenshot_page`, `vscode_navigate_page`, `vscode_click_element`, `vscode_drag_element`, `vscode_hover_element`, `vscode_type_in_page`, `vscode_run_playwright_code`, `vscode_handle_dialog`, `vscode_list_browser_pages` | Inspect and interact with the VS Code integrated browser using its built-in agent tools | read / write |

Behavior and permissions:

- **Approvals** — read tools use omp's `read` approval tier and write tools use omp's `write` tier, so omp's existing tool-approval settings still apply.
- **Edits** — `vscode_edit_file` requires the document version returned by a prior read. If the document changed since then, or a range is invalid or overlapping, the edit is rejected without touching the document. Edits modify VS Code's in-memory document and are not saved automatically; unrelated unsaved content is preserved.
- **Workspace confinement** — file operations resolve paths (including symlinks) and reject anything outside the workspace roots.
- **Browser sharing** — browser tools are discovered from VS Code's `vscode.lm` tool API and invoked through it, so VS Code's page-sharing, consent, navigation, and revocation controls are preserved. Screenshots stay image content parts. An unshared page cannot be read without the user sharing it.
- **Session isolation** — the bridge binds to `127.0.0.1` on an ephemeral port. Each omp process gets its own bearer token; restarting the terminal rotates credentials, closing the panel or restarting the session invalidates the old channel, and disposing the extension closes the server. Requests with missing/wrong credentials, browser-origin/cross-site headers, or malformed bodies are rejected before any action runs. Same-user processes that can read the child process environment are within the local trust boundary.
- **Wrapper executables** — if `ohMyPi.executablePath` points at a wrapper script, the wrapper must forward all arguments (including `--extension`). If the omp session does not load the integration extension, the panel shows a warning after startup instead of modifying your configuration.

Supported VS Code versions:

- **Editor and workspace tools** — VS Code 1.85+ (the extension's existing minimum).
- **Integrated browser tools** — require VS Code 1.110+ with the built-in agent browser tools enabled (validated against VS Code 1.151). On older hosts or when browser tools are disabled, browser tool calls return a clear unavailable error and editor/workspace tools continue to work.

Limitations:

- Desktop VS Code only; the extension is not supported in VS Code for the Web.
- Editor tools cover text documents. `vscode_edit_file` does not save files; use VS Code's normal save flow or omp's own file tools when a save is required.
- Browser capabilities, available page actions, and prompts are owned by VS Code's integrated browser tool implementation.

Uninstall behavior:

- Removing or disabling the extension stops the bridge and removes the bundled agent tools. The extension writes no project files or user configuration. A terminal already running keeps working, but its tool calls will report that the bridge is unreachable until the terminal is restarted; closing VS Code stops the loopback server.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `ohMyPi.executablePath` | `omp` | Command to run. Use a full path if `omp` is not on VS Code's PATH. Shell arguments are supported (e.g. `omp --flag`). |
| `ohMyPi.profile` | *(empty)* | OMP profile to run (e.g. `work`). Set it per workspace in `.vscode/settings.json` so each repo can use its own agent profile. A `--profile` flag in `ohMyPi.executablePath` takes precedence. |
| `ohMyPi.autoStart` | `false` | Open the panel automatically when VS Code starts. |
| `ohMyPi.workingDirectory` | workspace / home | Working directory passed to `omp`. Invalid paths fall back to home. |

Font size and family follow `terminal.integrated.fontSize` and `terminal.integrated.fontFamily`.

Terminal colors (background, foreground, cursor, selection, and all 16 ANSI colors) are read from your active VS Code theme via `--vscode-terminal-*` CSS variables — they update automatically when you switch themes.

Changing `executablePath`, `profile`, or `workingDirectory` restarts the terminal automatically.

### Per-workspace profile

Pin an OMP profile for a specific repository with workspace settings:

```json
{ "ohMyPi.profile": "work" }
```

The value is passed to `omp` as the `OMP_PROFILE` environment variable, so it also works with wrapper executables. An explicit `--profile` flag in `ohMyPi.executablePath` wins over this setting; when empty, the inherited environment is used unchanged.

## Troubleshooting

**`omp` not found**

Set the full path in settings:

```json
{
  "ohMyPi.executablePath": "/Users/you/.bun/bin/omp"
}
```

On macOS/Linux, `omp` runs via a login shell (`$SHELL -l -c`) so your shell profile PATH is loaded. On Windows it launches through PowerShell 7 (`pwsh`), falling back to Windows PowerShell, then `cmd.exe`.

**Blank panel**

Reinstall the extension or run `npm install && npm run build` when developing. xterm assets ship inside the VSIX under `node_modules/@xterm/`.

## Development

```bash
npm install
npm run build      # production build
npm run watch      # watch mode
npm run typecheck  # TypeScript check
npm test           # unit tests
npm run package    # create .vsix for the current platform
npm run package:all # create one .vsix per platform (macOS/Linux/Windows × x64/arm64)
```

Press **F5** in VS Code to launch an Extension Development Host.

## Architecture

```
Activity Bar → Webview (xterm.js + WebGL) ↔ Extension Host ↔ @lydell/node-pty → omp
                                                  ↕ loopback HTTP bridge (per-window bearer token)
                                        VS Code workspace/editor APIs and vscode.lm browser tools
```

## License

MIT
