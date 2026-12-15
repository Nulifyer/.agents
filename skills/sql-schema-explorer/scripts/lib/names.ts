// Naming conventions: word splitting, singular forms, and loose comparison of class, property, table, and column names.

export const words = (name: string): string[] =>
  name.split(/[_\s]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).filter(Boolean);

export const singular = (word: string): string => {
  const w = word.toLowerCase();
  if (w.length <= 3 || /(?:ss|us|[sx]is|^(?:alias|canvas|atlas|bias|news|series|species|lens))$/.test(w)) return w; // analysis and axis, but emojis and wikis
  if (w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (/(?:x|ch|sh|z|ss|(?<![ao])us)es$/.test(w)) return w.slice(0, -2); // statuses and addresses, but houses and clauses
  return w.replace(/s$/, "");
};

/** Letters and digits only, lower case: `author_id`, `authorId`, and `AuthorID` are equal. */
export const squash = (s: string): string => s.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/** `squash` with the last word in the singular: `Order_Lines` and `OrderLine` are equal. */
export const squashSingular = (name: string): string => {
  const w = words(name), last = w.pop();
  return last === undefined ? "" : squash([...w, singular(last)].join(""));
};

const IRREGULAR: Record<string, string> = { people: "person", children: "child", men: "man", women: "woman", indices: "index", aliases: "alias", canvases: "canvas", analyses: "analysis" };

/** Key under which a model class and its table meet: `Person` and `people`, `OrderStatus` and `order_statuses`. */
export const modelKey = (name: string): string => {
  const w = words(name), last = w.pop()?.toLowerCase();
  return last === undefined ? "" : squash([...w, IRREGULAR[last] ?? singular(last)].join(""));
};

export const snake = (name: string): string => words(name).join("_").toLowerCase();
