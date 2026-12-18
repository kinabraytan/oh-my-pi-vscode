import * as crypto from "node:crypto";
import * as http from "node:http";

import {
  BRIDGE_METHOD_HELLO,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_REQUEST_PATH,
  BridgeError,
  bridgeStatusForCode,
  errorMessage,
  isRecord,
  type BridgeCredentials,
  type BridgeHandler,
  type BridgeResponse,
} from "./protocol";

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export type AgentBridgeOptions = {
  /** Loopback host to bind. Defaults to 127.0.0.1. */
  host?: string;
  /** Maximum accepted request body size. Defaults to 1 MiB. */
  maxBodyBytes?: number;
};

type SessionState = {
  tokenBytes: Buffer;
  abort: AbortController;
  confirmed: boolean;
};

class BodyTooLargeError extends Error {}

/**
 * Per-window loopback request/response bridge for the omp agent extension.
 *
 * The server binds to loopback on an ephemeral port and authenticates every
 * request with a bearer token scoped to one child process session. Tokens are
 * rotated on every spawn/restart and revoked when the session ends or the
 * bridge is disposed.
 */
export class AgentBridge {
  #server: http.Server | undefined;
  #endpoint: string | undefined;
  #startPromise: Promise<void> | undefined;
  #handlers = new Map<string, BridgeHandler>();
  #session: SessionState | undefined;
  #epoch = 0;
  #disposed = false;
  #host: string;
  #maxBodyBytes: number;

  constructor(options: AgentBridgeOptions = {}) {
    this.#host = options.host ?? "127.0.0.1";
    this.#maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  }

  get available(): boolean {
    return this.#endpoint !== undefined && !this.#disposed;
  }

  /** Increments whenever a session begins or ends. */
  get sessionEpoch(): number {
    return this.#epoch;
  }

  /** Whether the current session has loaded the agent extension and said hello. */
  get sessionConfirmed(): boolean {
    return this.#session?.confirmed ?? false;
  }

  register(method: string, handler: BridgeHandler): void {
    if (this.#disposed) {
      throw new Error("The IDE bridge is disposed.");
    }
    if (!method) {
      throw new Error("Bridge method name must not be empty.");
    }
    this.#handlers.set(method, handler);
  }

  async start(): Promise<void> {
    if (this.#disposed) {
      throw new Error("The IDE bridge is disposed.");
    }
    if (this.#startPromise) {
      return this.#startPromise;
    }

    this.#startPromise = new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.#handleRequest(req, res);
      });
      server.on("clientError", (_err, socket) => {
        try {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        } catch {}
      });

      const onError = (err: Error) => {
        this.#server = undefined;
        this.#endpoint = undefined;
        reject(err);
      };
      server.once("error", onError);
      server.listen(0, this.#host, () => {
        server.removeListener("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          reject(new Error("The IDE bridge did not bind to a TCP port."));
          return;
        }
        this.#server = server;
        this.#endpoint = `http://${this.#host}:${address.port}`;
        resolve();
      });
    });

    return this.#startPromise;
  }

  /**
   * Starts a fresh child session and returns the credentials for it. Any
   * previous session credentials are revoked immediately.
   */
  beginSession(): BridgeCredentials | undefined {
    if (!this.#endpoint || this.#disposed) {
      return undefined;
    }
    this.#session?.abort.abort();
    const token = crypto.randomBytes(32).toString("base64url");
    const session: SessionState = {
      tokenBytes: Buffer.from(token, "utf8"),
      abort: new AbortController(),
      confirmed: false,
    };
    this.#session = session;
    this.#epoch += 1;
    return { endpoint: this.#endpoint, token };
  }

  /** Revokes the current session credentials and aborts in-flight requests. */
  endSession(): void {
    if (!this.#session) {
      return;
    }
    const session = this.#session;
    this.#session = undefined;
    this.#epoch += 1;
    session.abort.abort();
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.endSession();
    this.#handlers.clear();
    const server = this.#server;
    this.#server = undefined;
    this.#endpoint = undefined;
    if (server) {
      try {
        server.close();
      } catch {}
      server.closeAllConnections?.();
    }
  }

  async #handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body: BridgeResponse): void => {
      if (res.writableEnded || res.destroyed) {
        return;
      }
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
        "Cache-Control": "no-store",
      });
      res.end(payload);
    };

    const fail = (status: number, code: BridgeError["code"], message: string): void => {
      send(status, { ok: false, error: { code, message } });
    };

    try {
      if (!this.#endpoint || this.#disposed) {
        fail(503, "unavailable", "The IDE bridge is not available.");
        return;
      }

      const pathname = (req.url ?? "").split("?")[0];
      if (pathname !== BRIDGE_REQUEST_PATH) {
        fail(404, "not_found", "Unknown bridge endpoint.");
        return;
      }
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        fail(405, "bad_request", "Bridge requests must use POST.");
        return;
      }

      if (hasBrowserRequestHeaders(req.headers)) {
        fail(403, "forbidden", "Browser-origin cross-site requests are not allowed.");
        return;
      }

      const session = this.#session;
      if (!session || !isAuthorized(req.headers.authorization, session.tokenBytes)) {
        fail(401, "unauthorized", "Missing or invalid bridge credentials.");
        return;
      }

      const contentType = req.headers["content-type"] ?? "";
      if (!/^application\/json\b/i.test(contentType)) {
        fail(415, "bad_request", "Bridge requests must use application/json.");
        return;
      }

      let body: string;
      try {
        body = await readBody(req, this.#maxBodyBytes);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          fail(413, "bad_request", "Request body is too large.");
        } else {
          fail(400, "bad_request", "Could not read the request body.");
        }
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        fail(400, "bad_request", "Malformed JSON request body.");
        return;
      }

      if (!isRecord(parsed) || typeof parsed.method !== "string" || parsed.method.trim().length === 0) {
        fail(400, "bad_request", "Request must be an object with a non-empty string method.");
        return;
      }
      if (parsed.params !== undefined && !isRecord(parsed.params)) {
        fail(400, "bad_request", "Request params must be an object when present.");
        return;
      }

      const method = parsed.method;
      const params = parsed.params ?? {};
      const handler =
        method === BRIDGE_METHOD_HELLO && !this.#handlers.has(method)
          ? (): { ok: true; version: number } => ({ ok: true, version: BRIDGE_PROTOCOL_VERSION })
          : this.#handlers.get(method);
      if (!handler) {
        fail(404, "method_not_found", `Unknown bridge method: ${method}`);
        return;
      }

      if (this.#session !== session || session.abort.signal.aborted) {
        fail(401, "unauthorized", "Bridge credentials are no longer valid for this session.");
        return;
      }

      const controller = new AbortController();
      const abortFromSession = (): void => controller.abort();
      const abortFromClient = (): void => {
        if (!res.writableFinished) {
          controller.abort();
        }
      };
      session.abort.signal.addEventListener("abort", abortFromSession, { once: true });
      res.on("close", abortFromClient);

      const cleanup = (): void => {
        session.abort.signal.removeEventListener("abort", abortFromSession);
        res.off("close", abortFromClient);
      };

      try {
        const result = await handler(params, controller.signal);
        cleanup();
        if (controller.signal.aborted) {
          send(409, {
            ok: false,
            error: { code: "canceled", message: "The bridge request was canceled." },
          });
          return;
        }
        if (method === BRIDGE_METHOD_HELLO && this.#session === session) {
          session.confirmed = true;
        }
        send(200, { ok: true, result });
      } catch (err) {
        cleanup();
        if (err instanceof BridgeError) {
          send(bridgeStatusForCode(err.code), {
            ok: false,
            error: { code: err.code, message: err.message },
          });
        } else if (controller.signal.aborted) {
          send(409, {
            ok: false,
            error: { code: "canceled", message: "The bridge request was canceled." },
          });
        } else {
          send(500, {
            ok: false,
            error: { code: "internal_error", message: errorMessage(err) },
          });
        }
      }
    } catch (err) {
      fail(500, "internal_error", errorMessage(err));
    }
  }
}

function isAuthorized(header: string | undefined, expectedBytes: Buffer): boolean {
  if (!header) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return false;
  }
  const provided = Buffer.from(match[1], "utf8");
  return provided.length === expectedBytes.length && crypto.timingSafeEqual(provided, expectedBytes);
}

function hasBrowserRequestHeaders(headers: http.IncomingHttpHeaders): boolean {
  if (headers.origin !== undefined || headers.referer !== undefined) {
    return true;
  }
  for (const name of Object.keys(headers)) {
    if (name.startsWith("sec-fetch-")) {
      return true;
    }
  }
  return false;
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      fn();
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > maxBytes) {
        settle(() => reject(new BodyTooLargeError("Request body too large.")));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      settle(() => resolve(Buffer.concat(chunks).toString("utf8")));
    };
    const onError = (err: Error): void => {
      settle(() => reject(err));
    };
    const onAborted = (): void => {
      settle(() => reject(new Error("Request aborted.")));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}
