// Injects a payload into assets/template.html's single data slot.
import { readFileSync } from "node:fs";
import type { Payload } from "./types";

const SLOT = "__DATA__";
const TEMPLATE = new URL("../../assets/template.html", import.meta.url);

/** JSON that is safe inside <script type="application/json">: no "<", no raw U+2028/U+2029. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function render(payload: Payload, template = readFileSync(TEMPLATE, "utf8")): string {
  const count = template.split(SLOT).length - 1;
  if (count !== 1) throw new Error(`template must contain the ${SLOT} slot exactly once (found ${count})`);
  const html = template.replace(SLOT, () => scriptJson(payload));
  if (html.split(SLOT).length - 1 !== (JSON.stringify(payload).split(SLOT).length - 1)) throw new Error(`${SLOT} slot remained after render`);
  return html;
}
