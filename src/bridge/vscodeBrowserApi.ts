import type * as vscode from "vscode";

import {
  isBrowserToolName,
  type BrowserApi,
  type BrowserToolInfo,
  type BrowserToolResult,
} from "./browserService";
import { BridgeError } from "./protocol";

export type CancellationTokenSourceLike = {
  token: {
    isCancellationRequested: boolean;
    onCancellationRequested(listener: () => void): { dispose(): void };
  };
  cancel(): void;
  dispose(): void;
};

type LmToolLike = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  tags?: readonly string[];
};

type LmLike = {
  tools?: readonly LmToolLike[];
  invokeTool?: (
    name: string,
    options: { input: object; toolInvocationToken: undefined },
    token?: unknown,
  ) => PromiseLike<{ content?: unknown[] }> | { content?: unknown[] };
};

const LM_UNAVAILABLE_REASON =
  "VS Code language-model tools (vscode.lm.invokeTool) are not available in this VS Code version. Integrated browser tools require VS Code 1.110 or newer; editor and workspace tools remain available.";

const BROWSER_TOOLS_UNAVAILABLE_REASON =
  "VS Code integrated browser tools are not currently available in this window (no browser tools are registered in vscode.lm.tools yet). They require VS Code 1.110 or newer with the built-in agent browser tools enabled; if VS Code is still starting, retry shortly. Editor and workspace tools remain available.";

export function createVscodeBrowserApi(
  lm: typeof vscode.lm | undefined,
  createCancellationSource?: () => CancellationTokenSourceLike,
): BrowserApi {
  const candidate = lm as unknown as LmLike | undefined;
  const lmSupported = (): boolean =>
    candidate !== undefined &&
    candidate !== null &&
    typeof candidate.invokeTool === "function" &&
    Array.isArray(candidate.tools);

  const candidateTools = (): readonly LmToolLike[] =>
    lmSupported() ? (candidate?.tools ?? []) : [];

  const hasBrowserTool = (name: string): boolean => {
    if (!isBrowserToolName(name)) {
      return false;
    }
    return candidateTools().some(
      (tool) => tool && typeof tool.name === "string" && tool.name === name,
    );
  };

  const listTools = (): BrowserToolInfo[] => {
    if (!lmSupported()) {
      return [];
    }
    const seen = new Set<string>();
    const tools: BrowserToolInfo[] = [];
    for (const tool of candidate?.tools ?? []) {
      if (!tool || typeof tool.name !== "string" || !isBrowserToolName(tool.name)) {
        continue;
      }
      if (seen.has(tool.name)) {
        continue;
      }
      seen.add(tool.name);
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
      });
    }
    return tools;
  };

  return {
    listTools,

    hasTool(name: string): boolean {
      return hasBrowserTool(name);
    },

    unavailableReason(): string | undefined {
      if (!lmSupported()) {
        return LM_UNAVAILABLE_REASON;
      }
      const hasBrowserTools = candidateTools().some(
        (tool) => tool && typeof tool.name === "string" && isBrowserToolName(tool.name),
      );
      if (!hasBrowserTools) {
        return BROWSER_TOOLS_UNAVAILABLE_REASON;
      }
      return undefined;
    },

    async invokeTool(
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<BrowserToolResult> {
      if (!lmSupported() || !candidate?.invokeTool) {
        throw new BridgeError("unavailable", LM_UNAVAILABLE_REASON);
      }
      if (!isBrowserToolName(name)) {
        throw new BridgeError("invalid_params", `Unsupported browser tool: ${name}`);
      }
      if (!hasBrowserTool(name)) {
        throw new BridgeError("unavailable", BROWSER_TOOLS_UNAVAILABLE_REASON);
      }
      if (signal.aborted) {
        throw new BridgeError("canceled", "The browser action was canceled.");
      }

      const source = createCancellationSource?.();
      const onAbort = (): void => {
        try {
          source?.cancel();
        } catch {}
      };
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        const result = await candidate.invokeTool(
          name,
          { input, toolInvocationToken: undefined },
          source?.token,
        );
        return {
          content: Array.isArray(result?.content) ? result.content : [],
        };
      } finally {
        signal.removeEventListener("abort", onAbort);
        try {
          source?.dispose();
        } catch {}
      }
    },
  };
}
