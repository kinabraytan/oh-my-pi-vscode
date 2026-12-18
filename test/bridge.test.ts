import assert from "node:assert/strict";
import * as http from "node:http";
import { afterEach, describe, it } from "node:test";

import { AgentBridge } from "../src/bridge/server";
import { BridgeError } from "../src/bridge/protocol";

type HttpResult = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: Record<string, unknown> | undefined;
};

type RequestOptions = {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
  token?: string;
};

function request(endpoint: string, options: RequestOptions = {}): Promise<HttpResult> {
  const url = new URL(options.path ?? "/v1/request", endpoint);
  return new Promise<HttpResult>((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.token !== undefined) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? "POST",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | undefined;
          try {
            json = JSON.parse(body) as Record<string, unknown>;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function rpc(
  endpoint: string,
  token: string | undefined,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<HttpResult> {
  return request(endpoint, {
    token,
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

const bridges: AgentBridge[] = [];

async function makeBridge(options?: ConstructorParameters<typeof AgentBridge>[0]): Promise<AgentBridge> {
  const bridge = new AgentBridge(options);
  bridges.push(bridge);
  await bridge.start();
  return bridge;
}

afterEach(() => {
  while (bridges.length > 0) {
    bridges.pop()?.dispose();
  }
});

describe("AgentBridge", () => {
  it("routes an authenticated request to its handler", async () => {
    const bridge = await makeBridge();
    let seenParams: Record<string, unknown> | undefined;
    let seenSignal: AbortSignal | undefined;
    bridge.register("echo", (params, signal) => {
      seenParams = params;
      seenSignal = signal;
      return { echoed: params.value };
    });
    const credentials = bridge.beginSession();
    assert.ok(credentials);

    const response = await rpc(credentials.endpoint, credentials.token, {
      method: "echo",
      params: { value: "hello" },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { ok: true, result: { echoed: "hello" } });
    assert.deepEqual(seenParams, { value: "hello" });
    assert.ok(seenSignal instanceof AbortSignal);
  });

  it("rejects missing and wrong credentials without running the handler", async () => {
    const bridge = await makeBridge();
    let calls = 0;
    bridge.register("echo", () => {
      calls += 1;
      return "ok";
    });
    const credentials = bridge.beginSession();
    assert.ok(credentials);

    const missing = await rpc(credentials.endpoint, undefined, { method: "echo" });
    const wrong = await rpc(credentials.endpoint, "wrong-token", { method: "echo" });
    const malformed = await rpc(credentials.endpoint, undefined, { method: "echo" }, {
      Authorization: "Basic abc",
    });

    assert.equal(missing.status, 401);
    assert.equal(wrong.status, 401);
    assert.equal(malformed.status, 401);
    assert.equal((wrong.json as { error?: { code?: string } }).error?.code, "unauthorized");
    assert.equal(calls, 0);
  });

  it("isolates two windows so credentials cannot cross-route", async () => {
    const windowA = await makeBridge();
    const windowB = await makeBridge();
    const calls: string[] = [];
    windowA.register("whoami", () => {
      calls.push("A");
      return "window-a";
    });
    windowB.register("whoami", () => {
      calls.push("B");
      return "window-b";
    });
    const credentialsA = windowA.beginSession();
    const credentialsB = windowB.beginSession();
    assert.ok(credentialsA);
    assert.ok(credentialsB);
    assert.notEqual(credentialsA.token, credentialsB.token);
    assert.notEqual(credentialsA.endpoint, credentialsB.endpoint);

    const ownA = await rpc(credentialsA.endpoint, credentialsA.token, { method: "whoami" });
    const ownB = await rpc(credentialsB.endpoint, credentialsB.token, { method: "whoami" });
    const crossed = await rpc(credentialsB.endpoint, credentialsA.token, { method: "whoami" });

    assert.deepEqual(ownA.json, { ok: true, result: "window-a" });
    assert.deepEqual(ownB.json, { ok: true, result: "window-b" });
    assert.equal(crossed.status, 401);
    assert.deepEqual(calls, ["A", "B"]);
  });

  it("rotates credentials per session and invalidates the previous channel", async () => {
    const bridge = await makeBridge();
    bridge.register("ping", () => "pong");

    const first = bridge.beginSession();
    assert.ok(first);
    const firstResponse = await rpc(first.endpoint, first.token, { method: "ping" });
    assert.deepEqual(firstResponse.json, { ok: true, result: "pong" });

    bridge.endSession();
    const afterEnd = await rpc(first.endpoint, first.token, { method: "ping" });
    assert.equal(afterEnd.status, 401);

    const second = bridge.beginSession();
    assert.ok(second);
    assert.notEqual(second.token, first.token);
    const stale = await rpc(second.endpoint, first.token, { method: "ping" });
    const fresh = await rpc(second.endpoint, second.token, { method: "ping" });
    assert.equal(stale.status, 401);
    assert.deepEqual(fresh.json, { ok: true, result: "pong" });

    const epochBefore = bridge.sessionEpoch;
    bridge.endSession();
    assert.ok(bridge.sessionEpoch > epochBefore);
    assert.equal(bridge.sessionConfirmed, false);
  });

  it("closes the listener when disposed", async () => {
    const bridge = await makeBridge();
    const credentials = bridge.beginSession();
    assert.ok(credentials);
    assert.equal(bridge.available, true);

    bridge.dispose();
    assert.equal(bridge.available, false);
    await assert.rejects(
      rpc(credentials.endpoint, credentials.token, { method: "ping" }),
      /ECONNREFUSED|socket hang up|connect/i,
    );
  });

  it("rejects malformed requests without executing handlers", async () => {
    const bridge = await makeBridge({ maxBodyBytes: 128 });
    let calls = 0;
    bridge.register("echo", () => {
      calls += 1;
      return "ok";
    });
    const credentials = bridge.beginSession();
    assert.ok(credentials);

    const malformedJson = await rpc(credentials.endpoint, credentials.token, "{not-json");
    const missingMethod = await rpc(credentials.endpoint, credentials.token, { params: {} });
    const emptyMethod = await rpc(credentials.endpoint, credentials.token, { method: "   " });
    const nonObjectParams = await rpc(credentials.endpoint, credentials.token, {
      method: "echo",
      params: ["a"],
    });
    const unknownMethod = await rpc(credentials.endpoint, credentials.token, { method: "nope" });
    const wrongType = await request(credentials.endpoint, {
      token: credentials.token,
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ method: "echo" }),
    });
    const wrongPathResponse = await request(credentials.endpoint, {
      path: "/other",
      token: credentials.token,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "echo" }),
    });
    const getResponse = await request(credentials.endpoint, {
      method: "GET",
      token: credentials.token,
    });
    const tooLarge = await rpc(credentials.endpoint, credentials.token, {
      method: "echo",
      params: { value: "x".repeat(512) },
    });

    assert.equal(malformedJson.status, 400);
    assert.equal(missingMethod.status, 400);
    assert.equal(emptyMethod.status, 400);
    assert.equal(nonObjectParams.status, 400);
    assert.equal(unknownMethod.status, 404);
    assert.equal(wrongType.status, 415);
    assert.equal(wrongPathResponse.status, 404);
    assert.equal(getResponse.status, 405);
    assert.equal(tooLarge.status, 413);
    assert.equal(calls, 0);
  });

  it("rejects browser-origin and cross-site requests", async () => {
    const bridge = await makeBridge();
    let calls = 0;
    bridge.register("echo", () => {
      calls += 1;
      return "ok";
    });
    const credentials = bridge.beginSession();
    assert.ok(credentials);

    const origins: Array<Record<string, string>> = [
      { Origin: "https://evil.example" },
      { Referer: "https://evil.example/page" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Mode": "cors" },
    ];
    for (const headers of origins) {
      const response = await rpc(credentials.endpoint, credentials.token, { method: "echo" }, headers);
      assert.equal(response.status, 403);
      assert.equal((response.json as { error?: { code?: string } }).error?.code, "forbidden");
    }
    assert.equal(calls, 0);
  });

  it("maps BridgeError codes to responses and statuses", async () => {
    const bridge = await makeBridge();
    bridge.register("conflict", () => {
      throw new BridgeError("conflict", "Document changed since it was read.");
    });
    bridge.register("boom", () => {
      throw new Error("unexpected failure");
    });
    const credentials = bridge.beginSession();
    assert.ok(credentials);

    const conflict = await rpc(credentials.endpoint, credentials.token, { method: "conflict" });
    const boom = await rpc(credentials.endpoint, credentials.token, { method: "boom" });

    assert.equal(conflict.status, 409);
    assert.deepEqual(conflict.json, {
      ok: false,
      error: { code: "conflict", message: "Document changed since it was read." },
    });
    assert.equal(boom.status, 500);
    assert.deepEqual(boom.json, {
      ok: false,
      error: { code: "internal_error", message: "unexpected failure" },
    });
  });

  it("marks the session confirmed only after the agent extension says hello", async () => {
    const bridge = await makeBridge();
    const credentials = bridge.beginSession();
    assert.ok(credentials);
    assert.equal(bridge.sessionConfirmed, false);

    const hello = await rpc(credentials.endpoint, credentials.token, { method: "bridge.hello" });
    assert.equal(hello.status, 200);
    assert.deepEqual(hello.json, { ok: true, result: { ok: true, version: 1 } });
    assert.equal(bridge.sessionConfirmed, true);

    const next = bridge.beginSession();
    assert.ok(next);
    assert.equal(bridge.sessionConfirmed, false);
  });

  it("rejects a request whose session changes while the body is being read", async () => {
    const bridge = await makeBridge();
    let calls = 0;
    bridge.register("echo", () => {
      calls += 1;
      return "ok";
    });
    const credentials = bridge.beginSession();
    assert.ok(credentials);
    const url = new URL(credentials.endpoint);

    const responsePromise = new Promise<HttpResult>((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: "/v1/request",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${credentials.token}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            let json: Record<string, unknown> | undefined;
            try {
              json = JSON.parse(body) as Record<string, unknown>;
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
          });
        },
      );
      req.on("error", reject);
      req.write('{"method":"echo"');
      setTimeout(() => {
        bridge.endSession();
        bridge.beginSession();
        req.end("}");
      }, 50);
    });

    const response = await responsePromise;
    assert.equal(response.status, 401);
    assert.equal((response.json as { error?: { code?: string } }).error?.code, "unauthorized");
    assert.equal(calls, 0);
  });

  it("aborts in-flight handlers when the session ends", async () => {
    const bridge = await makeBridge();
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let aborted = false;
    bridge.register("slow", (_params, signal) => {
      started?.();
      return new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve("aborted");
          },
          { once: true },
        );
      });
    });
    const credentials = bridge.beginSession();
    assert.ok(credentials);

    const pending = rpc(credentials.endpoint, credentials.token, { method: "slow" });
    await startedPromise;
    bridge.endSession();
    const response = await pending;

    assert.equal(aborted, true);
    assert.equal(response.status, 409);
    assert.equal((response.json as { error?: { code?: string } }).error?.code, "canceled");
  });
});
