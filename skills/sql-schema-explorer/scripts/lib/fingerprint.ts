import { createHash } from "node:crypto";
import type { Payload, Schema } from "./types.ts";

/** JSON with object keys sorted, so equal values always serialize the same way. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const object = value as Record<string, unknown>;
  const entries = Object.keys(object).sort().filter((k) => object[k] !== undefined);
  return `{${entries.map((k) => `${JSON.stringify(k)}:${stableStringify(object[k])}`).join(",")}}`;
}

/** sha1 of the full normalized schema (before exclusions; includes moduleJoins and discriminators; no module text exists in it). */
export function fingerprint(schema: Schema): string {
  return createHash("sha1").update(stableStringify(schema)).digest("hex");
}

/** sha1 of the accepted code evidence embedded in the payload. */
export function codeFingerprint(evidence: NonNullable<Payload["evidence"]>): string {
  return createHash("sha1").update(stableStringify(evidence)).digest("hex");
}
