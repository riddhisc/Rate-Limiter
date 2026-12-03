import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleCheck, handleRelease, type HandlerDeps, type HttpResult } from "./handlers.js";
import type { CheckRequest } from "./types.js";

export interface TestApi {
  readonly url: string;
  readonly port: number;
  /** Simulates a slow API (e.g. Redis latency spike) for every request. */
  setDelayMs(ms: number): void;
  /** Drops all connections and stops listening, like a crashed process. */
  kill(): Promise<void>;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The real request handlers served over plain node:http, for integration tests that must kill
 * and restart "the API" without Fastify. Not used in production (see server.ts).
 */
export async function startTestApi(deps: HandlerDeps, port = 0): Promise<TestApi> {
  let delayMs = 0;
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      let result: HttpResult;
      try {
        const authorization = req.headers.authorization;
        if (req.method === "POST" && req.url === "/v1/check") {
          result = await handleCheck(deps, {
            authorization,
            body: (await readJson(req)) as CheckRequest,
          });
        } else if (req.method === "POST" && req.url === "/v1/check/release") {
          result = await handleRelease(deps, {
            authorization,
            lease: ((await readJson(req)) as { lease: string }).lease,
          });
        } else {
          result = { status: 404, headers: {}, body: { error: "not_found" } };
        }
      } catch {
        result = { status: 400, headers: {}, body: { error: "bad_request" } };
      }
      res.writeHead(result.status, { "content-type": "application/json", ...result.headers });
      res.end(result.body === null ? undefined : JSON.stringify(result.body));
    })();
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actual = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(actual)}`,
    port: actual,
    setDelayMs: (ms) => {
      delayMs = ms;
    },
    kill: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
