import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bibliography } from "../src/bibliography.js";
import { checkResults, runChecks } from "../src/checks.js";
import { type DB, now, openDb } from "../src/db.js";
import { FEEDS, feedUrl, pollFeed } from "../src/feeds.js";
import { homePage } from "../src/home.js";
import { findWork, getWork, holdingsStatus } from "../src/queries.js";
import { rebuildWorks } from "../src/works.js";
import { worklist, worklistJson } from "../src/worklist.js";

/** readings-mcp's feed (its PLAN.md, §"2. holdings-mcp feed"): readings folded into works as text holdings, or works of their own. */

const LIB = "users/1";
const ARTICLE = "9c3f8a1e-4b2c-4d7e-8a1b-2c3d4e5f6a7b";
const CHAPTER_4 = "11111111-4b2c-4d7e-8a1b-000000000004";
const CHAPTER_7 = "11111111-4b2c-4d7e-8a1b-000000000007";
const LOOSE = "22222222-4b2c-4d7e-8a1b-000000000001";
const OLD = "33333333-4b2c-4d7e-8a1b-000000000001";
const READING_TOOLS = ["search_readings", "read_reading", "get_reading_outline", "cite_passage"];
const BOTH = { HOLDINGS_PAPERS_URL: "http://papers-mcp.example:8000", HOLDINGS_READINGS_URL: "http://readings-mcp.example:8000" };

let db: DB;

function item(key: string, data: Record<string, unknown>, options: { deleted?: boolean } = {}) {
  db.prepare("INSERT OR REPLACE INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, ?, 1, ?, NULL, ?, ?)")
    .run(LIB, key, data.itemType ?? "magazineArticle", options.deleted ? 1 : 0, JSON.stringify({ itemType: "magazineArticle", title: key, ...data }));
}

function feed(name: string, body: unknown) {
  db.prepare("INSERT INTO feeds (name, body, ok_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET body = excluded.body, ok_at = excluded.ok_at")
    .run(name, JSON.stringify(body), now());
}

/** A reading as the locked contract has it: the required fields, and the optional ones readings-mcp usually sends. */
const reading = (uuid: string, extra: Record<string, unknown> = {}) => ({
  reading_uuid: uuid, former_uuids: [], title: "The Tyranny of Metrics in Everyday Life", authors: ["Jane Doe"], year: 2025, date: "2025-11-12",
  venue: "The Atlantic", url: "https://example.org/metrics", item_type: "magazineArticle", format: "html", has_text: true, coverage: "full",
  excerpt_range: null, page_count: 48, page_kind: "location", label_source: "unpaginated", citekey: null, citekey_source: null, proposed_citekey: null,
  zotero: null, ...extra,
});
const same = (key: string) => ({ library: LIB, key, matched_by: "reading_id", relation: "same" });
const excerptOf = (key: string) => ({ library: LIB, key, relation: "excerpt_of" });

function load(readings: unknown[], extra: { papers?: unknown[]; counts?: unknown[] } = {}) {
  feed("readings", { version: 1, readings });
  if (extra.papers) feed("papers", { version: 1, papers: extra.papers });
  if (extra.counts) feed("counts", { version: 1, works: extra.counts });
  feed(`zotero:${LIB}`, null);
  return rebuildWorks(db);
}

type Work = { key: string; citekey: string | null; keys?: Record<string, string[]>; holdings: Record<string, any>; cannot_cite?: string[] };
const work = (key: string) => getWork(db, key) as unknown as Work;

beforeEach(() => {
  db = openDb(":memory:");
});

describe("readings feed", () => {
  it("refuses a snapshot rebuildWorks couldn't read", () => {
    const parse = FEEDS.find((f) => f.name === "readings")!.parse;
    expect(parse({ version: 1, readings: [reading(ARTICLE), reading(LOOSE, { zotero: same("AAAA0001"), year: "2025" })] })).toHaveLength(2);
    // Only the required fields.
    const { year, date, venue, url, item_type, excerpt_range, page_count, page_kind, label_source, citekey, citekey_source, proposed_citekey, ...bare } = reading(ARTICLE);
    expect(parse({ version: 1, readings: [bare] })).toHaveLength(1);
    expect(() => parse({ version: 1, readings: [{ ...bare, zotero: undefined }] })).toThrow(/readings\[0\]: zotero/);
    expect(() => parse({ version: 1, readings: [reading("")] })).toThrow(/reading_uuid/);
    expect(() => parse({ version: 1, readings: [reading(ARTICLE, { former_uuids: null })] })).toThrow(/former_uuids/);
    expect(() => parse({ version: 1, readings: [reading(ARTICLE, { format: "mobi" })] })).toThrow(/format must be pdf, html, md, epub, docx/);
    expect(() => parse({ version: 1, readings: [reading(ARTICLE, { coverage: "partial" })] })).toThrow(/coverage/);
    expect(() => parse({ version: 1, readings: [reading(ARTICLE, { zotero: { library: LIB, key: "AAAA0001" } })] })).toThrow(/relation/);
    expect(() => parse({ version: 1, readings: [reading(ARTICLE, { zotero: { ...same("AAAA0001"), relation: "part_of" } })] })).toThrow(/relation/);
    expect(() => parse({ version: 1, readings: [reading(ARTICLE, { page_kind: "leaf" })] })).toThrow(/page_kind/);
    expect(() => parse({ version: 1, readings: [reading(ARTICLE, { citekey: "" })] })).toThrow(/citekey/);
    expect(() => parse({ version: 2, readings: [] })).toThrow(/version: 1, readings/);
  });

  it("is off until HOLDINGS_READINGS_URL is set, and takes a base URL", () => {
    const readings = FEEDS.find((f) => f.name === "readings")!;
    expect(feedUrl(readings, {})).toBeNull();
    expect(feedUrl(readings, { HOLDINGS_READINGS_URL: "off" })).toBeNull();
    expect(feedUrl(readings, { HOLDINGS_READINGS_URL: "http://readings-mcp.localdomain:8000" })).toBe("http://readings-mcp.localdomain:8000/api/holdings/readings");
  });

  it("polls with the last ETag and keeps the snapshot on a 304", async () => {
    const body = JSON.stringify({ version: 1, readings: [reading(ARTICLE)] });
    const seen: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers["if-none-match"] as string | undefined);
      if (req.headers["if-none-match"] === '"r1"') return res.writeHead(304).end();
      res.writeHead(200, { "content-type": "application/json", etag: '"r1"' }).end(body);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/holdings/readings`;
      const readings = FEEDS.find((f) => f.name === "readings")!;
      expect(await pollFeed(db, readings, url)).toBe(true);
      expect(await pollFeed(db, readings, url)).toBe(false);
      expect(seen).toEqual([undefined, '"r1"']);
      expect(db.prepare("SELECT entries, error FROM feeds WHERE name = 'readings'").get()).toEqual({ entries: 1, error: null });
    } finally {
      server.close();
    }
  });
});

describe("folding readings into works", () => {
  it("makes a reading of an item a text holding of it, under every key the reading has", () => {
    item("ABCD1234", { citationKey: "doe2025tyranny" });
    load([reading(ARTICLE, { zotero: same("ABCD1234"), citekey: "doe2025tyranny", citekey_source: "zotero", former_uuids: [OLD] })]);
    for (const key of ["doe2025tyranny", `reading:${ARTICLE}`, ARTICLE, `reading:${OLD}`]) expect(work(key).key).toBe(`zotero:${LIB}/ABCD1234`);
    const w = work("doe2025tyranny");
    expect(w.holdings.text).toEqual({ readings: [{
      service: "readings-mcp", reading: `reading:${ARTICLE}`, format: "html", coverage: "full", excerpt_range: null, pages: 48, page_kind: "location", tools: READING_TOOLS,
    }] });
    expect(w.keys?.readings?.sort()).toEqual([`reading:${ARTICLE}`, `reading:${OLD}`].sort());
    expect(w.cannot_cite).toBeUndefined();
    expect(findWork(db, { has: ["text"] }).works.map((x) => x.key)).toEqual([`zotero:${LIB}/ABCD1234`]);
    // The holding as stored, as the contract's fold rule has it.
    const stored = JSON.parse(db.prepare("SELECT detail FROM holdings WHERE ref = ?").pluck().get(`reading:${ARTICLE}`) as string);
    expect(stored).toMatchObject({ source: "readings", reading_uuid: ARTICLE, format: "html", coverage: "full", excerpt_range: null, relation: "same" });
  });

  it("names render_page for a PDF reading", () => {
    item("PDFR0001", {});
    load([reading(ARTICLE, { zotero: same("PDFR0001"), format: "pdf", page_kind: "page" })]);
    expect(work(`reading:${ARTICLE}`).holdings.text.readings[0].tools).toEqual([...READING_TOOLS, "render_page"]);
  });

  it("puts a reading beside a Calibre copy and a paper, not in place of them", () => {
    item("BOTH0001", { itemType: "bookSection", citationKey: "both2020" });
    feed("books", { version: 1, books: [{ calibre_uuid: null, book_id: "main:9", library: "main", title: "Both", authors: [], formats: ["epub"], has_text: true, zotero: { library: LIB, key: "BOTH0001" } }] });
    load([reading(ARTICLE, { zotero: same("BOTH0001"), format: "pdf" })], { papers: [{ zotero: { library: LIB, key: "BOTH0001" }, has_text: true, pdfs: [{ attachment: "PDF00001", pages: 3 }] }] });
    const text = work("both2020").holdings.text;
    expect(text).toMatchObject({ book_id: "main:9", also: { service: "papers-mcp" }, readings: [{ reading: `reading:${ARTICLE}` }] });
  });

  it("puts two excerpts of a shelf book on the book's work, beside its quotes", () => {
    item("SHEL0001", { itemType: "book", title: "The Shelf Book", citationKey: "roe1999shelf", ISBN: "9780000000002" });
    load([
      reading(CHAPTER_7, { title: "The Shelf Book, chapter 7", format: "pdf", coverage: "excerpt", excerpt_range: "chap. 7, pp. 140–171", zotero: excerptOf("SHEL0001"), citekey: "roe1999chapter", isbn: "9780000000019" }),
      reading(CHAPTER_4, { title: "The Shelf Book, chapter 4", format: "pdf", coverage: "excerpt", excerpt_range: "chap. 4, pp. 82–115", zotero: excerptOf("SHEL0001") }),
    ], { counts: [{ work_id: 31, match: "zotero", zotero: { library: LIB, key: "SHEL0001" }, citekey: "roe1999shelf", quotes: 9, notes: 2, verified: 9 }] });
    const book = work("roe1999shelf");
    expect(book.key).toBe(`zotero:${LIB}/SHEL0001`);
    expect(book.holdings.quotes).toMatchObject({ quotes: 9, notes: 2 });
    expect(book.holdings.text.readings.map((r: { reading: string; coverage: string; excerpt_range: string }) => [r.reading, r.coverage, r.excerpt_range]).sort()).toEqual([
      [`reading:${CHAPTER_4}`, "excerpt", "chap. 4, pp. 82–115"],
      [`reading:${CHAPTER_7}`, "excerpt", "chap. 7, pp. 140–171"],
    ]);
    // Each excerpt's key finds the book; the excerpt's own citekey and ISBN don't become the book's.
    expect(work(`reading:${CHAPTER_4}`).key).toBe(book.key);
    expect(book.citekey).toBe("roe1999shelf");
    expect(() => getWork(db, "roe1999chapter")).toThrow(/No work/);
    expect(book.keys?.isbn).toEqual(["9780000000002"]);
    expect(findWork(db, {}).total).toBe(1);
  });

  it("marks an excerpt as one, whatever coverage the feed gave it", () => {
    item("SHEL0002", { itemType: "book" });
    load([reading(CHAPTER_4, { coverage: "full", zotero: excerptOf("SHEL0002") })]);
    expect(work(`zotero:${LIB}/SHEL0002`).holdings.text.readings[0].coverage).toBe("excerpt");
  });

  it("makes an unfiled reading a work of its own, citable only when it has or is proposed a citekey", () => {
    load([
      reading(LOOSE, { citekey: "doe2025loose", citekey_source: "pinned" }),
      reading(ARTICLE, { title: "Proposed Only", proposed_citekey: "doe2025proposed" }),
      reading(CHAPTER_4, { title: "No Key at All", authors: [], year: null, date: "2024-03-01", isbn: "978-0-00-000000-2" }),
    ]);
    const loose = work("doe2025loose");
    expect(loose).toMatchObject({ key: `reading:${LOOSE}`, citekey: "doe2025loose", cannot_cite: ["not_in_zotero"] });
    expect(loose.holdings.text.readings[0].reading).toBe(`reading:${LOOSE}`);
    expect(work(LOOSE).key).toBe(`reading:${LOOSE}`);
    expect(work(`reading:${ARTICLE}`)).toMatchObject({ citekey: null, cannot_cite: ["not_in_zotero"] });
    const bare = work(`reading:${CHAPTER_4}`) as Work & { year: unknown; item_type: unknown };
    expect(bare).toMatchObject({ cannot_cite: ["not_in_zotero", "no_citekey"], year: 2024, item_type: "magazineArticle" });
    expect(work("9780000000002").key).toBe(`reading:${CHAPTER_4}`);
    expect(db.prepare("SELECT kind FROM works WHERE key = ?").pluck().get(`reading:${LOOSE}`)).toBe("reading");
    expect(holdingsStatus(db).works).toMatchObject({ readings_only: 3, no_citekey: 1 });
    expect(findWork(db, { query: "Proposed" }).works.map((w) => w.key)).toEqual([`reading:${ARTICLE}`]);
  });

  it("stands a reading whose item isn't a work on its own, and reports it once the check is set up", () => {
    item("GONE0001", {}, { deleted: true });
    load([reading(ARTICLE, { zotero: same("GONE0001") }), reading(CHAPTER_4, { zotero: excerptOf("MISS0001") })]);
    expect(work(`reading:${ARTICLE}`)).toMatchObject({ key: `reading:${ARTICLE}`, cannot_cite: ["not_in_zotero", "no_citekey"] });
    runChecks(db, {});
    expect(checkResults(db).map((c) => c.name)).not.toContain("readings-are-works");
    runChecks(db, { HOLDINGS_READINGS_URL: "http://readings-mcp.example:8000" });
    const check = checkResults(db).find((c) => c.name === "readings-are-works")!;
    expect(check).toMatchObject({ result: "drift", count: 2, owners: { "readings-mcp": 2 } });
    expect(check.examples.map((e) => e.detail).sort()).toEqual([
      `readings-mcp names ${LIB}/GONE0001 as its item, which is in Zotero's trash.`,
      `readings-mcp names ${LIB}/MISS0001 as the book it's an excerpt of, which is not in the mirror.`,
    ]);
  });

  it("keeps an unfiled reading's key resolving once it's filed", () => {
    load([reading(ARTICLE, { proposed_citekey: "doe2025tyranny" })]);
    expect(work(`reading:${ARTICLE}`).key).toBe(`reading:${ARTICLE}`);
    item("ABCD1234", { citationKey: "doe2025tyranny" });
    const r = load([reading(ARTICLE, { zotero: same("ABCD1234"), citekey: "doe2025tyranny", citekey_source: "zotero" })]);
    expect(r.retired).toEqual([`reading:${ARTICLE}`]);
    const filed = work(`reading:${ARTICLE}`);
    expect(filed.key).toBe(`zotero:${LIB}/ABCD1234`);
    expect(filed.keys?.former_keys).toEqual([`reading:${ARTICLE}`]);
    expect(filed.cannot_cite).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) FROM works WHERE kind = 'reading'").pluck().get()).toBe(0);
    // A later rebuild records nothing new, and the key stays with the item.
    expect(load([reading(ARTICLE, { zotero: same("ABCD1234"), citekey: "doe2025tyranny" })]).retired).toEqual([]);
    expect(db.prepare("SELECT work_key FROM former_keys WHERE key = ?").pluck().get(`reading:${ARTICLE}`)).toBe(`zotero:${LIB}/ABCD1234`);
    // A graduated reading key isn't a citekey to keep in tex.ids.
    runChecks(db, {});
    expect(checkResults(db).find((c) => c.name === "citekey-aliases")).toMatchObject({ result: "ok", count: 0 });
  });

  it("reports a reading key that names two works", () => {
    item("ABCD1234", {});
    feed("books", { version: 1, books: [] });
    load([reading(ARTICLE, { zotero: same("ABCD1234") }), reading(LOOSE, { former_uuids: [ARTICLE] })], { counts: [] });
    const env = { HOLDINGS_READINGS_URL: "http://readings-mcp.example:8000" };
    runChecks(db, env);
    const check = () => checkResults(db).find((c) => c.name === "one-work-per-exact-key")!;
    expect(check().feeds.map((f) => f.name)).toContain("readings");
    expect(check().examples.map((e) => e.ref)).toEqual([`reading:${ARTICLE}`]);
    // A readings snapshot gone stale: no verdict from it, and the finding kept as it was.
    db.prepare("UPDATE feeds SET ok_at = ? WHERE name = 'readings'").run(new Date(Date.now() - 3 * 3_600_000).toISOString());
    runChecks(db, env);
    expect(check()).toMatchObject({ result: "skipped", reason: "readings is stale", count: 1 });
    // With the feed turned off, the check doesn't rest on it.
    runChecks(db, {});
    expect(check().feeds.map((f) => f.name)).not.toContain("readings");
    expect(check().result).not.toBe("skipped");
  });

  it("keeps an unfiled reading's key resolving once it's linked as an excerpt", () => {
    load([reading(CHAPTER_4, { coverage: "excerpt" })]);
    item("SHEL0001", { itemType: "book", citationKey: "roe1999shelf" });
    expect(load([reading(CHAPTER_4, { coverage: "excerpt", excerpt_range: "chap. 4", zotero: excerptOf("SHEL0001") })]).retired).toEqual([`reading:${CHAPTER_4}`]);
    expect(work(`reading:${CHAPTER_4}`).key).toBe(`zotero:${LIB}/SHEL0001`);
  });
});

describe("quotes from a reading", () => {
  it("joins an unmatched quote-mcp work to its unfiled reading's work, and follows it when the reading is filed", () => {
    feed("books", { version: 1, books: [] });
    load([reading(LOOSE, { citekey: "doe2025loose" })], { counts: [
      { work_id: 801, match: "unmatched", reading_uuid: LOOSE, title: "The Tyranny of Metrics", quotes: 3, notes: 1, verified: 3 },
      { work_id: 802, match: "unmatched", reading_uuid: null, title: "Elsewhere", quotes: 1, notes: 0, verified: 0 },
    ] });
    const loose = work("quote:801");
    expect(loose.key).toBe(`reading:${LOOSE}`);
    expect(loose.holdings.quotes).toMatchObject({ quotes: 3, notes: 1, work: `reading:${LOOSE}` });
    expect(loose.holdings.text.readings[0].reading).toBe(`reading:${LOOSE}`);
    expect(work("quote:802").key).toBe("quote:802");
    expect(findWork(db, {}).total).toBe(2);
    expect(() => FEEDS.find((f) => f.name === "counts")!.parse({ version: 1, works: [{ work_id: 1, reading_uuid: "", quotes: 0, notes: 0 }] })).toThrow(/reading_uuid/);

    // Filed: quote-mcp folds work 801 into the item's work 900, as it does for a Calibre book.
    item("ABCD1234", { citationKey: "doe2025loose" });
    const r = load([reading(LOOSE, { zotero: same("ABCD1234"), citekey: "doe2025loose" })], { counts: [
      { work_id: 900, match: "zotero", zotero: { library: LIB, key: "ABCD1234" }, former_work_ids: [801], citekey: "doe2025loose", quotes: 3, notes: 1, verified: 3 },
    ] });
    expect(r.retired).toEqual([`reading:${LOOSE}`]);
    for (const key of ["quote:801", "quote:900", `reading:${LOOSE}`]) expect(work(key).key).toBe(`zotero:${LIB}/ABCD1234`);
    expect(work("doe2025loose").holdings.quotes).toMatchObject({ quotes: 3 });
  });

  it("joins quotes from a reading linked as an excerpt to the book", () => {
    item("SHEL0001", { itemType: "book", citationKey: "roe1999shelf" });
    load([reading(CHAPTER_4, { coverage: "excerpt", zotero: excerptOf("SHEL0001") })], { counts: [
      { work_id: 803, match: "unmatched", reading_uuid: CHAPTER_4.toUpperCase(), quotes: 2, notes: 0, verified: 2 },
    ] });
    expect(work("quote:803").key).toBe(`zotero:${LIB}/SHEL0001`);
  });
});

describe("bibliography", () => {
  it("names an unfiled reading for readings-mcp, by its citekey or the one proposed", () => {
    item("ABCD1234", { itemType: "magazineArticle", title: "Filed", citationKey: "doe2025filed" });
    load([
      reading(LOOSE, { citekey: "doe2025loose" }),
      reading(ARTICLE, { proposed_citekey: "doe2025proposed" }),
      reading(OLD, { zotero: same("ABCD1234"), citekey: "doe2025filed" }),
    ]);
    const b = bibliography(db, ["doe2025loose", "@doe2025proposed", "doe2025filed"]);
    expect(b.unfiled).toEqual([
      { citekey: "doe2025loose", work: `reading:${LOOSE}`, book_id: null, calibre_uuid: null, reading_uuid: LOOSE },
      { citekey: "doe2025proposed", work: `reading:${ARTICLE}`, book_id: null, calibre_uuid: null, reading_uuid: ARTICLE },
    ]);
    expect(b.items.map((i) => i.id)).toEqual(["doe2025filed"]);
    expect(b.missing).toEqual([]);
  });
});

describe("papers-readings-overlap", () => {
  const paper = (key: string, has_text = true) => ({ zotero: { library: LIB, key }, has_text, pdfs: has_text ? [{ attachment: `${key.slice(0, 4)}PDF1`, pages: 10 }] : [] });

  it("flags an item papers-mcp and readings-mcp both index, for a person", () => {
    for (const key of ["OVER0001", "OVER0002", "ONLY0001", "ONLY0002", "NOTX0001"]) item(key, { itemType: "book" });
    load([
      reading(ARTICLE, { zotero: same("OVER0001") }),
      reading(CHAPTER_4, { zotero: excerptOf("OVER0002"), coverage: "excerpt", excerpt_range: "chap. 4" }),
      reading(CHAPTER_7, { zotero: excerptOf("OVER0002"), coverage: "excerpt" }),
      reading(LOOSE, { zotero: same("ONLY0002") }),
      reading(OLD, { zotero: same("NOTX0001") }),
    ], { papers: [paper("OVER0001"), paper("OVER0002"), paper("ONLY0001"), paper("NOTX0001", false)] });
    runChecks(db, { HOLDINGS_PAPERS_URL: BOTH.HOLDINGS_PAPERS_URL });
    expect(checkResults(db).map((c) => c.name)).not.toContain("papers-readings-overlap");
    runChecks(db, BOTH);
    const check = checkResults(db).find((c) => c.name === "papers-readings-overlap")!;
    expect(check).toMatchObject({ result: "drift", count: 2, owners: { "readings-mcp": 2 }, waiting: { "readings-mcp": 2 } });
    expect(check.examples.map((e) => [e.ref, e.detail]).sort()).toEqual([
      [`${LIB}/OVER0001`, `${LIB}/OVER0001 is indexed by papers-mcp and by readings-mcp (reading:${ARTICLE}).`],
      [`${LIB}/OVER0002`, `${LIB}/OVER0002 is indexed by papers-mcp and by readings-mcp (reading:${CHAPTER_4}, an excerpt (chap. 4); reading:${CHAPTER_7}, an excerpt).`],
    ]);
    // On the worklist, with the reading to open in readings-mcp.
    const open = worklist(db, "readings-mcp").open.filter((i) => i.check === "papers-readings-overlap");
    expect(open).toHaveLength(2);
    const json = worklistJson(db, "readings-mcp", "http://holdings.example");
    expect(json.items.find((i) => i.ref === `${LIB}/OVER0001`)).toMatchObject({ target: { service: "readings-mcp", id: ARTICLE }, fix: expect.stringMatching(/unlink it/) });
  });

  it("finds nothing when no item is in both", () => {
    item("ONLY0001", {});
    load([reading(ARTICLE)], { papers: [paper("ONLY0001")] });
    runChecks(db, BOTH);
    expect(checkResults(db).find((c) => c.name === "papers-readings-overlap")).toMatchObject({ result: "ok", count: 0 });
  });
});

describe("readings on the home page", () => {
  it("shows a Readings glyph and the excerpts on the LAN, and neither from outside", async () => {
    item("SHEL0001", { itemType: "book", title: "The Shelf Book", citationKey: "roe1999shelf" });
    load([reading(CHAPTER_4, { format: "pdf", coverage: "excerpt", excerpt_range: "chap. 4, pp. 82–115", zotero: excerptOf("SHEL0001") })]);
    const lan = await homePage(db, { HOLDINGS_LINKS: "readings-mcp=http://readings.lan:8000" }, new URLSearchParams({ key: "roe1999shelf" }), true);
    expect(lan).toContain(`href="http://readings.lan:8000/admin/readings/${CHAPTER_4}"`);
    expect(lan).toContain('aria-label="Open Readings record"');
    expect(lan).toContain("chap. 4, pp. 82–115");
    expect(lan).toContain("Readings</span>");
    const remote = await homePage(db, {}, new URLSearchParams({ key: "roe1999shelf" }), false);
    expect(remote).not.toContain("Readings record");
    expect(remote).not.toContain("readings-mcp");
  });

  it("describes an unfiled reading as one", async () => {
    load([reading(LOOSE, { citekey: "doe2025loose" })]);
    const lan = await homePage(db, {}, new URLSearchParams({ key: "doe2025loose" }), true);
    expect(lan).toContain("not yet filed in Zotero");
    expect(lan).toContain(`href="http://readings-mcp.localdomain:8000/admin/readings/${LOOSE}"`);
    expect(lan).not.toContain("quote-store record");
  });
});

describe("schema 5", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("lets a store from schema 4 hold reading works, keeping its works, keys, and holdings", () => {
    dir = mkdtempSync(join(tmpdir(), "holdings-schema-"));
    const path = join(dir, "holdings.db");
    const old = new Database(path);
    old.pragma("foreign_keys = ON");
    old.exec(`CREATE TABLE works (key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('zotero', 'calibre', 'quote')),
        item_type TEXT, title TEXT NOT NULL, creators TEXT NOT NULL DEFAULT '[]', year TEXT, citekey TEXT, isbns TEXT NOT NULL DEFAULT '[]',
        blockers TEXT NOT NULL DEFAULT '[]', candidates TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE work_keys (key TEXT NOT NULL COLLATE NOCASE, work_key TEXT NOT NULL REFERENCES works(key) ON DELETE CASCADE, kind TEXT NOT NULL, PRIMARY KEY (key, work_key));
      CREATE TABLE holdings (work_key TEXT NOT NULL REFERENCES works(key) ON DELETE CASCADE, form TEXT NOT NULL CHECK (form IN ('text', 'file', 'quotes')),
        ref TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (work_key, form, ref));
      INSERT INTO works (key, kind, title) VALUES ('calibre:x', 'calibre', 'A Book');
      INSERT INTO work_keys VALUES ('main:1', 'calibre:x', 'book');
      INSERT INTO holdings VALUES ('calibre:x', 'text', 'main:1', '{}');`);
    old.pragma("user_version = 4");
    old.close();

    const db5 = openDb(path);
    try {
      expect(db5.pragma("user_version", { simple: true })).toBe(5);
      expect(db5.prepare("SELECT key, kind, title FROM works").all()).toEqual([{ key: "calibre:x", kind: "calibre", title: "A Book" }]);
      expect(db5.prepare("SELECT COUNT(*) FROM work_keys").pluck().get()).toBe(1);
      expect(db5.prepare("SELECT COUNT(*) FROM holdings").pluck().get()).toBe(1);
      db5.prepare("INSERT INTO works (key, kind, title) VALUES ('reading:y', 'reading', 'A Reading')").run();
      // Foreign keys still hold, and still point at works.
      expect(() => db5.prepare("INSERT INTO holdings VALUES ('nowhere', 'text', 'x', '{}')").run()).toThrow(/FOREIGN KEY/);
      db5.prepare("DELETE FROM works WHERE key = 'calibre:x'").run();
      expect(db5.prepare("SELECT COUNT(*) FROM holdings").pluck().get()).toBe(0);
    } finally {
      db5.close();
    }
  });
});
