// A small fetch mock for transport-level tests: one handler answers every request, and a log keeps them.
import { Client, MemoryTokenStore, type Tokens } from "../../src/index.js";

export const UID = "0193b6d0-0000-7a3b-8c4d-000000000001";

export interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}

export type Handler = (r: Seen) => Response | Promise<Response>;

export const jsonResponse = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const tokenBody = (n: number) => ({
  access_token: `A${n}`,
  refresh_token: `R${n}`,
  token_type: "Bearer",
  expires_in: 900,
  user: { id: UID, role: "frontline_user" },
});

export const loginOk = () => jsonResponse(200, tokenBody(1));

/** A failure of fetch itself, with the error code undici and Node set on the cause. */
export function fetchFailure(code: string, syscall = "connect"): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code, syscall }) });
}

export function makeClient(handler: Handler, options: Record<string, unknown> = {}) {
  const requests: Seen[] = [];
  const sleeps: number[] = [];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const seen: Seen = { method: init.method ?? "GET", path: url.pathname.replace(/^\/api\/v1/, ""), headers, body: init.body ? JSON.parse(String(init.body)) : undefined };
    requests.push(seen);
    return handler(seen);
  };
  const client = new Client({
    email: "a@example.com",
    password: "pw",
    fetch: fetchFn as typeof fetch,
    sleep: async (ms: number) => void sleeps.push(ms),
    random: () => 0.5,
    ...options,
  } as never);
  return { client, requests, sleeps };
}

export function storeWith(tokens: Tokens): MemoryTokenStore {
  const s = new MemoryTokenStore();
  s.set(tokens);
  return s;
}
