import {
  BridgeError,
  EMPTY_CONTENT_TEXT,
  errorMessage,
  type BridgeContentPart,
  type BridgeHandler,
} from "./protocol";

export const BROWSER_TOOL_NAMES = [
  "open_browser_page",
  "read_page",
  "screenshot_page",
  "navigate_page",
  "click_element",
  "drag_element",
  "hover_element",
  "type_in_page",
  "run_playwright_code",
  "handle_dialog",
  "list_browser_pages",
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export function isBrowserToolName(name: string): name is BrowserToolName {
  return (BROWSER_TOOL_NAMES as readonly string[]).includes(name);
}

export type BrowserToolInfo = {
  name: string;
  description: string;
  inputSchema: unknown;
};

export type BrowserToolResult = {
  content: unknown[];
};

export interface BrowserApi {
  listTools(): BrowserToolInfo[];
  hasTool(name: string): boolean;
  invokeTool(
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<BrowserToolResult>;
  /** Returns an actionable message when browser tools are unavailable. */
  unavailableReason(): string | undefined;
}

export function createBrowserHandlers(api: BrowserApi): Record<string, BridgeHandler> {
  return {
    "browser.list": () => {
      const reason = api.unavailableReason();
      if (reason) {
        return { available: false, reason, tools: [] };
      }
      return { available: true, reason: null, tools: api.listTools() };
    },

    "browser.invoke": async (params, signal) => {
      const tool = params.tool;
      if (typeof tool !== "string" || tool.trim().length === 0) {
        throw new BridgeError("invalid_params", "params.tool must be a non-empty string.");
      }
      if (!isBrowserToolName(tool)) {
        throw new BridgeError("invalid_params", `Unsupported browser tool: ${tool}`);
      }
      const input = params.input ?? {};
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new BridgeError("invalid_params", "params.input must be an object.");
      }

      const reason = api.unavailableReason();
      if (reason) {
        throw new BridgeError("unavailable", reason);
      }
      if (!api.hasTool(tool)) {
        throw new BridgeError(
          "unavailable",
          `VS Code browser tool "${tool}" is not available in this window. It may be disabled or not provided by this VS Code version; editor and workspace tools remain available.`,
        );
      }

      let result: BrowserToolResult;
      try {
        result = await api.invokeTool(tool, input as Record<string, unknown>, signal);
      } catch (err) {
        if (err instanceof BridgeError) {
          throw err;
        }
        if (signal.aborted) {
          throw new BridgeError("canceled", "The browser action was canceled.");
        }
        const message = errorMessage(err);
        if (isCancellationMessage(message)) {
          throw new BridgeError(
            "canceled",
            "The browser action was canceled or declined by the user in VS Code.",
          );
        }
        throw new BridgeError("tool_failed", message || `VS Code browser tool "${tool}" failed.`);
      }

      return { content: convertToolContent(result?.content) };
    },
  };
}

export function convertToolContent(content: unknown): BridgeContentPart[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ type: "text", text: EMPTY_CONTENT_TEXT }];
  }

  const parts: BridgeContentPart[] = [];
  for (const raw of content) {
    if (typeof raw === "string") {
      parts.push({ type: "text", text: raw });
      continue;
    }
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const record = raw as Record<string, unknown>;

    if (typeof record.value === "string") {
      parts.push({ type: "text", text: record.value });
      continue;
    }

    if (record.mimeType !== undefined || record.data !== undefined) {
      const mimeType =
        typeof record.mimeType === "string" && record.mimeType.length > 0
          ? record.mimeType
          : "application/octet-stream";
      const mime = mimeType.toLowerCase();
      if (mime.startsWith("image/") && typeof record.data === "string") {
        parts.push({ type: "image", data: record.data, mimeType });
        continue;
      }
      const buffer = toBuffer(record.data);
      if (buffer) {
        if (mime.startsWith("image/")) {
          parts.push({ type: "image", data: buffer.toString("base64"), mimeType });
        } else if (mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json")) {
          parts.push({ type: "text", text: buffer.toString("utf8") });
        } else {
          parts.push({
            type: "text",
            text: `[binary ${mimeType} content, ${buffer.length} bytes]`,
          });
        }
        continue;
      }
    }

    if (typeof record.text === "string") {
      parts.push({ type: "text", text: record.text });
      continue;
    }

    if (record.value !== undefined) {
      parts.push({ type: "text", text: JSON.stringify(record.value) });
    }
  }

  if (parts.length === 0) {
    return [{ type: "text", text: EMPTY_CONTENT_TEXT }];
  }
  return parts;
}

function toBuffer(data: unknown): Buffer | undefined {
  if (data === undefined || data === null) {
    return undefined;
  }
  if (typeof data === "string") {
    return Buffer.from(data, "base64");
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(data));
  }
  if (Array.isArray(data)) {
    return Buffer.from(data as number[]);
  }
  if (typeof data === "object") {
    const record = data as { type?: unknown; data?: unknown };
    if (record.type === "Buffer" && Array.isArray(record.data)) {
      return Buffer.from(record.data as number[]);
    }
  }
  return undefined;
}

function isCancellationMessage(message: string): boolean {
  const trimmed = message.trim();
  if (/^(?:canceled|cancelled)$/i.test(trimmed)) {
    return true;
  }
  return /cancel(?:l)?ed by (?:the )?user/i.test(trimmed);
}
