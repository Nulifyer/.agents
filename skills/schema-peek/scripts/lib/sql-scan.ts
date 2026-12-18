// Splits SQL text into statements as it streams in. Keeps only statements that can define structure, with comments
// removed and every string literal emptied, and skips data (INSERT values, COPY rows) without holding it.

/** A kept statement: CREATE, ALTER, DROP or COPY, with comments as spaces and string literals as ''. */
export type SqlStatement = { text: string; line: number };

export type SqlScanner = {
  push: (chunk: string) => void;
  /** Ends the input. True when it ended inside a string, comment or quoted identifier. */
  end: () => boolean;
};

const KEPT = new Set(["CREATE", "ALTER", "DROP", "COPY"]);
const DATA = new Set(["INSERT", "REPLACE", "UPSERT"]);
/** Statements whose body may hold the delimiter between BEGIN and END: procedures, functions and triggers. */
const BODY_WORDS = new Set(["PROCEDURE", "PROC", "FUNCTION", "TRIGGER"]);
const NOT_BLOCK_BEGIN = new Set(["TRAN", "TRANSACTION", "DISTRIBUTED", "DEFERRED", "IMMEDIATE", "EXCLUSIVE", "WORK"]);
/** Characters a delimiter, GO line, word or dollar tag may need to see past the current one. */
const WINDOW = 4096;

const CODE = 0;
const LINE_COMMENT = 1;
const BLOCK_COMMENT = 2;
const STRING = 3;
const IDENTIFIER = 4;
const DOLLAR = 5;
const COPY_ROWS = 6;

function isWordStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
}

function isWordPart(code: number): boolean {
  return isWordStart(code) || (code >= 48 && code <= 57) || code === 36;
}

const GO_LINE = /GO(?:[ \t]+\d+)?[ \t]*(?:--[^\n]*)?(?=\r?\n|$)/iy;
const DELIMITER_LINE = /DELIMITER[ \t]+(\S+)[^\n]*/iy;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/y;
const BRACKETED = /\[[^\]'\n]*\]/y;
const NEXT_WORD = /[ \t]*([A-Za-z_]+)/y;
const COPY_FROM_STDIN = /\bFROM\s+STDIN\b/i;

/**
 * `mysql` turns on MySQL lexing: backslash escapes in strings, # comments, and double quotes as strings. It also turns
 * on when a backtick or a versioned comment (/*!40101 ... *\/) appears. `onData` hears of each statement that holds rows.
 */
export function sqlScanner(onStatement: (statement: SqlStatement) => void, onData: (line: number) => void, mysqlAtStart: boolean): SqlScanner {
  let mysql = mysqlAtStart;
  let delimiter = ";";
  let line = 1;
  let lineStart = true;
  let mode = CODE;
  let quote = 0;
  let backslash = false;
  let commentDepth = 0;
  let versioned = 0;
  let dollarTag = "";
  let carry = "";

  // The statement being read.
  let started = false;
  let kind: "keep" | "skip" | "data" = "skip";
  let words: string[] = [];
  let statementLine = 0;
  let pieces: string[] = [];
  let pieceStart = -1;
  let depth = 0;
  let body = false;
  let blockDepth = 0;

  const run = (buffer: string, final: boolean): void => {
    const limit = final ? buffer.length : buffer.length - WINDOW;
    let index = 0;
    const flush = (at: number): void => {
      if (kind === "keep" && pieceStart >= 0) pieces.push(buffer.slice(pieceStart, at));
      pieceStart = -1;
    };
    const resume = (at: number): void => {
      if (kind === "keep") pieceStart = at;
    };
    const endStatement = (at: number): void => {
      flush(at);
      if (started && kind === "keep") {
        const text = pieces.join("");
        if (/^COPY\b/i.test(text)) {
          if (COPY_FROM_STDIN.test(text)) {
            onData(statementLine);
            mode = COPY_ROWS;
          }
        } else onStatement({ text, line: statementLine });
      }
      started = false;
      kind = "skip";
      words = [];
      pieces = [];
      pieceStart = -1;
      depth = 0;
      body = false;
      blockDepth = 0;
    };
    // A string literal is kept as '' whatever its quote, so no value reaches the parser.
    const openString = (at: number, quoteCode: number): void => {
      flush(at);
      if (kind === "keep") pieces.push("'");
      mode = STRING;
      quote = quoteCode;
    };
    const countLines = (from: number, to: number): void => {
      for (let at = buffer.indexOf("\n", from); at >= 0 && at < to; at = buffer.indexOf("\n", at + 1)) line++;
    };
    const startWord = (word: string, at: number): void => {
      const upper = word.toUpperCase();
      started = true;
      statementLine = line;
      words = [upper];
      kind = KEPT.has(upper) ? "keep" : DATA.has(upper) ? "data" : "skip";
      if (kind === "data") onData(line);
      if (kind === "keep") pieceStart = at;
    };
    while (index < limit) {
      const code = buffer.charCodeAt(index);
      if (mode === CODE) {
        if (code === 10) {
          line++;
          lineStart = true;
          index++;
          continue;
        }
        if (code === 32 || code === 9 || code === 13) {
          index++;
          continue;
        }
        const atLineStart = lineStart;
        lineStart = false;
        if (atLineStart && (code === 71 || code === 103)) {
          GO_LINE.lastIndex = index;
          if (GO_LINE.test(buffer)) {
            endStatement(index);
            index = GO_LINE.lastIndex;
            continue;
          }
        }
        if (!started && (code === 68 || code === 100)) {
          DELIMITER_LINE.lastIndex = index;
          const match = DELIMITER_LINE.exec(buffer);
          if (match) {
            delimiter = match[1] as string;
            index = DELIMITER_LINE.lastIndex;
            continue;
          }
        }
        if (code === delimiter.charCodeAt(0) && (delimiter.length === 1 || buffer.startsWith(delimiter, index)) && blockDepth === 0) {
          endStatement(index);
          index += delimiter.length;
          continue;
        }
        const next = buffer.charCodeAt(index + 1);
        if (code === 39) {
          const previous = buffer.charCodeAt(index - 1);
          backslash = mysql || ((previous === 69 || previous === 101) && !isWordPart(buffer.charCodeAt(index - 2)));
          openString(index, 39);
          index++;
          continue;
        }
        if (code === 34 && mysql) {
          backslash = true;
          openString(index, 34);
          index++;
          continue;
        }
        // [name] is a SQL Server identifier only when it holds no quote; PostgreSQL's arr['key'] is code with a string.
        BRACKETED.lastIndex = index;
        if (code === 34 || code === 96 || (code === 91 && !mysql && BRACKETED.test(buffer))) {
          if (code === 96) mysql = true;
          mode = IDENTIFIER;
          quote = code === 91 ? 93 : code;
          index++;
          continue;
        }
        if ((code === 45 && next === 45) || (code === 35 && mysql)) {
          flush(index);
          mode = LINE_COMMENT;
          index++;
          continue;
        }
        if (code === 47 && next === 42) {
          const marker = /\/\*M?!\d*/y;
          marker.lastIndex = index;
          flush(index);
          if (marker.test(buffer)) {
            // A MySQL versioned comment holds statements: its markers are dropped and its text is read.
            mysql = true;
            versioned++;
            index = marker.lastIndex;
            if (kind === "keep") pieces.push(" ");
            resume(index);
          } else {
            mode = BLOCK_COMMENT;
            commentDepth = 1;
            index += 2;
          }
          continue;
        }
        if (code === 42 && next === 47 && versioned > 0) {
          flush(index);
          if (kind === "keep") pieces.push(" ");
          versioned--;
          index += 2;
          resume(index);
          continue;
        }
        if (code === 36 && !mysql && !isWordPart(buffer.charCodeAt(index - 1))) {
          DOLLAR_TAG.lastIndex = index;
          const match = DOLLAR_TAG.exec(buffer);
          if (match) {
            flush(index);
            if (kind === "keep") pieces.push("''");
            dollarTag = match[0];
            mode = DOLLAR;
            index += dollarTag.length;
            continue;
          }
        }
        if (code === 40) depth++;
        else if (code === 41) depth = Math.max(0, depth - 1);
        if (!isWordStart(code) || isWordPart(buffer.charCodeAt(index - 1))) {
          index++;
          continue;
        }
        let end = index + 1;
        while (end < buffer.length && isWordPart(buffer.charCodeAt(end))) end++;
        if (kind === "data" && !atLineStart) {
          index = end;
          continue;
        }
        const word = buffer.slice(index, end);
        const upper = word.toUpperCase();
        if (started && atLineStart && depth === 0 && !body) {
          // A T-SQL script may leave out both ; and GO between statements; a line that starts one ends the last.
          NEXT_WORD.lastIndex = end;
          const following = NEXT_WORD.exec(buffer)?.[1]?.toUpperCase() ?? "";
          const starts = upper === "CREATE" || upper === "INSERT" || ((upper === "ALTER" || upper === "DROP") && (following === "TABLE" || following === "VIEW"));
          if (starts) endStatement(index);
        }
        if (!started) startWord(word, index);
        else if (words.length < 8) {
          words.push(upper);
          if (BODY_WORDS.has(upper) && (words[0] === "CREATE" || words[0] === "ALTER")) body = true;
        }
        if (body) {
          if (upper === "BEGIN") {
            NEXT_WORD.lastIndex = end;
            const following = NEXT_WORD.exec(buffer)?.[1]?.toUpperCase() ?? "";
            if (!NOT_BLOCK_BEGIN.has(following)) blockDepth++;
          } else if (upper === "CASE") blockDepth++;
          else if (upper === "END") blockDepth = Math.max(0, blockDepth - 1);
        }
        index = end;
        continue;
      }
      if (mode === STRING) {
        if (code === 92 && backslash) {
          if (buffer.charCodeAt(index + 1) === 10) line++;
          index += 2;
          continue;
        }
        if (code === 10) line++;
        if (code === quote) {
          if (buffer.charCodeAt(index + 1) === quote) {
            index += 2;
            continue;
          }
          mode = CODE;
          if (kind === "keep") pieces.push("'");
          resume(index + 1);
        }
        index++;
        continue;
      }
      if (mode === IDENTIFIER) {
        if (code === 10) line++;
        if (code === quote) {
          if (buffer.charCodeAt(index + 1) === quote) {
            index += 2;
            continue;
          }
          mode = CODE;
        }
        index++;
        continue;
      }
      if (mode === LINE_COMMENT) {
        const newline = buffer.indexOf("\n", index);
        if (newline < 0 || newline >= limit) {
          index = limit;
          continue;
        }
        if (kind === "keep") pieces.push(" ");
        mode = CODE;
        index = newline;
        resume(index);
        continue;
      }
      if (mode === BLOCK_COMMENT) {
        if (code === 10) line++;
        if (code === 42 && buffer.charCodeAt(index + 1) === 47) {
          index += 2;
          if (--commentDepth === 0) {
            mode = CODE;
            if (kind === "keep") pieces.push(" ");
            resume(index);
          }
          continue;
        }
        // PostgreSQL and SQLite nest block comments; MySQL does not.
        if (code === 47 && buffer.charCodeAt(index + 1) === 42 && !mysql) {
          commentDepth++;
          index += 2;
          continue;
        }
        index++;
        continue;
      }
      if (mode === DOLLAR) {
        const close = buffer.indexOf(dollarTag, index);
        const stop = close < 0 || close >= limit ? limit : close;
        countLines(index, stop);
        if (stop === close) {
          mode = CODE;
          index = close + dollarTag.length;
          resume(index);
        } else index = stop;
        continue;
      }
      // COPY rows: whole lines up to one that is exactly \. are data, read without looking inside.
      if (lineStart && code === 92 && buffer.charCodeAt(index + 1) === 46) {
        const after = buffer.charCodeAt(index + 2);
        if (after === 10 || (after === 13 && buffer.charCodeAt(index + 3) === 10) || (final && index + 2 >= buffer.length)) {
          mode = CODE;
          index += 2;
          continue;
        }
      }
      const newline = buffer.indexOf("\n", index);
      if (newline < 0 || newline >= limit) {
        lineStart = false;
        index = limit;
        continue;
      }
      line++;
      lineStart = true;
      index = newline + 1;
    }
    if (kind === "keep" && pieceStart >= 0) {
      pieces.push(buffer.slice(pieceStart, index));
      pieceStart = 0;
    }
    carry = buffer.slice(index);
  };

  return {
    push: (chunk) => {
      const buffer = carry + chunk;
      if (buffer.length > WINDOW) run(buffer, false);
      else carry = buffer;
    },
    end: () => {
      run(carry, true);
      carry = "";
      const open = mode === STRING || mode === IDENTIFIER || mode === BLOCK_COMMENT || mode === DOLLAR;
      // The last statement may lack its delimiter.
      if (started && kind === "keep") {
        const text = pieces.join("");
        if (!/^COPY\b/i.test(text)) onStatement({ text, line: statementLine });
      }
      return open;
    },
  };
}
