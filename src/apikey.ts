// Intelligence Cloud API keys: the shape and checksum check made before any request, and the redaction of
// keys in every string the SDK produces.
//
//     icl_<env>_<12-character lookup id>_<43-character secret>_<6-character checksum>
//
// env is live, stg or dev; every part is base62 (0-9, A-Z, a-z). The checksum is the CRC-32 (IEEE) of the text
// before the last underscore, written in base62 and left-padded with "0" to 6 characters.

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ENVIRONMENTS = new Set(["live", "stg", "dev"]);
const PART = /^[0-9A-Za-z]+$/;
const LOOKUP_LEN = 12;
const SECRET_LEN = 43;
const CHECKSUM_LEN = 6;

let crcTable: Uint32Array | null = null;

function crc32(text: string): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(text)) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function base62(n: number, width: number): string {
  let out = "";
  while (n > 0) {
    out = ALPHABET[n % 62] + out;
    n = Math.floor(n / 62);
  }
  return out.padStart(width, "0");
}

/** The checksum part of a key whose other parts are `body` (`icl_<env>_<lookup id>_<secret>`). */
export function apiKeyChecksum(body: string): string {
  return base62(crc32(body), CHECKSUM_LEN);
}

/** True when `value` has the shape of an Intelligence Cloud API key and its checksum is right. Nothing is sent. */
export function isApiKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split("_");
  if (parts.length !== 5) return false;
  const [prefix, env, lookup, secret, checksum] = parts as [string, string, string, string, string];
  if (prefix !== "icl" || !ENVIRONMENTS.has(env)) return false;
  if (lookup.length !== LOOKUP_LEN || secret.length !== SECRET_LEN || checksum.length !== CHECKSUM_LEN) return false;
  if (!PART.test(lookup) || !PART.test(secret) || !PART.test(checksum)) return false;
  return apiKeyChecksum(`icl_${env}_${lookup}_${secret}`) === checksum;
}

const KEY_TEXT = /icl_[A-Za-z0-9]+_[A-Za-z0-9_]*/g;

/**
 * `text` with every API key replaced: a well-formed key keeps its environment and lookup id
 * (`icl_live_AbC123dEf456_[REDACTED]`), anything else that starts `icl_` becomes `icl_[REDACTED]`.
 */
export function redactKeys(text: string): string {
  if (typeof text !== "string" || !text.includes("icl_")) return text;
  return text.replace(KEY_TEXT, (m) => {
    if (isApiKey(m)) {
      const [, env, lookup] = m.split("_");
      return `icl_${env}_${lookup}_[REDACTED]`;
    }
    return "icl_[REDACTED]";
  });
}

// Operations of the published API that no key will ever use: the platform answers 403 API_KEY_NOT_ALLOWED. The
// client refuses them before sending anything. Other refusals (a route the platform has not opened to keys yet)
// come from the platform's answer, so the client never blocks a route once it is opened. The same list in every SDK.
// /me/webhooks manages the signed-in person's own webhooks: a key is not a person.
const REFUSED_OPERATIONS = new Set(["login", "logout", "refresh", "getCompaniesMfaSummary", "listMyWebhooks", "createMyWebhook"]);
// Body fields no key may set, per operation.
const REFUSED_FIELDS: Record<string, readonly string[]> = { updateCompany: ["mfa_enforced"] };

/** True when a key may not make this request. */
export function refusedWithKey(operationId: string, body: unknown): boolean {
  if (REFUSED_OPERATIONS.has(operationId)) return true;
  const fields = REFUSED_FIELDS[operationId];
  return !!fields && !!body && typeof body === "object" && fields.some((f) => f in (body as object));
}
