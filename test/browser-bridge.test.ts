import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createBrowserHandlers,
  type BrowserApi,
  type BrowserToolInfo,
  type BrowserToolResult,
} from "../src/bridge/browserService";
import { BridgeError, type BridgeHandler } from "../src/bridge/protocol";
import {
  createVscodeBrowserApi,
  type CancellationTokenSourceLike,
} from "../src/bridge/vscodeBrowserApi";

const openPageTool: BrowserToolInfo = {
  name: "open_browser_page",
  description: "Open a URL in the integrated browser.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string" },
      forceNew: { type: "boolean" },
    },
  },
};

const readPageTool: BrowserToolInfo = {
  name: "read_page",
  description: "Read the current page.",
  inputSchema: {
    type: "object",
    properties: { pageId: { type: "string" } },
    required: ["pageId"],
  },
};

class FakeBrowserApi implements BrowserApi {
  tools: BrowserToolInfo[] = [];
  reason: string | undefined;
  calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  invokeImpl: (
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<BrowserToolResult> = async () => ({ content: [] });

  listTools(): BrowserToolInfo[] {
    return this.tools;
  }

  hasTool(name: string): boolean {
    return this.tools.some((tool) => tool.name === name);
  }

  unavailableReason(): string | undefined {
    return this.reason;
  }

  async invokeTool(
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<BrowserToolResult> {
    this.calls.push({ name, input });
    return this.invokeImpl(name, input, signal);
  }
}

function call(
  handlers: Record<string, BridgeHandler>,
  method: string,
  params: Record<string, unknown> = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<unknown> {
  const handler = handlers[method];
  assert.ok(handler, `missing handler ${method}`);
  return Promise.resolve(handler(params, signal));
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

function fakeTokenSource(created: CancellationTokenSourceLike[]): () => CancellationTokenSourceLike {
  return () => {
    let cancelled = false;
    const listeners = new Set<() => void>();
    const source: CancellationTokenSourceLike = {
      token: {
        get isCancellationRequested() {
          return cancelled;
        },
        onCancellationRequested(listener: () => void) {
          listeners.add(listener);
          return {
            dispose() {
              listeners.delete(listener);
            },
          };
        },
      },
      cancel() {
        if (cancelled) {
          return;
        }
        cancelled = true;
        for (const listener of [...listeners]) {
          listener();
        }
      },
      dispose() {
        listeners.clear();
      },
    };
    created.push(source);
    return source;
  };
}

describe("browser bridge handlers", () => {
  it("lists discovered browser tools with their input schemas", async () => {
    const api = new FakeBrowserApi();
    api.tools = [openPageTool, readPageTool];
    const handlers = createBrowserHandlers(api);

    const listed = (await call(handlers, "browser.list")) as {
      available: boolean;
      reason: string | null;
      tools: BrowserToolInfo[];
    };
    assert.equal(listed.available, true);
    assert.equal(listed.reason, null);
    assert.deepEqual(listed.tools, [openPageTool, readPageTool]);
  });

  it("reports an actionable unavailable result when browser tools are absent", async () => {
    const api = new FakeBrowserApi();
    api.reason =
      "VS Code integrated browser tools are not available in this window. They require VS Code 1.110 or newer with the built-in agent browser tools enabled.";
    const handlers = createBrowserHandlers(api);

    const listed = (await call(handlers, "browser.list")) as {
      available: boolean;
      reason: string | null;
      tools: BrowserToolInfo[];
    };
    assert.equal(listed.available, false);
    assert.match(listed.reason ?? "", /1\.110/);
    assert.deepEqual(listed.tools, []);

    await expectBridgeError(
      call(handlers, "browser.invoke", { tool: "list_browser_pages", input: {} }),
      "unavailable",
      /1\.110/,
    );
    assert.equal(api.calls.length, 0);
  });

  it("invokes only supported browser tools and preserves input unchanged", async () => {
    const api = new FakeBrowserApi();
    api.tools = [openPageTool, readPageTool];
    api.invokeImpl = async () => ({ content: [{ value: "Page opened" }] });
    const handlers = createBrowserHandlers(api);

    await expectBridgeError(
      call(handlers, "browser.invoke", { tool: "copilot_readFile", input: { path: "x" } }),
      "invalid_params",
      /Unsupported browser tool/,
    );
    assert.equal(api.calls.length, 0);

    await expectBridgeError(
      call(handlers, "browser.invoke", { tool: "click_element", input: {} }),
      "unavailable",
      /not available in this window/,
    );
    assert.equal(api.calls.length, 0);

    const input = { url: "http://127.0.0.1:47891/", forceNew: true };
    const result = (await call(handlers, "browser.invoke", {
      tool: "open_browser_page",
      input,
    })) as { content: Array<Record<string, unknown>> };

    assert.deepEqual(api.calls, [{ name: "open_browser_page", input }]);
    assert.deepEqual(result.content, [{ type: "text", text: "Page opened" }]);
  });

  it("preserves screenshot images as image content parts", async () => {
    const api = new FakeBrowserApi();
    api.tools = [readPageTool];
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02]);
    api.invokeImpl = async () => ({
      content: [
        { value: "Screenshot captured" },
        { mimeType: "image/jpeg", data: bytes },
      ],
    });
    const handlers = createBrowserHandlers(api);

    const result = (await call(handlers, "browser.invoke", {
      tool: "read_page",
      input: { pageId: "page-1" },
    })) as { content: Array<Record<string, unknown>> };

    assert.deepEqual(result.content, [
      { type: "text", text: "Screenshot captured" },
      {
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: "image/jpeg",
      },
    ]);
    assert.equal(result.content[1].type, "image");
  });

  it("converts data text parts and reports unknown binary parts without flattening images", async () => {
    const api = new FakeBrowserApi();
    api.tools = [readPageTool];
    api.invokeImpl = async () => ({
      content: [
        { mimeType: "text/plain", data: new TextEncoder().encode("plain text part") },
        { mimeType: "application/octet-stream", data: new Uint8Array([1, 2, 3]) },
      ],
    });
    const handlers = createBrowserHandlers(api);

    const result = (await call(handlers, "browser.invoke", {
      tool: "read_page",
      input: { pageId: "page-1" },
    })) as { content: Array<Record<string, unknown>> };

    assert.deepEqual(result.content, [
      { type: "text", text: "plain text part" },
      { type: "text", text: "[binary application/octet-stream content, 3 bytes]" },
    ]);
  });

  it("surfaces user cancellation and tool failures without retrying", async () => {
    const api = new FakeBrowserApi();
    api.tools = [openPageTool];
    api.invokeImpl = async () => {
      throw new Error("Canceled");
    };
    const handlers = createBrowserHandlers(api);

    await expectBridgeError(
      call(handlers, "browser.invoke", { tool: "open_browser_page", input: {} }),
      "canceled",
      /canceled or declined by the user/,
    );
    assert.equal(api.calls.length, 1);

    api.invokeImpl = async () => {
      throw new Error('Page "missing" not found');
    };
    await expectBridgeError(
      call(handlers, "browser.invoke", {
        tool: "open_browser_page",
        input: { url: "http://127.0.0.1/" },
      }),
      "tool_failed",
      /Page "missing" not found/,
    );
  });

  it("maps abort signals to canceled errors", async () => {
    const api = new FakeBrowserApi();
    api.tools = [readPageTool];
    const controller = new AbortController();
    api.invokeImpl = (_name, _input, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    const handlers = createBrowserHandlers(api);

    const pending = call(
      handlers,
      "browser.invoke",
      { tool: "read_page", input: { pageId: "page-1" } },
      controller.signal,
    );
    controller.abort();
    await expectBridgeError(pending, "canceled");
  });
});

describe("createVscodeBrowserApi", () => {
  it("feature-detects a missing language-model tool API", async () => {
    for (const lm of [
      undefined,
      {} as never,
      { tools: [] } as never,
      { invokeTool: () => undefined } as never,
    ]) {
      const api = createVscodeBrowserApi(lm);
      assert.match(api.unavailableReason() ?? "", /1\.110/);
      assert.deepEqual(api.listTools(), []);
      assert.equal(api.hasTool("read_page"), false);
      await assert.rejects(
        api.invokeTool("read_page", { pageId: "x" }, new AbortController().signal),
        (err: unknown) => err instanceof BridgeError && err.code === "unavailable",
      );
    }
  });

  it("discovers browser tools dynamically from vscode.lm.tools", () => {
    const lm = {
      tools: [
        { name: "copilot_readFile", description: "read file", inputSchema: {}, tags: [] },
        openPageTool,
        { ...readPageTool, tags: [] },
      ],
      invokeTool: async () => ({ content: [] }),
    };
    const api = createVscodeBrowserApi(lm as never);
    assert.equal(api.unavailableReason(), undefined);
    assert.deepEqual(api.listTools(), [openPageTool, readPageTool]);
    assert.equal(api.hasTool("read_page"), true);
    assert.equal(api.hasTool("copilot_readFile"), false);
  });

  it("reports unavailable when no browser tools are discovered", () => {
    const lm = {
      tools: [{ name: "copilot_readFile", description: "read file", inputSchema: {}, tags: [] }],
      invokeTool: async () => ({ content: [] }),
    };
    const api = createVscodeBrowserApi(lm as never);
    assert.match(api.unavailableReason() ?? "", /integrated browser tools are not currently available/i);
    assert.match(api.unavailableReason() ?? "", /retry shortly/i);
    assert.deepEqual(api.listTools(), []);
  });

  it("invokes the selected VS Code tool and returns its raw content", async () => {
    const calls: Array<{ name: string; options: unknown; token: unknown }> = [];
    const rawContent = [{ value: "ok" }, { mimeType: "image/png", data: new Uint8Array([1]) }];
    const lm = {
      tools: [openPageTool, readPageTool],
      invokeTool: async (name: string, options: unknown, token?: unknown) => {
        calls.push({ name, options, token });
        return { content: rawContent };
      },
    };
    const created: CancellationTokenSourceLike[] = [];
    const api = createVscodeBrowserApi(lm as never, fakeTokenSource(created));

    const result = await api.invokeTool(
      "read_page",
      { pageId: "page-1" },
      new AbortController().signal,
    );

    assert.deepEqual(result.content, rawContent);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "read_page");
    assert.deepEqual(calls[0].options, {
      input: { pageId: "page-1" },
      toolInvocationToken: undefined,
    });
    assert.equal(calls[0].token, created[0].token);
  });

  it("refuses non-browser tools before calling vscode.lm.invokeTool", async () => {
    let invoked = 0;
    const lm = {
      tools: [
        openPageTool,
        { name: "copilot_readFile", description: "read", inputSchema: {}, tags: [] },
      ],
      invokeTool: async () => {
        invoked += 1;
        return { content: [] };
      },
    };
    const api = createVscodeBrowserApi(lm as never);
    await assert.rejects(
      api.invokeTool("copilot_readFile", {}, new AbortController().signal),
      (err: unknown) => err instanceof BridgeError && err.code === "invalid_params",
    );
    assert.equal(invoked, 0);
  });

  it("forwards abort signals to the VS Code cancellation token", async () => {
    const created: CancellationTokenSourceLike[] = [];
    const lm = {
      tools: [readPageTool],
      invokeTool: (_name: string, _options: unknown, token?: unknown) =>
        new Promise((_resolve, reject) => {
          const cancellationToken = token as CancellationTokenSourceLike["token"];
          cancellationToken.onCancellationRequested(() => reject(new Error("Canceled")));
        }),
    };
    const api = createVscodeBrowserApi(lm as never, fakeTokenSource(created));
    const controller = new AbortController();

    const pending = api.invokeTool("read_page", { pageId: "page-1" }, controller.signal);
    controller.abort();

    await assert.rejects(pending, /Canceled/);
    assert.equal(created[0].token.isCancellationRequested, true);
  });

  it("rejects an already-aborted signal without invoking VS Code", async () => {
    let invoked = 0;
    const lm = {
      tools: [readPageTool],
      invokeTool: async () => {
        invoked += 1;
        return { content: [] };
      },
    };
    const api = createVscodeBrowserApi(lm as never);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      api.invokeTool("read_page", { pageId: "x" }, controller.signal),
      (err: unknown) => err instanceof BridgeError && err.code === "canceled",
    );
    assert.equal(invoked, 0);
  });
});
