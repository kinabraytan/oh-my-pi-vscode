export const BRIDGE_ENV_URL = "OMP_IDE_BRIDGE_URL";
export const BRIDGE_ENV_TOKEN = "OMP_IDE_BRIDGE_TOKEN";

export const BRIDGE_REQUEST_PATH = "/v1/request";
export const BRIDGE_PROTOCOL_VERSION = 1;
export const BRIDGE_METHOD_HELLO = "bridge.hello";
export const EMPTY_CONTENT_TEXT = "VS Code returned no content.";

export type BridgeCredentials = {
  endpoint: string;
  token: string;
};

export type BridgeContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export type BridgeErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "outside_workspace"
  | "invalid_params"
  | "conflict"
  | "canceled"
  | "unavailable"
  | "tool_failed"
  | "method_not_found"
  | "internal_error";

export type BridgeErrorPayload = {
  code: BridgeErrorCode;
  message: string;
};

export type BridgeResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: BridgeErrorPayload };

export type BridgeHandler = (
  params: Record<string, unknown>,
  signal: AbortSignal,
) => unknown | Promise<unknown>;

export class BridgeError extends Error {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export function bridgeStatusForCode(code: BridgeErrorCode): number {
  switch (code) {
    case "bad_request":
    case "invalid_params":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
    case "outside_workspace":
      return 403;
    case "not_found":
    case "method_not_found":
      return 404;
    case "conflict":
    case "canceled":
      return 409;
    case "tool_failed":
      return 502;
    case "unavailable":
      return 503;
    case "internal_error":
      return 500;
  }
}
