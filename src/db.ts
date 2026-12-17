import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

/**
 * The holdings store. Everything in it is a copy (PLAN.md, "Copies follow feeds"), except former_keys:
 * - zotero_items mirrors the Zotero libraries, kept current by library version (src/sync.ts), and
 *   zotero_deletions the keys Zotero deleted from them, so corpus-mcp and quote-mcp can sync from here as they
 *   would from Zotero (src/zotero-api.ts);
 * - feeds holds each feed's last good snapshot, its ETag, and when it last answered (src/feeds.ts);
 * - works, work_keys, holdings, and works_fts are rebuilt from those after every refresh (src/works.ts);
 * - checks and check_findings hold the last cross-service checks (src/checks.ts), and zotero_readers who last
 *   read /zotero; all of them refill themselves after a restore, though a finding's first_seen starts over;
 * - check_dismissals records findings a person judged acceptable, with their reason (src/worklist.ts). Like
 *   former_keys, it can't be rebuilt from the sources;
 * - former_keys records interim keys (calibre:…, quote:…, reading:…) whose work was later filed in Zotero, and citekeys a
 *   work no longer has, so they keep resolving. It can't be rebuilt from the sources, so back it up with the rest.
 */

export type DB = Database.Database;

export const SCHEMA_VERSION = 5;

const worksTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('zotero', 'calibre', 'quote', 'reading')),
  item_type TEXT, title TEXT NOT NULL, creators TEXT NOT NULL DEFAULT '[]', year TEXT, citekey TEXT, isbns TEXT NOT NULL DEFAULT '[]',
  -- What stands in the way of citing it (not_in_zotero, no_citekey, ambiguous_edition), and the candidate items of an ambiguous one.
  blockers TEXT NOT NULL DEFAULT '[]', candidates TEXT NOT NULL DEFAULT '[]'
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS zotero_items (
  library TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, item_type TEXT NOT NULL, parent_key TEXT,
  deleted INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, PRIMARY KEY (library, key)
);
CREATE INDEX IF NOT EXISTS zotero_items_type ON zotero_items (library, item_type);
CREATE INDEX IF NOT EXISTS zotero_items_parent ON zotero_items (library, parent_key);
CREATE INDEX IF NOT EXISTS zotero_items_version ON zotero_items (library, version);
-- Keys Zotero deleted for good (emptied from the trash), at the library version the sync learned of them.
CREATE TABLE IF NOT EXISTS zotero_deletions (
  library TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (library, key)
);
CREATE INDEX IF NOT EXISTS zotero_deletions_version ON zotero_deletions (library, version);

-- One row per feed: zotero:<library>, books, counts. body is the last snapshot that parsed.
CREATE TABLE IF NOT EXISTS feeds (
  name TEXT PRIMARY KEY, url TEXT, etag TEXT, body TEXT, entries INTEGER,
  checked_at TEXT, ok_at TEXT, changed_at TEXT, error TEXT
);

-- kind: zotero (a Zotero item), calibre (a Calibre book not filed in Zotero), quote (a quote-mcp work with no single match),
-- reading (a readings-mcp reading not filed in Zotero).
${worksTable("works")}
-- Every key a work answers to, its own included: citekey, item key, book id, calibre:<uuid>, quote:<id>, reading:<uuid>, former keys.
CREATE TABLE IF NOT EXISTS work_keys (
  key TEXT NOT NULL COLLATE NOCASE, work_key TEXT NOT NULL REFERENCES works(key) ON DELETE CASCADE, kind TEXT NOT NULL,
  PRIMARY KEY (key, work_key)
);
CREATE INDEX IF NOT EXISTS work_keys_work ON work_keys (work_key);
-- form: text (a Calibre book with text, an indexed paper or reading), file (a Calibre book without text, or a Zotero attachment), quotes. detail is JSON.
CREATE TABLE IF NOT EXISTS holdings (
  work_key TEXT NOT NULL REFERENCES works(key) ON DELETE CASCADE, form TEXT NOT NULL CHECK (form IN ('text', 'file', 'quotes')),
  ref TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (work_key, form, ref)
);
CREATE INDEX IF NOT EXISTS holdings_form ON holdings (form);

CREATE TABLE IF NOT EXISTS former_keys (key TEXT PRIMARY KEY COLLATE NOCASE, work_key TEXT NOT NULL, at TEXT NOT NULL);

-- The last run of each cross-service check (src/checks.ts). result: ok, drift, fail, or skipped (with its reason).
CREATE TABLE IF NOT EXISTS checks (
  name TEXT PRIMARY KEY, result TEXT NOT NULL, fix TEXT NOT NULL, feeds TEXT NOT NULL, reason TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS check_findings (
  check_name TEXT NOT NULL, ref TEXT NOT NULL, detail TEXT NOT NULL, severity TEXT NOT NULL,
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, PRIMARY KEY (check_name, ref)
);
-- Findings a person judged acceptable, as they read then: different wording brings one back.
CREATE TABLE IF NOT EXISTS check_dismissals (
  check_name TEXT NOT NULL, ref TEXT NOT NULL, detail TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (check_name, ref)
);
-- Who reads /zotero: by client address and library, when last, and the since it asked from.
CREATE TABLE IF NOT EXISTS zotero_readers (
  address TEXT NOT NULL, library TEXT NOT NULL, last_read TEXT NOT NULL, last_since INTEGER NOT NULL, PRIMARY KEY (address, library)
);

CREATE VIRTUAL TABLE IF NOT EXISTS works_fts USING fts5(key UNINDEXED, title, creators, tokenize = 'porter unicode61 remove_diacritics 2');
`;

export function openDb(path = process.env.HOLDINGS_DB ?? "data/holdings.db"): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const version = Number(db.pragma("user_version", { simple: true }));
  if (version > SCHEMA_VERSION) throw new Error(`${path} has schema ${version}; this build knows ${SCHEMA_VERSION}.`);
  if (version > 0 && version < 5) addReadingKind(db);
  db.exec(SCHEMA);
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
  return db;
}

/**
 * Schema 5 lets a work be a reading. SQLite can't change a CHECK, so works is copied into a new table (SQLite's
 * documented way), keeping its rows: the next rebuild compares against them to record graduated keys. Foreign
 * keys are off meanwhile, or dropping the old table would empty work_keys and holdings.
 */
function addReadingKind(db: DB): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'works'").get()) return;
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`${worksTable("works_v5")}
        INSERT INTO works_v5 SELECT key, kind, item_type, title, creators, year, citekey, isbns, blockers, candidates FROM works;
        DROP TABLE works;
        ALTER TABLE works_v5 RENAME TO works;`);
      const broken = db.pragma("foreign_key_check") as unknown[];
      if (broken.length) throw new Error(`schema 5: ${broken.length} rows lost their work`);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

export function getMeta(db: DB, key: string): string | undefined {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

export function setMeta(db: DB, key: string, value: string): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

export const now = () => new Date().toISOString();
