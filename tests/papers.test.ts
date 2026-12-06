import { beforeEach, describe, expect, it } from "vitest";
import { bibliography } from "../src/bibliography.js";
import { checkResults, runChecks } from "../src/checks.js";
import { type DB, now, openDb } from "../src/db.js";
import { FEEDS } from "../src/feeds.js";
import { homePage } from "../src/home.js";
import { findWork, getWork } from "../src/queries.js";
import { rebuildWorks } from "../src/works.js";

/** papers-mcp's feed: an indexed Zotero paper is a text holding of its item (papers-mcp's PLAN.md, Suite integration). */

const LIB = "users/1";
let db: DB;

function item(key: string, data: Record<string, unknown>, options: { deleted?: boolean } = {}) {
  db.prepare("INSERT INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, ?, 1, ?, NULL, ?, ?)")
    .run(LIB, key, data.itemType ?? "journalArticle", options.deleted ? 1 : 0, JSON.stringify({ itemType: "journalArticle", title: key, ...data }));
}

function feed(name: string, body: unknown) {
  db.prepare("INSERT INTO feeds (name, body, ok_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET body = excluded.body, ok_at = excluded.ok_at")
    .run(name, JSON.stringify(body), now());
}

const paper = (key: string, extra: Record<string, unknown> = {}) => ({
  zotero: { library: LIB, key }, citekey: null, title: key, year: 2019, has_text: true, pdfs: [{ attachment: `${key.slice(0, 4)}PDF1`, pages: 18, page_labels: "pdf" }], ...extra,
});

function load(papers: unknown[]) {
  feed("papers", { version: 1, papers });
  feed(`zotero:${LIB}`, null);
  rebuildWorks(db);
}

beforeEach(() => {
  db = openDb(":memory:");
});

describe("papers feed", () => {
  it("refuses a snapshot rebuildWorks couldn't read", () => {
    const parse = FEEDS.find((f) => f.name === "papers")!.parse;
    expect(parse({ version: 1, papers: [paper("AAAA0001")] })).toHaveLength(1);
    expect(() => parse({ version: 1, papers: [{ ...paper("AAAA0001"), zotero: "AAAA0001" }] })).toThrow(/papers\[0\]: zotero/);
    expect(() => parse({ version: 1, papers: [{ ...paper("AAAA0001"), pdfs: [{ pages: 3 }] }] })).toThrow(/pdfs/);
    expect(() => parse({ version: 1, papers: [{ ...paper("AAAA0001"), pdfs: [] }] })).toThrow(/has_text with no pdfs/);
    expect(parse({ version: 1, papers: [{ ...paper("AAAA0001"), has_text: false, pdfs: [] }] })).toHaveLength(1);
    expect(() => parse({ version: 1, books: [] })).toThrow(/papers/);
  });

  it("lists papers-mcp as the text holding of the item, with its tools", () => {
    item("AAAA0001", { citationKey: "iyengar2019affective" });
    load([paper("AAAA0001", { citekey: "iyengar2019affective", pdfs: [{ attachment: "PDF00001", pages: 18, page_labels: "pdf" }, { attachment: "PDF00002", pages: 4 }] })]);
    const work = getWork(db, "iyengar2019affective") as unknown as { key: string; holdings: Record<string, unknown> };
    expect(work.key).toBe(`zotero:${LIB}/AAAA0001`);
    expect(work.holdings.text).toEqual({
      service: "papers-mcp", paper: "iyengar2019affective", pdfs: 2, pages: 22,
      tools: ["search_papers", "read_paper", "get_paper_outline", "cite_passage", "render_page"],
    });
    expect(findWork(db, { has: ["text"] }).works.map((w) => w.key)).toEqual([`zotero:${LIB}/AAAA0001`]);
  });

  it("links a paper to its papers-mcp page on the LAN and its catalogue entry from outside", async () => {
    item("EEEE0001", { citationKey: "linked2022" });
    load([paper("EEEE0001")]);
    const lan = await homePage(db, { HOLDINGS_LINKS: "papers-mcp=http://papers.lan:8000" }, new URLSearchParams({ key: "linked2022" }), true);
    expect(lan).toContain('href="http://papers.lan:8000/admin/papers/EEEE0001"');
    expect(lan).toContain('aria-label="Open Papers record"');
    const remote = await homePage(db, { HOLDINGS_PAPERS_SITE_URL: "https://papers.example.org/" }, new URLSearchParams({ key: "linked2022" }), false);
    expect(remote).toContain('href="https://papers.example.org/papers/EEEE0001"');
    expect(remote).toContain("Open its catalogue entry");
    const none = await homePage(db, {}, new URLSearchParams({ key: "linked2022" }), false);
    expect(none).not.toContain("Open Papers record");
  });

  it("names the paper as papers-mcp knows it, and leaves the page total unknown if any PDF's is", () => {
    item("DDDD0001", { citationKey: "renamed2021" });
    load([paper("DDDD0001", { citekey: "old2021", pdfs: [{ attachment: "PDF00003", pages: 9 }, { attachment: "PDF00004", pages: null }] })]);
    expect((getWork(db, "renamed2021") as unknown as { holdings: { text: Record<string, unknown> } }).holdings.text).toMatchObject({ paper: "old2021", pdfs: 2, pages: null });
  });

  it("names the paper by its item key when it has no citekey, and keeps a Calibre copy first", () => {
    item("BBBB0001", {});
    item("CCCC0001", { itemType: "bookSection", citationKey: "both2020" });
    feed("books", { version: 1, books: [{ calibre_uuid: null, book_id: "main:9", library: "main", title: "Both", authors: [], formats: ["epub"], has_text: true, zotero: { library: LIB, key: "CCCC0001" } }] });
    load([paper("BBBB0001"), paper("CCCC0001")]);
    expect((getWork(db, `zotero:${LIB}/BBBB0001`) as unknown as { holdings: { text: { paper: string } } }).holdings.text.paper).toBe("BBBB0001");
    const both = (getWork(db, "both2020") as unknown as { holdings: { text: Record<string, unknown> } }).holdings.text;
    expect(both.book_id).toBe("main:9");
    expect(both.also).toMatchObject({ service: "papers-mcp", paper: "CCCC0001" });
  });

  it("adds no work for a paper that isn't one, and reports it once the check is set up", () => {
    item("GONE0001", {}, { deleted: true });
    load([paper("GONE0001"), paper("MISS0001")]);
    expect(findWork(db, { has: ["text"] }).total).toBe(0);
    runChecks(db, {});
    expect(checkResults(db).map((c) => c.name)).not.toContain("papers-are-works");
    runChecks(db, { HOLDINGS_PAPERS_URL: "http://papers-mcp.example:8000" });
    const check = checkResults(db).find((c) => c.name === "papers-are-works")!;
    expect(check).toMatchObject({ result: "drift", count: 2 });
    expect(check.examples.map((e) => e.detail).sort()).toEqual([
      `papers-mcp lists ${LIB}/GONE0001, which is in Zotero's trash.`,
      `papers-mcp lists ${LIB}/MISS0001, which is not in the mirror.`,
    ]);
  });
});

describe("bibliography by item key", () => {
  it("describes an item with no citekey under the key asked for", () => {
    item("AAAA0001", { creators: [{ creatorType: "author", lastName: "Iyengar", firstName: "Shanto" }], date: "2019" });
    item("GONE0001", {}, { deleted: true });
    load([]);
    const out = bibliography(db, [], [`zotero:${LIB}/AAAA0001`, `${LIB}/AAAA0001`, `zotero:${LIB}/GONE0001`, `zotero:${LIB}/AAAA0001`]);
    expect(out.items.map((i) => i.id)).toEqual([`zotero:${LIB}/AAAA0001`]);
    expect(out.items[0]).toMatchObject({ type: "article-journal", author: [{ family: "Iyengar", given: "Shanto" }], issued: { "date-parts": [[2019]] } });
    expect(out.missing).toEqual([`zotero:${LIB}/GONE0001`]);
  });
});
