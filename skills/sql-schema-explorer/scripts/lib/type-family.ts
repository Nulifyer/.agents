// Groups SQL and CLR types that can hold the same key, so a join between unlike columns can be flagged.

const NUMERIC = /^(?:u?int(?:eger)?(?:2|4|8|16|32|64|128)?|(?:tiny|small|medium|big)int|(?:small|big)?serial|s?byte|u?short|u?long|bit|bool(?:ean)?|dec(?:imal)?|numeric|number|float(?:4|8)?|real|single|double(?: precision)?|(?:small)?money)$/;

/** `numeric`, `string`, `uuid`, or the type name without its size. Arrays match only arrays of the same type. */
export function typeFamily(type: string): string {
  const name = type.toLowerCase().replace(/\([^)]*\)/g, "").replace(/ (?:unsigned|signed|zerofill)\b/g, "").replace(/\?$/, "").replace(/\s+/g, " ").trim();
  if (name.endsWith("[]")) return name;
  if (NUMERIC.test(name)) return "numeric";
  if (/char|text|string|clob|^enum$/.test(name)) return "string";
  if (/^(?:uniqueidentifier|uuid|guid)$/.test(name)) return "uuid";
  return name;
}
