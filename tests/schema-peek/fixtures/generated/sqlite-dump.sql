PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, bio, "group" TEXT DEFAULT 'SQLITE_DEFAULT_CANARY');
INSERT INTO authors VALUES(1,'SQLITE_INSERT_CANARY','it''s; CREATE TABLE ghost(x)','SQLITE_DEFAULT_CANARY');
CREATE TABLE IF NOT EXISTS "book list" (
  isbn TEXT NOT NULL,
  author_id INTEGER REFERENCES authors(id) ON DELETE SET NULL,
  title TEXT CHECK (title <> 'SQLITE_CHECK_CANARY'),
  price REAL,
  full_title TEXT GENERATED ALWAYS AS (title || ' SQLITE_GEN_CANARY') VIRTUAL,
  PRIMARY KEY (isbn, author_id)
) WITHOUT ROWID;
INSERT INTO "book list" VALUES('978-SQLITE_ISBN_CANARY',1,unistr('Line one\u000aline two'),9.5);
INSERT INTO "book list" VALUES('x',1,'SQLITE_TRIGGER_CANARY',NULL);
PRAGMA writable_schema=ON;
CREATE TABLE IF NOT EXISTS sqlite_sequence(name,seq);
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES('authors',1);
CREATE VIEW cheap_books AS SELECT b.title, a.name AS author FROM "book list" b JOIN authors a ON a.id = b.author_id WHERE price < 10;
CREATE TRIGGER authors_ai AFTER INSERT ON authors BEGIN INSERT INTO "book list"(isbn, author_id, title) VALUES ('x', new.id, 'SQLITE_TRIGGER_CANARY'); END;
CREATE INDEX book_title ON "book list"(title COLLATE NOCASE DESC);
CREATE UNIQUE INDEX book_price ON "book list"(price) WHERE price > 0;
PRAGMA writable_schema=OFF;
COMMIT;
