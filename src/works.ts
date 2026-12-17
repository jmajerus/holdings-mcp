import { type DB, getMeta, now, setMeta } from "./db.js";
import { type BookEntry, type CountEntry, type PaperEntry, type ReadingEntry, snapshot } from "./feeds.js";

/**
 * Rebuilds works, their keys, and their holdings from the Zotero mirror and the feeds' last snapshots
 * (PLAN.md, Data and Keys). Zotero items come first; a Calibre book, reading, or quote-mcp work joins the item
 * it's matched to, and becomes a work of its own (calibre:<uuid>, reading:<uuid>, quote:<id>) when there's no item to join.
 * Unfiled books and quote-mcp works are never joined to each other on title guesses, only by the Calibre
 * UUID quote-mcp records when a quote is saved from a book.
 *
 * An interim key that stops being a work's key (its book or work was filed and matched) is recorded in
 * former_keys with the work it now belongs to, so it keeps resolving. So is a citekey its work no longer has
 * (changed in Zotero, or re-pinned in corpus-mcp), unless another work has taken it.
 */

/** Zotero item types that are parts of a work, never works. */
const NOT_WORKS = new Set(["note", "attachment", "annotation"]);
const isPlaceholderCitekey = (key: string | null | undefined) => /^@?placeholder/i.test(key?.trim() ?? "");

interface ZoteroData {
  itemType: string; title?: string; caseName?: string; subject?: string; nameOfAct?: string; date?: string;
  extra?: string; citationKey?: string; ISBN?: string; contentType?: string; filename?: string; linkMode?: string;
  creators?: { creatorType: string; lastName?: string; firstName?: string; name?: string }[];
}

interface Work {
  key: string; kind: "zotero" | "calibre" | "quote" | "reading"; item_type: string | null; title: string; creators: string[];
  year: string | null; citekey: string | null; isbns: string[]; blockers: string[]; candidates: string[];
}

/** One form for comparing ISBNs: an ISBN-10 as its ISBN-13; anything else as it is. */
export function isbn13(isbn: string): string {
  if (!/^\d{9}[\dX]$/.test(isbn)) return isbn;
  const body = `978${isbn.slice(0, 9)}`;
  const sum = [...body].reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 3 : 1), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

export const workKey = (library: string, key: string) => `zotero:${library}/${key}`;

/** Better BibTeX's citekey, from the item's field or the "Citation Key:" line it writes to Extra (as quote-mcp's src/csl.ts). */
export function citekeyOf(data: ZoteroData): string | null {
  if (typeof data.citationKey === "string" && data.citationKey) return data.citationKey;
  return /^Citation Key:\s*(\S+)/m.exec(String(data.extra ?? ""))?.[1] ?? null;
}

/**
 * Better BibTeX's aliases: the keys on Extra's "tex.ids:" lines, which it exports as BibLaTeX ids = {…}. Whoever
 * changes a citekey adds the old one there (the suite's rule), so a manuscript citing it still builds.
 */
export function aliasesOf(data: ZoteroData): string[] {
  const lines = [...String(data.extra ?? "").matchAll(/^tex\.ids:\s*(.*)$/gim)].map((m) => m[1]);
  return [...new Set(lines.flatMap((line) => line.split(/[\s,]+/)).map((k) => k.replace(/^@/, "")).filter(Boolean))];
}

/** Authors as people read them; editors when there are no authors, then anyone credited. */
export function creatorsOf(data: ZoteroData): string[] {
  const all = data.creators ?? [];
  const name = (c: (typeof all)[number]) => c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ");
  for (const role of ["author", "editor"]) {
    const some = all.filter((c) => c.creatorType === role);
    if (some.length) return some.map(name).filter(Boolean);
  }
  return all.map(name).filter(Boolean);
}

export const yearOf = (date: unknown): string | null => /\b(\d{4})\b/.exec(String(date ?? ""))?.[1] ?? null;

/** ISBNs as digits (and a final X), however Zotero holds them: several to a field, hyphenated or not. */
export function isbnsOf(text: unknown): string[] {
  const found = String(text ?? "").toUpperCase().match(/[0-9][0-9X-]{8,16}/g) ?? [];
  return [...new Set(found.map((s) => s.replace(/-/g, "")).filter((s) => /^(\d{9}[\dX]|\d{13})$/.test(s)))];
}

/**
 * Raise when rebuildWorks derives something new from the same mirror and feeds (2: proposed citekeys; 3: readings). A store built
 * by an older number is rebuilt at the next refresh even when no source changed; otherwise a deploy that adds a
 * key shows nothing new until some feed happens to change.
 */
export const WORKS_VERSION = 3;

/** Whether the works were built by an older rebuildWorks than this one. */
export const worksOutdated = (db: DB) => getMeta(db, "works_version") !== String(WORKS_VERSION);

export interface RebuildResult {
  works: number;
  /** Interim keys newly recorded as former keys. */
  retired: string[];
  /** Citekeys a work no longer has, newly recorded as former keys ("old → new"). */
  recited: string[];
}

export function rebuildWorks(db: DB): RebuildResult {
  const books = snapshot<BookEntry>(db, "books");
  const counts = snapshot<CountEntry>(db, "counts");
  const papers = snapshot<PaperEntry>(db, "papers");
  const readings = snapshot<ReadingEntry>(db, "readings");
  const items = db.prepare(`SELECT library, key, item_type, parent_key, data FROM zotero_items WHERE deleted = 0`).all() as
    { library: string; key: string; item_type: string; parent_key: string | null; data: string }[];

  const works = new Map<string, Work>();
  const keys: { key: string; work_key: string; kind: string }[] = [];
  const holdings: { work_key: string; form: string; ref: string; detail: unknown }[] = [];
  /** Where each Calibre book went, by UUID: its Zotero item's work, or its own. */
  const bookWorks = new Map<string, string>();
  /** Where each reading went, by its UUID and former UUIDs (lower case): its item's work, the book it's an excerpt of, or its own. */
  const readingWorks = new Map<string, string>();
  const alias = (key: string | null | undefined, work_key: string, kind: string) => key && keys.push({ key, work_key, kind });

  for (const item of items) {
    if (item.parent_key || NOT_WORKS.has(item.item_type)) continue;
    const data = JSON.parse(item.data) as ZoteroData;
    // Explicit research to-dos are retained in the mirror, but are not works in the holdings index.
    if (isPlaceholderCitekey(citekeyOf(data))) continue;
    const key = workKey(item.library, item.key);
    works.set(key, {
      key, kind: "zotero", item_type: item.item_type, title: data.title ?? data.caseName ?? data.subject ?? data.nameOfAct ?? "(untitled)",
      creators: creatorsOf(data), year: yearOf(data.date), citekey: citekeyOf(data), isbns: isbnsOf(data.ISBN), blockers: [], candidates: [],
    });
    alias(item.key, key, "item");
    for (const old of aliasesOf(data)) if (old.toLowerCase() !== citekeyOf(data)?.toLowerCase()) alias(old, key, "alias");
  }
  // Attachments are file holdings of their parent: a PDF or EPUB filed in Zotero.
  for (const item of items) {
    if (!item.parent_key || item.item_type !== "attachment") continue;
    const parent = workKey(item.library, item.parent_key);
    if (!works.has(parent)) continue;
    const data = JSON.parse(item.data) as ZoteroData;
    if (data.linkMode === "linked_url") continue;
    holdings.push({ work_key: parent, form: "file", ref: `zotero:${item.key}`, detail: { source: "zotero", key: item.key, title: data.title ?? null, content_type: data.contentType ?? null, filename: data.filename ?? null } });
  }

  // A paper papers-mcp has indexed is a text holding of its item. One that isn't a work is reported (src/checks.ts).
  for (const paper of papers) {
    const target = workKey(paper.zotero.library, paper.zotero.key);
    if (!paper.has_text || works.get(target)?.kind !== "zotero") continue;
    holdings.push({
      work_key: target, form: "text", ref: `paper:${paper.zotero.key}`,
      detail: { source: "papers", key: paper.zotero.key, library: paper.zotero.library, citekey: paper.citekey ?? null, pdfs: paper.pdfs.map((p) => ({ attachment: p.attachment, pages: p.pages ?? null, page_labels: p.page_labels ?? null })) },
    });
  }

  // A reading readings-mcp has indexed: a text holding of the item it is ("same"), or of the book it's an excerpt
  // of ("excerpt_of": one parent can have several); unfiled, or matched to an item that isn't a work, a work of its own.
  for (const reading of readings) {
    if (isPlaceholderCitekey(reading.citekey)) continue;
    const matched = reading.zotero ? workKey(reading.zotero.library, reading.zotero.key) : null;
    const target = matched && works.get(matched)?.kind === "zotero" ? matched : `reading:${reading.reading_uuid}`;
    const same = target === matched && reading.zotero?.relation === "same";
    const excerpt = target === matched && reading.zotero?.relation === "excerpt_of";
    if (!works.has(target)) {
      // Unlike a Calibre book's, an unfiled reading's no_citekey waits until readings-mcp neither has nor proposes one.
      const blockers = ["not_in_zotero", ...(!reading.citekey && !reading.proposed_citekey ? ["no_citekey"] : [])];
      works.set(target, {
        key: target, kind: "reading", item_type: reading.item_type ?? null, title: reading.title, creators: reading.authors, year: yearOf(reading.year ?? reading.date),
        citekey: reading.citekey ?? null, isbns: isbnsOf(reading.isbn), blockers, candidates: [],
      });
    }
    // An excerpt's keys name the book it's from; its citekey and ISBN are the book's business, not the excerpt's.
    for (const uuid of [reading.reading_uuid, ...reading.former_uuids]) {
      alias(`reading:${uuid}`, target, "reading");
      readingWorks.set(uuid.toLowerCase(), target);
    }
    if (!excerpt) {
      const work = works.get(target)!;
      if (!work.citekey && reading.citekey) work.citekey = reading.citekey;
      for (const isbn of isbnsOf(reading.isbn)) if (!work.isbns.includes(isbn)) work.isbns.push(isbn);
      alias(reading.citekey, target, "citekey");
      if (!reading.citekey) alias(reading.proposed_citekey, target, "proposed");
    }
    holdings.push({
      work_key: target, form: reading.has_text ? "text" : "file", ref: `reading:${reading.reading_uuid}`,
      detail: {
        source: "readings", reading_uuid: reading.reading_uuid, format: reading.format, coverage: excerpt ? "excerpt" : reading.coverage,
        excerpt_range: reading.excerpt_range ?? null, title: reading.title, page_count: reading.page_count ?? null, page_kind: reading.page_kind ?? null,
        relation: same ? "same" : excerpt ? "excerpt_of" : null, matched_by: target === matched ? reading.zotero?.matched_by ?? null : null,
      },
    });
  }

  for (const book of books) {
    if (isPlaceholderCitekey(book.citekey)) continue;
    const isbns = isbnsOf((book.isbns ?? []).join(" "));
    const matched = book.zotero ? workKey(book.zotero.library, book.zotero.key) : null;
    let target = matched && works.get(matched)?.kind === "zotero" ? matched : null;
    const interim = book.calibre_uuid ? `calibre:${book.calibre_uuid}` : book.book_id;
    if (!target) {
      target = interim;
      if (!works.has(target)) {
        works.set(target, {
          key: target, kind: "calibre", item_type: "book", title: book.title, creators: book.authors ?? [], year: yearOf(book.year),
          citekey: book.citekey ?? null, isbns, blockers: ["not_in_zotero"], candidates: [],
        });
      }
    }
    const work = works.get(target)!;
    if (!work.citekey && book.citekey) work.citekey = book.citekey;
    for (const isbn of isbns) if (!work.isbns.includes(isbn)) work.isbns.push(isbn);
    if (book.calibre_uuid) {
      alias(interim, target, "calibre");
      bookWorks.set(book.calibre_uuid, target);
    }
    alias(book.book_id, target, "book");
    alias(book.citekey, target, "citekey");
    // A proposed key finds the book (a draft may cite it before the book is filed) without being its citekey.
    if (!book.citekey) alias(book.proposed_citekey, target, "proposed");
    holdings.push({
      work_key: target, form: book.has_text ? "text" : "file", ref: book.book_id,
      detail: { source: "calibre", book_id: book.book_id, library: book.library, formats: book.formats ?? [], calibre_uuid: book.calibre_uuid, matched_by: target === matched ? book.zotero?.matched_by ?? null : null },
    });
  }

  for (const entry of counts) {
    if (isPlaceholderCitekey(entry.citekey)) continue;
    const matched = entry.zotero ? workKey(entry.zotero.library, entry.zotero.key) : null;
    // A work quoted from a Calibre book or a reading joins its work: an exact link, not a guess from its title.
    let target = matched && works.get(matched)?.kind === "zotero" ? matched
      : (entry.calibre_uuid && bookWorks.get(entry.calibre_uuid)) || (entry.reading_uuid && readingWorks.get(entry.reading_uuid.toLowerCase())) || null;
    if (!target) {
      // Reported by the items-exist check (src/checks.ts).
      if (entry.work_id === undefined) continue;
      target = `quote:${entry.work_id}`;
      const candidates = (entry.candidates ?? []).map((c) => `zotero:${c}`);
      works.set(target, {
        key: target, kind: "quote", item_type: null, title: entry.title ?? "(untitled)", creators: entry.authors ?? [], year: yearOf(entry.year),
        citekey: entry.citekey ?? null, isbns: [], blockers: [entry.match === "ambiguous" ? "ambiguous_edition" : "not_in_zotero"], candidates,
      });
    }
    const work = works.get(target)!;
    if (!work.citekey && entry.citekey) work.citekey = entry.citekey;
    if (entry.work_id !== undefined) alias(`quote:${entry.work_id}`, target, "quote");
    for (const id of entry.former_work_ids ?? []) alias(`quote:${id}`, target, "quote");
    alias(entry.citekey, target, "citekey");
    holdings.push({
      work_key: target, form: "quotes", ref: entry.work_id !== undefined ? `quote:${entry.work_id}` : target,
      detail: { work_id: entry.work_id ?? null, quotes: entry.quotes, notes: entry.notes, verified: entry.verified ?? 0 },
    });
  }

  for (const work of works.values()) {
    // A reading's own no_citekey was decided above.
    if (!work.citekey && work.kind !== "reading") work.blockers.push("no_citekey");
    alias(work.citekey, work.key, "citekey");
    for (const isbn of work.isbns) {
      alias(isbn, work.key, "isbn");
      alias(isbn13(isbn), work.key, "isbn");
    }
  }

  const retired: string[] = [];
  const recited: string[] = [];
  db.transaction(() => {
    const before = (db.prepare("SELECT key FROM works WHERE kind != 'zotero'").all() as { key: string }[]).map((r) => r.key);
    const citekeysBefore = db.prepare("SELECT key, work_key FROM work_keys WHERE kind = 'citekey'").all() as { key: string; work_key: string }[];
    db.exec("DELETE FROM works_fts; DELETE FROM holdings; DELETE FROM work_keys; DELETE FROM works;");
    const insertWork = db.prepare(`INSERT INTO works (key, kind, item_type, title, creators, year, citekey, isbns, blockers, candidates)
      VALUES (@key, @kind, @item_type, @title, @creators, @year, @citekey, @isbns, @blockers, @candidates)`);
    const insertFts = db.prepare("INSERT INTO works_fts (key, title, creators) VALUES (?, ?, ?)");
    for (const w of works.values()) {
      insertWork.run({ ...w, creators: JSON.stringify(w.creators), isbns: JSON.stringify(w.isbns), blockers: JSON.stringify(w.blockers), candidates: JSON.stringify(w.candidates) });
      insertFts.run(w.key, w.title, w.creators.join("; "));
    }
    const insertKey = db.prepare("INSERT OR IGNORE INTO work_keys (key, work_key, kind) VALUES (?, ?, ?)");
    for (const w of works.values()) insertKey.run(w.key, w.key, "work");
    for (const k of keys) insertKey.run(k.key, k.work_key, k.kind);
    const insertHolding = db.prepare("INSERT OR IGNORE INTO holdings (work_key, form, ref, detail) VALUES (?, ?, ?, ?)");
    for (const h of holdings) insertHolding.run(h.work_key, h.form, h.ref, JSON.stringify(h.detail));

    // An interim key that's no longer a work's own key, but still names one through its book or quote-mcp work, was filed.
    const nowAt = db.prepare("SELECT work_key FROM work_keys WHERE key = ? AND work_key != ?");
    const record = db.prepare("INSERT INTO former_keys (key, work_key, at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET work_key = excluded.work_key, at = excluded.at");
    const at = now();
    for (const key of before) {
      if (works.has(key)) continue;
      const moved = nowAt.get(key, key) as { work_key: string } | undefined;
      if (moved) {
        record.run(key, moved.work_key, at);
        retired.push(key);
      }
    }
    // A citekey that changed (in Zotero, or a re-pinned key) stays with its work, so drafts that cite it keep
    // resolving; unless some work holds it now, which wins. One that comes back is its work's own key again.
    const current = db.prepare("SELECT 1 FROM work_keys WHERE key = ? AND kind != 'proposed'");
    const unretire = db.prepare("DELETE FROM former_keys WHERE key = ? AND work_key = ?");
    for (const old of citekeysBefore) {
      if (!works.has(old.work_key)) continue;
      if (current.get(old.key)) continue;
      record.run(old.key, old.work_key, at);
      recited.push(`${old.key} → ${works.get(old.work_key)?.citekey ?? "(none)"}`);
    }
    for (const w of works.values()) if (w.citekey) unretire.run(w.citekey, w.key);
    // Former keys keep resolving, for as long as the work they moved to exists.
    db.exec("INSERT OR IGNORE INTO work_keys (key, work_key, kind) SELECT f.key, f.work_key, 'former' FROM former_keys f JOIN works w ON w.key = f.work_key");
    setMeta(db, "works_version", String(WORKS_VERSION));
  })();
  return { works: works.size, retired, recited };
}
