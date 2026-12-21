// Server-only Intelligence Cloud client for a Next.js app (route handlers, server actions).
// One client per process. It uses a frontline user's own API key (IC_USER_API_KEY): no sign-in, no tokens.
// Without the key it signs in with IC_USER_EMAIL and IC_USER_PASSWORD (deprecated; retired 31 March 2027).
import "server-only";
import { Client } from "@intelligence-cloud/sdk";

const globalForIc = globalThis as unknown as { icClient?: Client };

export const ic =
  globalForIc.icClient ??
  (process.env.IC_USER_API_KEY
    ? new Client({ apiKey: process.env.IC_USER_API_KEY, userAgent: "riverbend-portal/1.0" })
    : new Client({
        email: process.env.IC_USER_EMAIL!,
        password: process.env.IC_USER_PASSWORD!,
        userAgent: "riverbend-portal/1.0",
      }));

if (process.env.NODE_ENV !== "production") globalForIc.icClient = ic;
