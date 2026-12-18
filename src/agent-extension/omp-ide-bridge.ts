import * as http from "node:http";

import type { BrowserToolName } from "../bridge/browserService";
import {
  BRIDGE_ENV_TOKEN,
  BRIDGE_ENV_URL,
  BRIDGE_METHOD_HELLO,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_REQUEST_PATH,
  EMPTY_CONTENT_TEXT,
  isRecord,
} from "../bridge/protocol";

type Schema = {
  optional(): Schema;
  describe(text: string): Schema;
  passthrough?(): Schema;
};

type SchemaBuilder = {
  object(shape: Record<string, Schema>): Schema;
  string(): Schema;
  number(): Schema;
  boolean(): Schema;
  array(item: Schema): Schema;
  enum(values: readonly string[]): Schema;
  literal(value: unknown): Schema;
  union(items: Schema[]): Schema;
  record(key: Schema, value: Schema): Schema;
  any(): Schema;
  unknown(): Schema;
  null(): Schema;
};

type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

type ToolResult = {
  content: ToolContent[];
  details?: unknown;
};

type ToolSpec = {
  name: string;
  label: string;
  description: string;
  parameters: Schema;
  approval?: "read" | "write" | "exec";
  loadMode?: "essential" | "discoverable";
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<ToolResult>;
};

type PiLike = {
  zod: SchemaBuilder;
  registerTool(tool: ToolSpec): void;
  on(
    event: "session_start",
    handler: (event: unknown, ctx: unknown) => Promise<void> | void,
  ): void;
};

type BridgeToolDefinition = {
  name: string;
  label: string;
  description: string;
  approval: "read" | "write";
  parameters: Schema;
};

const BRIDGE_MISSING_MESSAGE =
  "The VS Code bridge is not connected to this omp session. Open or restart the Oh My Pi terminal panel in VS Code.";

function bridgeConfig(): { endpoint: string; token: string } | undefined {
  const endpoint = process.env[BRIDGE_ENV_URL];
  const token = process.env[BRIDGE_ENV_TOKEN];
  if (!endpoint || !token) {
    return undefined;
  }
  return { endpoint, token };
}

function formatBridgeError(code: string, message: string): string {
  if (code === "unauthorized") {
    return "The VS Code bridge rejected this session's credentials. Restart the terminal from the Oh My Pi panel to reconnect.";
  }
  return message;
}

function callBridge(
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<unknown> {
  const config = bridgeConfig();
  if (!config) {
    return Promise.reject(new Error(BRIDGE_MISSING_MESSAGE));
  }

  let url: URL;
  try {
    url = new URL(config.endpoint);
  } catch {
    return Promise.reject(new Error("The VS Code bridge endpoint is invalid. Restart the terminal."));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(new Error("The VS Code bridge endpoint must use HTTP on loopback."));
  }
  const requestPath = `${url.pathname === "/" ? "" : url.pathname}${BRIDGE_REQUEST_PATH}`;
  const body = JSON.stringify({ method, params });

  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const controller = new AbortController();
    const timeoutSignal = timeoutMs !== undefined ? createTimeoutSignal(timeoutMs) : undefined;

    const forwardAbort = (): void => {
      controller.abort();
    };
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener("abort", forwardAbort, { once: true });
      }
    }
    if (timeoutSignal) {
      if (timeoutSignal.aborted) {
        controller.abort();
      } else {
        timeoutSignal.addEventListener("abort", forwardAbort, { once: true });
      }
    }

    const cleanup = (): void => {
      signal?.removeEventListener("abort", forwardAbort);
      timeoutSignal?.removeEventListener("abort", forwardAbort);
    };
    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      fn();
    };

    const req = http.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: requestPath,
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Authorization: `Bearer ${config.token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("error", (err: Error) => {
          finish(() => reject(new Error(`VS Code bridge response failed: ${err.message}`)));
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            finish(() =>
              reject(
                new Error(
                  `The VS Code bridge returned an invalid response (HTTP ${res.statusCode ?? 0}).`,
                ),
              ),
            );
            return;
          }
          if (isRecord(parsed) && parsed.ok === true) {
            finish(() => resolve(parsed.result));
            return;
          }
          const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
          const code = typeof error?.code === "string" ? error.code : "unknown";
          const message =
            typeof error?.message === "string"
              ? error.message
              : `The VS Code bridge request failed (HTTP ${res.statusCode ?? 0}).`;
          finish(() => reject(new Error(formatBridgeError(code, message))));
        });
      },
    );

    req.on("error", (err: Error) => {
      if (controller.signal.aborted) {
        finish(() =>
          reject(
            new Error(
              signal?.aborted
                ? "Canceled."
                : "The VS Code bridge request timed out.",
            ),
          ),
        );
      } else {
        finish(() =>
          reject(
            new Error(
              `Cannot reach the VS Code bridge (${err.message}). The VS Code window may have closed or the terminal restarted.`,
            ),
          ),
        );
      }
    });

    if (controller.signal.aborted) {
      finish(() =>
        reject(
          new Error(
            signal?.aborted ? "Canceled." : "The VS Code bridge request timed out.",
          ),
        ),
      );
      return;
    }

    req.write(body);
    req.end();
  });
}

function createTimeoutSignal(timeoutMs: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return controller.signal;
}

function toToolResult(result: unknown): ToolResult {
  if (isRecord(result) && Array.isArray(result.content)) {
    const content: ToolContent[] = [];
    for (const raw of result.content) {
      if (!isRecord(raw)) {
        continue;
      }
      if (raw.type === "text" && typeof raw.text === "string") {
        content.push({ type: "text", text: raw.text });
        continue;
      }
      if (
        raw.type === "image" &&
        typeof raw.data === "string" &&
        typeof raw.mimeType === "string"
      ) {
        content.push({ type: "image", data: raw.data, mimeType: raw.mimeType });
        continue;
      }
      content.push({ type: "text", text: JSON.stringify(raw) });
    }
    if (content.length === 0) {
      content.push({ type: "text", text: EMPTY_CONTENT_TEXT });
    }
    return {
      content,
      ...(result.details !== undefined ? { details: result.details } : {}),
    };
  }
  return {
    content: [
      {
        type: "text",
        text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
      },
    ],
  };
}

const EDITOR_REQUEST_TIMEOUT_MS = 60_000;

async function invokeBridge(
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs?: number,
): Promise<ToolResult> {
  const result = await callBridge(method, params, signal, timeoutMs);
  return toToolResult(result);
}

function editorTool(
  pi: PiLike,
  spec: Omit<ToolSpec, "loadMode" | "execute"> & { method: string },
): void {
  const { method, ...definition } = spec;
  pi.registerTool({
    ...definition,
    loadMode: "essential",
    async execute(_toolCallId, params, signal) {
      return invokeBridge(method, params, signal, EDITOR_REQUEST_TIMEOUT_MS);
    },
  });
}

type StaticBrowserTool = BridgeToolDefinition & { originalName: BrowserToolName };

function browserTool(pi: PiLike, spec: StaticBrowserTool): void {
  const { originalName, ...definition } = spec;
  pi.registerTool({
    ...definition,
    loadMode: "essential",
    async execute(_toolCallId, params, signal) {
      return invokeBridge("browser.invoke", { tool: originalName, input: params }, signal);
    },
  });
}

function staticBrowserTools(z: SchemaBuilder): StaticBrowserTool[] {
  const definitions: Record<BrowserToolName, BridgeToolDefinition> = {
    open_browser_page: {
      name: "vscode_open_browser_page",
      label: "VS Code Browser: Open Page",
      approval: "write",
      description:
        "Open a URL in the VS Code integrated browser. VS Code shows its sharing/confirmation prompt and declining cancels the action. Omit url to ask the user to share an existing page instead.",
      parameters: z.object({
        url: z
          .string()
          .optional()
          .describe(
            "The URL to open in the browser. Must be an absolute URI with a scheme such as file:, http:, or https:. Omit to ask the user to share an existing page.",
          ),
        forceNew: z
          .boolean()
          .optional()
          .describe(
            "Whether to force opening a new page even if a page with the same host already exists. Default is false.",
          ),
      }),
    },
    read_page: {
      name: "vscode_read_page",
      label: "VS Code Browser: Read Page",
      approval: "read",
      description:
        "Read the current content of a VS Code integrated browser page. Requires a page the user has shared or that the agent opened with consent.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID to read, acquired from context or the open tool."),
      }),
    },
    screenshot_page: {
      name: "vscode_screenshot_page",
      label: "VS Code Browser: Screenshot",
      approval: "read",
      description:
        "Capture a screenshot of a VS Code integrated browser page or an element on it. Screenshots are returned as image content.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID to capture, acquired from context or the open tool."),
        ref: z
          .string()
          .optional()
          .describe("Element reference to capture. If omitted, captures the whole viewport."),
        selector: z
          .string()
          .optional()
          .describe(
            'Playwright selector of an element to capture when "ref" is not available. If omitted, captures the whole viewport.',
          ),
        element: z
          .string()
          .optional()
          .describe('Human-readable description of the element to capture (e.g., "chart diagram", "product image").'),
        scrollIntoViewIfNeeded: z
          .boolean()
          .optional()
          .describe("Whether to scroll the element into view before capturing. Defaults to false."),
      }),
    },
    navigate_page: {
      name: "vscode_navigate_page",
      label: "VS Code Browser: Navigate",
      approval: "write",
      description:
        "Navigate a VS Code integrated browser page to a URL or through history, or reload it. VS Code may ask the user to confirm navigation.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID to navigate, acquired from context or the open tool."),
        type: z
          .enum(["url", "back", "forward", "reload"])
          .optional()
          .describe(
            'Navigation type: "url" to navigate to a URL (default, requires "url" param), "back" or "forward" for history, "reload" to refresh.',
          ),
        url: z
          .string()
          .optional()
          .describe('The URL to navigate to. Required when type is "url".'),
      }),
    },
    click_element: {
      name: "vscode_click_element",
      label: "VS Code Browser: Click Element",
      approval: "write",
      description:
        "Click an element on a VS Code integrated browser page. Provide ref or selector and a human-readable element description.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID, acquired from context or the open tool."),
        ref: z.string().optional().describe("Element reference to click."),
        selector: z
          .string()
          .optional()
          .describe('Playwright selector of the element to click when "ref" is not available.'),
        element: z
          .string()
          .describe('Human-readable description of the element to click (e.g., "submit button", "search icon").'),
        dblClick: z.boolean().optional().describe("Set to true for double clicks. Default is false."),
        button: z
          .enum(["left", "right", "middle"])
          .optional()
          .describe('Mouse button to click with. Default is "left".'),
      }),
    },
    drag_element: {
      name: "vscode_drag_element",
      label: "VS Code Browser: Drag Element",
      approval: "write",
      description: "Drag one element onto another on a VS Code integrated browser page.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID, acquired from context or the open tool."),
        fromRef: z.string().optional().describe("Element reference of the element to drag."),
        fromSelector: z
          .string()
          .optional()
          .describe('Playwright selector of the element to drag when "fromRef" is not available.'),
        fromElement: z
          .string()
          .describe('Human-readable description of the element to drag (e.g., "file item", "draggable card").'),
        toRef: z.string().optional().describe("Element reference of the element to drop onto."),
        toSelector: z
          .string()
          .optional()
          .describe('Playwright selector of the element to drop onto when "toRef" is not available.'),
        toElement: z
          .string()
          .describe('Human-readable description of the element to drop onto (e.g., "drop zone", "target folder").'),
      }),
    },
    hover_element: {
      name: "vscode_hover_element",
      label: "VS Code Browser: Hover Element",
      approval: "write",
      description: "Hover over an element on a VS Code integrated browser page.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID, acquired from context or the open tool."),
        ref: z.string().optional().describe("Element reference to hover over."),
        selector: z
          .string()
          .optional()
          .describe('Playwright selector of the element to hover over when "ref" is not available.'),
        element: z
          .string()
          .describe('Human-readable description of the element to hover over (e.g., "navigation menu", "tooltip trigger").'),
      }),
    },
    type_in_page: {
      name: "vscode_type_in_page",
      label: "VS Code Browser: Type",
      approval: "write",
      description:
        "Type text or press a key in a VS Code integrated browser page. One of text or key must be provided.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID, acquired from context or the open tool."),
        text: z.string().optional().describe('The text to type. One of "text" or "key" must be provided.'),
        submit: z
          .boolean()
          .optional()
          .describe('Whether to press Enter after typing text. Ignored when "key" is provided. Default is false.'),
        key: z
          .string()
          .optional()
          .describe('A key or key combination to press (e.g., "Enter", "Tab", "Control+c"). One of "text" or "key" must be provided.'),
        ref: z
          .string()
          .optional()
          .describe("Element reference to focus and type into. If omitted, types into the focused element."),
        selector: z
          .string()
          .optional()
          .describe('Playwright selector of element to focus and type into. Use if "ref" is not available. If omitted, types into the focused element.'),
        element: z
          .string()
          .optional()
          .describe('Human-readable description of the element to type into (e.g., "search box", "comment field"). Required when "ref" or "selector" is specified.'),
      }),
    },
    run_playwright_code: {
      name: "vscode_run_playwright_code",
      label: "VS Code Browser: Run Playwright Code",
      approval: "write",
      description:
        "Execute Playwright code against a VS Code integrated browser page using the provided page object (do not access document or window directly).",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID, acquired from context or the open tool."),
        code: z
          .string()
          .optional()
          .describe(
            'The Playwright code to execute. The code must be concise, serve one clear purpose, and be self-contained. Access the page via the provided page object, e.g. "return page.evaluate(() => document.title)". Omit when resuming a deferred execution via deferredResultId.',
          ),
        deferredResultId: z
          .string()
          .optional()
          .describe("If a previous call returned a deferredResultId, pass it here to continue waiting for that execution to complete."),
        timeoutMs: z
          .number()
          .optional()
          .describe("Maximum time in milliseconds to wait for the code to complete. Defaults to 5000 (5 seconds)."),
      }),
    },
    handle_dialog: {
      name: "vscode_handle_dialog",
      label: "VS Code Browser: Handle Dialog",
      approval: "write",
      description: "Accept or dismiss a modal dialog or file chooser on a VS Code integrated browser page.",
      parameters: z.object({
        pageId: z.string().describe("The browser page ID, acquired from context or the open tool."),
        acceptModal: z
          .boolean()
          .optional()
          .describe("Whether to accept (true) or dismiss (false) a modal dialog."),
        promptText: z.string().optional().describe("Text to enter into a prompt dialog."),
        selectFiles: z
          .array(z.string())
          .optional()
          .describe("Absolute paths of files to select, or an empty array to dismiss. Required for file chooser dialogs."),
      }),
    },
    list_browser_pages: {
      name: "vscode_list_browser_pages",
      label: "VS Code Browser: List Pages",
      approval: "read",
      description:
        "List browser pages currently shared with the agent in VS Code. Pages the user has not shared are not listed.",
      parameters: z.object({}),
    },
  };
  return (Object.keys(definitions) as BrowserToolName[]).map((originalName) => ({
    ...definitions[originalName],
    originalName,
  }));
}

function registerEditorTools(pi: PiLike): void {
  const z = pi.zod;
  editorTool(pi, {
    name: "vscode_get_active_editor",
    label: "VS Code: Active Editor",
    approval: "read",
    method: "editor.getActive",
    description:
      "Inspect the active VS Code text editor: file path, workspace root, language, dirty state, document version, selection text and range, and by default the full in-memory document text including unsaved changes.",
    parameters: z.object({
      includeText: z
        .boolean()
        .optional()
        .describe("Include the full in-memory document text (including unsaved changes). Defaults to true."),
    }),
  });

  editorTool(pi, {
    name: "vscode_list_open_editors",
    label: "VS Code: List Open Editors",
    approval: "read",
    method: "editor.listOpenEditors",
    description:
      "List text editors open in VS Code with their workspace root, relative path, language, dirty state, version, and whether each is active.",
    parameters: z.object({}),
  });

  editorTool(pi, {
    name: "vscode_get_workspace_tree",
    label: "VS Code: Workspace Tree",
    approval: "read",
    method: "editor.getWorkspaceTree",
    description:
      "List the VS Code workspace folders and a bounded file tree. Multi-root workspaces list each root with its own index and name. Paths must stay inside workspace roots (symlinks escaping a root are excluded).",
    parameters: z.object({
      path: z
        .string()
        .optional()
        .describe("Optional workspace-relative or absolute directory path to start from."),
      root: z
        .number()
        .optional()
        .describe("Optional 0-based workspace root index to scope the tree or resolve relative paths."),
      maxDepth: z
        .number()
        .optional()
        .describe("Maximum directory depth below the start (default 2, maximum 8)."),
      maxEntries: z
        .number()
        .optional()
        .describe("Maximum number of entries to return (default 500, maximum 5000)."),
    }),
  });

  editorTool(pi, {
    name: "vscode_read_file",
    label: "VS Code: Read Workspace File",
    approval: "read",
    method: "editor.readFile",
    description:
      "Read a workspace file through VS Code using its in-memory document state, so unsaved changes are included. Returns the document version needed for editing. Paths must resolve inside a workspace root, including symlinks.",
    parameters: z.object({
      path: z.string().describe("Workspace-relative or absolute path to the file."),
      root: z
        .number()
        .optional()
        .describe("Optional 0-based workspace root index used to resolve the path."),
    }),
  });

  editorTool(pi, {
    name: "vscode_open_file",
    label: "VS Code: Open File",
    approval: "write",
    method: "editor.openFile",
    description:
      "Open a workspace file in VS Code without discarding unsaved changes, optionally moving the cursor to a 1-based line and column.",
    parameters: z.object({
      path: z.string().describe("Workspace-relative or absolute path to the file."),
      root: z
        .number()
        .optional()
        .describe("Optional 0-based workspace root index used to resolve the path."),
      line: z.number().optional().describe("Optional 1-based line number to reveal."),
      column: z.number().optional().describe("Optional 1-based column number to reveal."),
      preserveFocus: z
        .boolean()
        .optional()
        .describe("Keep focus in the current editor when opening the file. Defaults to false."),
    }),
  });

  editorTool(pi, {
    name: "vscode_edit_file",
    label: "VS Code: Edit File",
    approval: "write",
    method: "editor.editFile",
    description:
      "Apply range edits to a workspace file through VS Code without saving it. Positions are 0-based line and character offsets in the document version previously returned by vscode_read_file or vscode_get_active_editor. Empty replacement text deletes the range. The edit is rejected if the document version changed (stale version) or if ranges are invalid, leaving unsaved content untouched. If the file is not already visible, it is opened in a background editor tab without stealing focus so the unsaved change can be reviewed.",
    parameters: z.object({
      path: z.string().describe("Workspace-relative or absolute path to the file."),
      root: z
        .number()
        .optional()
        .describe("Optional 0-based workspace root index used to resolve the path."),
      expectedVersion: z
        .number()
        .describe("The document version returned by the most recent read of this file."),
      edits: z
        .array(
          z.object({
            startLine: z.number().describe("0-based start line."),
            startCharacter: z.number().describe("0-based start character on the start line."),
            endLine: z.number().describe("0-based end line."),
            endCharacter: z.number().describe("0-based end character on the end line."),
            text: z.string().describe("Replacement text for the range."),
          }),
        )
        .describe("Non-overlapping range edits applied together against the expected document version."),
    }),
  });
}

function jsonSchemaToZod(z: SchemaBuilder, schema: unknown): Schema {
  if (!isRecord(schema)) {
    return z.any();
  }
  if (
    Array.isArray(schema.enum) &&
    schema.enum.length > 0 &&
    schema.enum.every((value) => typeof value === "string")
  ) {
    return withDescription(z.enum(schema.enum as string[]), schema.description);
  }
  if ("const" in schema) {
    return withDescription(z.literal(schema.const), schema.description);
  }
  const type = schema.type;
  let result: Schema;
  if (type === "object" || (type === undefined && isRecord(schema.properties))) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((value): value is string => typeof value === "string")
        : [],
    );
    const shape: Record<string, Schema> = {};
    for (const [key, value] of Object.entries(properties)) {
      const property = jsonSchemaToZod(z, value);
      shape[key] = required.has(key) ? property : property.optional();
    }
    result = z.object(shape);
    if (
      schema.additionalProperties === true &&
      typeof result.passthrough === "function"
    ) {
      result = result.passthrough();
    }
  } else if (type === "array") {
    result = z.array(jsonSchemaToZod(z, schema.items));
  } else if (type === "string") {
    result = z.string();
  } else if (type === "number" || type === "integer") {
    result = z.number();
  } else if (type === "boolean") {
    result = z.boolean();
  } else if (type === "null") {
    result = z.null();
  } else if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const variants = (Array.isArray(schema.anyOf) ? schema.anyOf : schema.oneOf) as unknown[];
    result =
      variants.length > 0
        ? z.union(variants.map((variant) => jsonSchemaToZod(z, variant)))
        : z.any();
  } else if (Array.isArray(type)) {
    const variants = type.map((entry) => jsonSchemaToZod(z, { ...schema, type: entry }));
    result = variants.length > 0 ? z.union(variants) : z.any();
  } else {
    result = z.any();
  }
  return withDescription(result, schema.description);
}

function withDescription(schema: Schema, description: unknown): Schema {
  return typeof description === "string" && description.length > 0
    ? schema.describe(description)
    : schema;
}

async function syncBrowserTools(pi: PiLike, staticTools: StaticBrowserTool[]): Promise<void> {
  let result: unknown;
  try {
    result = await callBridge("browser.list", {}, undefined, 1500);
  } catch {
    return;
  }
  if (!isRecord(result) || !Array.isArray(result.tools)) {
    return;
  }
  const toolsByName = new Map<string, StaticBrowserTool>(
    staticTools.map((tool) => [tool.originalName, tool]),
  );
  for (const raw of result.tools) {
    if (!isRecord(raw) || typeof raw.name !== "string") {
      continue;
    }
    const known = toolsByName.get(raw.name);
    if (!known) {
      continue;
    }
    let parameters = known.parameters;
    if (isRecord(raw.inputSchema)) {
      try {
        parameters = jsonSchemaToZod(pi.zod, raw.inputSchema);
      } catch {
        parameters = known.parameters;
      }
    }
    const description =
      typeof raw.description === "string" && raw.description.length > 0
        ? `VS Code integrated browser: ${raw.description}`
        : known.description;
    browserTool(pi, {
      ...known,
      description,
      parameters,
    });
  }
}

export default function ompIdeBridgeExtension(pi: PiLike): void {
  registerEditorTools(pi);

  const staticTools = staticBrowserTools(pi.zod);
  for (const tool of staticTools) {
    browserTool(pi, tool);
  }

  pi.on("session_start", async () => {
    await Promise.all([
      callBridge(
        BRIDGE_METHOD_HELLO,
        { version: BRIDGE_PROTOCOL_VERSION },
        undefined,
        1500,
      ).catch(() => undefined),
      syncBrowserTools(pi, staticTools),
    ]);
  });
}
