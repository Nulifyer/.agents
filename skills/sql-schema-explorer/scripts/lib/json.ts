// Strict JSON parser that reports line/column and duplicate object keys (JSON.parse does neither).

export class JsonError extends Error {
  readonly line: number;
  readonly column: number;
  constructor(message: string, line: number, column: number) {
    super(`${message} at line ${line}, column ${column}`);
    this.line = line;
    this.column = column;
  }
}

export interface ParsedJson { value: unknown; duplicates: string[] }

export function parseJson(text: string): ParsedJson {
  let i = 0;
  const duplicates: string[] = [];
  const fail = (message: string): never => {
    const before = text.slice(0, i);
    const line = before.split("\n").length;
    const column = i - before.lastIndexOf("\n");
    throw new JsonError(message, line, column);
  };
  const ws = () => { while (i < text.length && /[ \t\r\n\uFEFF]/.test(text.charAt(i))) i++; };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") i++;
      else if (text.charCodeAt(i) < 0x20) fail("control character in string");
      i++;
    }
    if (i >= text.length) { i = start; fail("unterminated string"); }
    i++;
    try { return JSON.parse(text.slice(start, i)); } catch { i = start; return fail("invalid string escape"); }
  };
  const value = (path: string): unknown => {
    ws();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const out: Record<string, unknown> = {};
      ws();
      if (text[i] === "}") { i++; return out; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("expected a quoted key");
        const key = str();
        if (key === "__proto__") fail('"__proto__" is not allowed as a key');
        if (Object.hasOwn(out, key)) duplicates.push(path ? `${path}.${key}` : key);
        ws();
        if (text[i] !== ":") fail("expected ':'");
        i++;
        out[key] = value(path ? `${path}.${key}` : key);
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return out; }
        fail("expected ',' or '}'");
      }
    }
    if (ch === "[") {
      i++;
      const out: unknown[] = [];
      ws();
      if (text[i] === "]") { i++; return out; }
      for (;;) {
        out.push(value(`${path}[${out.length}]`));
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return out; }
        fail("expected ',' or ']'");
      }
    }
    if (ch === '"') return str();
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!literal) return fail(ch === undefined ? "unexpected end of input" : `unexpected character ${JSON.stringify(ch)}`);
    i += literal[0].length;
    return JSON.parse(literal[0]);
  };
  const result = value("");
  ws();
  if (i < text.length) fail("unexpected text after the JSON value");
  return { value: result, duplicates };
}
