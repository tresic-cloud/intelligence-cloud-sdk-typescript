// The packed tarball, installed into a temporary project: both module formats resolve the testing entry,
// the main bundle does not contain the fake, errors pass `instanceof` across formats, and TypeScript
// finds the testing entry's types under each module resolution setting.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
let work = "";
let app = "";

const run = (cmd: string, args: string[], cwd: string) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "ic-pack-"));
  app = join(work, "app");
  mkdirSync(app);
  run("npm", ["run", "build"], root);
  run("npm", ["pack", "--pack-destination", work], root);
  const tgz = readdirSync(work).find((f) => f.endsWith(".tgz"))!;
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "pack-test", private: true, type: "module" }));
  run("npm", ["install", "--offline", "--no-audit", "--no-fund", join(work, tgz)], app);
}, 240_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("the packed tarball", () => {
  it("resolves the testing entry in ESM and CommonJS, and the main entry does not hold the fake", () => {
    writeFileSync(
      join(app, "resolve.mjs"),
      `import * as main from "@intelligence-cloud/sdk";
import * as testing from "@intelligence-cloud/sdk/testing";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const cm = require("@intelligence-cloud/sdk");
const ct = require("@intelligence-cloud/sdk/testing");
console.log(JSON.stringify([typeof testing.FakeAPI, typeof ct.FakeAPI, "FakeAPI" in main, "FakeAPI" in cm, main.SDK_VERSION]));
`,
    );
    expect(JSON.parse(run("node", ["resolve.mjs"], app))).toEqual(["function", "function", false, false, "0.3.0"]);
  });

  it("errors pass instanceof across module formats (a CommonJS fake, an ESM application)", () => {
    writeFileSync(
      join(app, "fake-cjs.cjs"),
      `const { FakeAPI } = require("@intelligence-cloud/sdk/testing");
module.exports = { make: (role) => new FakeAPI({ role }) };
`,
    );
    writeFileSync(
      join(app, "across.mjs"),
      `import { createRequire } from "node:module";
import { AccountError, ApiError, ConflictError, IntelligenceCloudError, NetworkError, NotFoundError, ValidationError, FilterError, InvalidRequestError } from "@intelligence-cloud/sdk";
const { make } = createRequire(import.meta.url)("./fake-cjs.cjs");
const out = {};
const catching = (p) => p.then(() => null, (e) => e);
// a 404 and a network failure from the user-login fake
const user = make("user");
const unknown = await catching(user.client({ role: "user" }).conversations.brief("missing-call"));
out.notFound = [unknown instanceof NotFoundError, unknown instanceof ApiError, unknown instanceof IntelligenceCloudError, unknown instanceof ConflictError];
user.networkDown();
const down = await catching(user.client({ role: "user", maxRetries: 0 }).conversations.calls());
out.network = [down instanceof NetworkError, down instanceof ApiError, down instanceof IntelligenceCloudError];
// an AccountError, with find()
const admin = make("admin");
const seeded = await admin.seedCustomer();
const c = admin.client({ role: "admin" });
admin.failWrite(2);
const stopped = await catching(c.accounts.addBaseUser(seeded.customer, { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" }, { team: seeded.customer.teams[0], line: "2109" }));
out.account = [stopped instanceof AccountError, stopped instanceof IntelligenceCloudError, stopped.find(ValidationError) !== undefined, stopped.find(ConflictError) === undefined];
out.alias = [FilterError === InvalidRequestError, new InvalidRequestError("x") instanceof FilterError];
console.log(JSON.stringify(out));
`,
    );
    const out = JSON.parse(run("node", ["across.mjs"], app));
    expect(out.notFound).toEqual([true, true, true, false]);
    expect(out.network).toEqual([true, true, true]);
    expect(out.account).toEqual([true, true, true, true]);
    expect(out.alias).toEqual([true, true]);
  });

  it.each([
    ["node", { module: "commonjs", moduleResolution: "node" }],
    ["node16", { module: "node16", moduleResolution: "node16" }],
    ["bundler", { module: "esnext", moduleResolution: "bundler" }],
  ])("TypeScript resolves the testing entry's types under moduleResolution %s", (name, opts) => {
    writeFileSync(join(app, `use-${name}.ts`), `import { FakeAPI } from "@intelligence-cloud/sdk/testing";\nimport { Client } from "@intelligence-cloud/sdk";\nconst api = new FakeAPI();\nconst c: Client = api.client({ role: "admin" });\nvoid c;\n`);
    writeFileSync(join(app, `tsconfig.${name}.json`), JSON.stringify({ compilerOptions: { ...opts, target: "es2022", strict: true, skipLibCheck: true, noEmit: true, types: [] }, files: [`use-${name}.ts`] }));
    const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
    expect(() => run("node", [tsc, "-p", `tsconfig.${name}.json`], app)).not.toThrow();
  });
}, 240_000);
