import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import ompIdeBridgeExtension from "../src/agent-extension/omp-ide-bridge";
import { AgentBridge } from "../src/bridge/server";
import { BRIDGE_ENV_TOKEN, BRIDGE_ENV_URL, BridgeError } from "../src/bridge/protocol";

type PiArg = Parameters<typeof ompIdeBridgeExtension>[0];
type RegisteredTool = {
  name: string;
  label: string;
  description: string;
  approval?: string;
  loadMode?: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<Record<string, unknown>>; details?: unknown }>;
};

function fakeSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = {};
  schema.optional = () => fakeSchema();
  schema.describe = () => fakeSchema();
  schema.passthrough = () => fakeSchema();
  return schema;
}

function createFakePi(): {
  pi: PiArg;
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>;
  schemaCalls: string[];
} {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
  const schemaCalls: string[] = [];
  const make = (name: string) => (..._args: unknown[]) => {
    schemaCalls.push(name);
    return fakeSchema();
  };
  const fakeZod = {
    object: make("object"),
    string: make("string"),
    number: make("number"),
    boolean: make("boolean"),
    array: make("array"),
    enum: make("enum"),
    literal: make("literal"),
    union: make("union"),
    record: make("record"),
    any: make("any"),
    unknown: make("unknown"),
    null: make("null"),
  };
  const pi = {
    zod: fakeZod,
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
      handlers.set(event, handler);
    },
  } as unknown as PiArg;
  return { pi, tools, handlers, schemaCalls };
}

type SchemaNode = {
  kind: string;
  args: unknown[];
  isOptional?: boolean;
  description?: string;
  hasPassthrough?: boolean;
  optional(): SchemaNode;
  describe(text: string): SchemaNode;
  passthrough(): SchemaNode;
};

function schemaNode(
  kind: string,
  args: unknown[] = [],
  flags: { isOptional?: boolean; description?: string; hasPassthrough?: boolean } = {},
): SchemaNode {
  return {
    kind,
    args,
    ...(flags.isOptional ? { isOptional: true } : {}),
    ...(flags.description !== undefined ? { description: flags.description } : {}),
    ...(flags.hasPassthrough ? { hasPassthrough: true } : {}),
    optional() {
      return schemaNode(kind, args, { ...flags, isOptional: true });
    },
    describe(text: string) {
      return schemaNode(kind, args, { ...flags, description: text });
    },
    passthrough() {
      return schemaNode(kind, args, { ...flags, hasPassthrough: true });
    },
  };
}

function createRecordingPi(): {
  pi: PiArg;
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>;
  schemaCalls: string[];
} {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
  const schemaCalls: string[] = [];
  const make = (kind: string) => (...args: unknown[]) => {
    schemaCalls.push(kind);
    return schemaNode(kind, args);
  };
  const fakeZod = {
    object: make("object"),
    string: make("string"),
    number: make("number"),
    boolean: make("boolean"),
    array: make("array"),
    enum: make("enum"),
    literal: make("literal"),
    union: make("union"),
    record: make("record"),
    any: make("any"),
    unknown: make("unknown"),
    null: make("null"),
  };
  const pi = {
    zod: fakeZod,
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
      handlers.set(event, handler);
    },
  } as unknown as PiArg;
  return { pi, tools, handlers, schemaCalls };
}

const bridges: AgentBridge[] = [];
const originalUrl = process.env[BRIDGE_ENV_URL];
const originalToken = process.env[BRIDGE_ENV_TOKEN];

async function setupBridge(): Promise<{ bridge: AgentBridge; endpoint: string; token: string }> {
  const bridge = new AgentBridge();
  bridges.push(bridge);
  await bridge.start();
  const credentials = bridge.beginSession();
  assert.ok(credentials);
  process.env[BRIDGE_ENV_URL] = credentials.endpoint;
  process.env[BRIDGE_ENV_TOKEN] = credentials.token;
  return { bridge, endpoint: credentials.endpoint, token: credentials.token };
}

afterEach(() => {
  while (bridges.length > 0) {
    bridges.pop()?.dispose();
  }
  if (originalUrl === undefined) {
    delete process.env[BRIDGE_ENV_URL];
  } else {
    process.env[BRIDGE_ENV_URL] = originalUrl;
  }
  if (originalToken === undefined) {
    delete process.env[BRIDGE_ENV_TOKEN];
  } else {
    process.env[BRIDGE_ENV_TOKEN] = originalToken;
  }
});

describe("omp agent extension", () => {
  it("registers editor and browser tools with approval and load metadata", () => {
    const { pi, tools } = createFakePi();
    ompIdeBridgeExtension(pi);

    for (const name of [
      "vscode_get_active_editor",
      "vscode_list_open_editors",
      "vscode_get_workspace_tree",
      "vscode_read_file",
      "vscode_open_file",
      "vscode_edit_file",
      "vscode_open_browser_page",
      "vscode_read_page",
      "vscode_screenshot_page",
      "vscode_navigate_page",
      "vscode_click_element",
      "vscode_drag_element",
      "vscode_hover_element",
      "vscode_type_in_page",
      "vscode_run_playwright_code",
      "vscode_handle_dialog",
      "vscode_list_browser_pages",
    ]) {
      const tool = tools.get(name);
      assert.ok(tool, `missing tool ${name}`);
      assert.equal(tool.loadMode, "essential");
      assert.ok(tool.approval === "read" || tool.approval === "write");
    }
    assert.equal(tools.get("vscode_get_active_editor")?.approval, "read");
    assert.equal(tools.get("vscode_edit_file")?.approval, "write");
    assert.equal(tools.get("vscode_read_page")?.approval, "read");
    assert.equal(tools.get("vscode_click_element")?.approval, "write");
  });

  it("exchanges a request and response with the bridge and says hello on session start", async () => {
    const { bridge } = await setupBridge();
    let listed = 0;
    bridge.register("editor.getActive", () => ({
      editor: {
        path: "/workspace/alpha.txt",
        relativePath: "alpha.txt",
        root: 0,
        selection: { text: "selected", start: { line: 0, character: 0 }, end: { line: 0, character: 8 }, isEmpty: false },
        version: 3,
        isDirty: true,
        text: "selected text with unsaved changes",
      },
    }));
    bridge.register("browser.list", () => {
      listed += 1;
      return {
        available: true,
        reason: null,
        tools: [
          {
            name: "read_page",
            description: "Live read page description",
            inputSchema: {
              type: "object",
              properties: { pageId: { type: "string" } },
              required: ["pageId"],
            },
          },
        ],
      };
    });
    const { pi, tools, handlers } = createFakePi();
    ompIdeBridgeExtension(pi);

    const sessionStart = handlers.get("session_start");
    assert.ok(sessionStart);
    await sessionStart({}, {});
    assert.equal(bridge.sessionConfirmed, true);
    assert.equal(listed, 1);
    assert.match(tools.get("vscode_read_page")?.description ?? "", /Live read page description/);

    const activeEditor = tools.get("vscode_get_active_editor");
    assert.ok(activeEditor);
    const result = await activeEditor.execute("call-1", {}, undefined, undefined, undefined);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    assert.match(String(result.content[0].text), /alpha\.txt/);
    assert.match(String(result.content[0].text), /selected text with unsaved changes/);
  });

  it("preserves screenshot images as omp image content", async () => {
    const { bridge } = await setupBridge();
    const invocations: unknown[] = [];
    bridge.register("browser.invoke", (params) => {
      invocations.push(params);
      return {
        content: [
          { type: "text", text: "Screenshot captured" },
          { type: "image", data: "AAECAw==", mimeType: "image/jpeg" },
        ],
      };
    });
    const { pi, tools } = createFakePi();
    ompIdeBridgeExtension(pi);

    const screenshot = tools.get("vscode_screenshot_page");
    assert.ok(screenshot);
    const result = await screenshot.execute(
      "call-2",
      { pageId: "page-1" },
      undefined,
      undefined,
      undefined,
    );

    assert.deepEqual(invocations, [{ tool: "screenshot_page", input: { pageId: "page-1" } }]);
    assert.deepEqual(result.content, [
      { type: "text", text: "Screenshot captured" },
      { type: "image", data: "AAECAw==", mimeType: "image/jpeg" },
    ]);
  });

  it("surfaces bridge errors and missing bridge credentials", async () => {
    const { bridge } = await setupBridge();
    bridge.register("editor.editFile", () => {
      throw new BridgeError("conflict", "Document changed since it was read.");
    });
    const { pi, tools } = createFakePi();
    ompIdeBridgeExtension(pi);

    const edit = tools.get("vscode_edit_file");
    assert.ok(edit);
    await assert.rejects(
      edit.execute("call-3", {}, undefined, undefined, undefined),
      /Document changed since it was read\./,
    );

    delete process.env[BRIDGE_ENV_URL];
    delete process.env[BRIDGE_ENV_TOKEN];
    await assert.rejects(
      edit.execute("call-4", {}, undefined, undefined, undefined),
      /VS Code bridge is not connected/,
    );
  });

  it("maps unauthorized bridge errors to a reconnect message", async () => {
    await setupBridge();
    const { pi, tools } = createFakePi();
    ompIdeBridgeExtension(pi);
    process.env[BRIDGE_ENV_TOKEN] = "wrong-token";
    const activeEditor = tools.get("vscode_get_active_editor");
    assert.ok(activeEditor);
    await assert.rejects(
      activeEditor.execute("call-5", {}, undefined, undefined, undefined),
      /rejected this session's credentials/,
    );
  });

  it("forwards cancellation to the bridge request", async () => {
    const { bridge } = await setupBridge();
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    bridge.register("editor.getActive", (_params, signal) => {
      startedResolve?.();
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ canceled: true }), { once: true });
      });
    });
    const { pi, tools } = createFakePi();
    ompIdeBridgeExtension(pi);
    const activeEditor = tools.get("vscode_get_active_editor");
    assert.ok(activeEditor);
    const controller = new AbortController();
    const pending = activeEditor.execute(
      "call-6",
      {},
      controller.signal,
      undefined,
      undefined,
    );
    await started;
    controller.abort();
    await assert.rejects(pending, /Canceled/);
  });

  it("builds static editor and browser tool parameter schemas", () => {
    const { pi, tools, schemaCalls } = createRecordingPi();
    ompIdeBridgeExtension(pi);

    assert.deepEqual(schemaCalls.slice(0, 2), ["boolean", "object"]);
    const activeParams = tools.get("vscode_get_active_editor")?.parameters as SchemaNode;
    assert.equal(activeParams.kind, "object");
    const activeShape = activeParams.args[0] as Record<string, SchemaNode>;
    assert.equal(activeShape.includeText.kind, "boolean");
    assert.equal(activeShape.includeText.isOptional, true);
    assert.match(activeShape.includeText.description ?? "", /in-memory document text/i);

    const editParams = tools.get("vscode_edit_file")?.parameters as SchemaNode;
    const editShape = editParams.args[0] as Record<string, SchemaNode>;
    assert.equal(editShape.edits.kind, "array");
    const editItem = (editShape.edits.args[0] as SchemaNode).args[0] as Record<string, SchemaNode>;
    assert.equal(editItem.text.kind, "string");
    assert.equal(editItem.text.isOptional, undefined);
  });

  it("converts discovered browser tool input schemas into zod parameters", async () => {
    const { bridge } = await setupBridge();
    bridge.register("browser.list", () => ({
      available: true,
      reason: null,
      tools: [
        {
          name: "read_page",
          description: "Live read page",
          inputSchema: {
            type: "object",
            description: "Page input",
            properties: {
              pageId: { type: "string", description: "Page id" },
              tags: { type: "array", items: { type: "string" } },
              mode: { enum: ["fast", "deep"] },
              version: { const: "v1" },
              meta: {
                type: "object",
                properties: { count: { type: "integer" } },
                additionalProperties: true,
              },
              choice: { anyOf: [{ type: "boolean" }, { type: ["number", "null"] }] },
              anything: {},
            },
            required: ["pageId"],
            additionalProperties: true,
          },
        },
      ],
    }));
    const { pi, tools, handlers } = createRecordingPi();
    ompIdeBridgeExtension(pi);
    await handlers.get("session_start")?.({}, {});

    const readPage = tools.get("vscode_read_page");
    assert.ok(readPage);
    assert.match(readPage.description, /VS Code integrated browser: Live read page/);
    const params = readPage.parameters as SchemaNode;
    assert.equal(params.kind, "object");
    assert.equal(params.hasPassthrough, true);
    assert.equal(params.description, "Page input");
    const shape = params.args[0] as Record<string, SchemaNode>;
    assert.equal(shape.pageId.kind, "string");
    assert.equal(shape.pageId.isOptional, undefined);
    assert.equal(shape.pageId.description, "Page id");
    assert.equal(shape.tags.kind, "array");
    assert.equal(shape.tags.isOptional, true);
    assert.equal((shape.tags.args[0] as SchemaNode).kind, "string");
    assert.equal(shape.mode.kind, "enum");
    assert.deepEqual(shape.mode.args[0], ["fast", "deep"]);
    assert.equal(shape.mode.isOptional, true);
    assert.equal(shape.version.kind, "literal");
    assert.equal(shape.version.args[0], "v1");
    assert.equal(shape.version.isOptional, true);
    assert.equal(shape.meta.kind, "object");
    assert.equal(shape.meta.isOptional, true);
    assert.equal(shape.meta.hasPassthrough, true);
    const metaShape = shape.meta.args[0] as Record<string, SchemaNode>;
    assert.equal(metaShape.count.kind, "number");
    assert.equal(metaShape.count.isOptional, true);
    assert.equal(shape.choice.kind, "union");
    assert.equal(shape.choice.isOptional, true);
    const variants = shape.choice.args[0] as SchemaNode[];
    assert.equal(variants.length, 2);
    assert.equal(variants[0].kind, "boolean");
    assert.equal(variants[1].kind, "union");
    const typeVariants = variants[1].args[0] as SchemaNode[];
    assert.deepEqual(
      typeVariants.map((variant) => variant.kind),
      ["number", "null"],
    );
    assert.equal(shape.anything.kind, "any");
    assert.equal(shape.anything.isOptional, true);
  });
});
