import { type DB, now } from "./db.js";
import { type BookEntry, type CountEntry, type PaperEntry, type ReadingEntry, snapshot } from "./feeds.js";
import { holdingsFeeds } from "./queries.js";
import { isbn13, isbnsOf, workKey } from "./works.js";

/**
 * What must hold between the services (docs/cross-service-checks.md). Each service tests its own logic; these
 * test the seams, from what holdings-mcp already reads, after every refresh. They only report: nothing here
 * fixes anything, and each check names the repository that owns the fix.
 *
 * A finding is `fail` (the data is wrong) or `drift` (it should heal on its own), and drift past its allowance
 * becomes `fail`; drift with no allowance never does. A check whose feeds failed or are stale reports `skipped`
 * and leaves its findings as they were, rather than judging old data. A finding keeps when it was first seen.
 */

const HOUR = 3_600_000;
const EXAMPLES = 10;

interface Finding {
  ref: string;
  detail: string;
  severity: "fail" | "drift";
  /** How long drift may last before it counts as fail, from when it was first seen; null: it never does. */
  allowanceMs?: number | null;
}

interface Check {
  name: string;
  fix: string;
  /** The feeds its verdict rests on: one that's turned off isn't, or the check would always be skipped. */
  feeds(db: DB, env: NodeJS.ProcessEnv): string[];
  run(db: DB, env: NodeJS.ProcessEnv, at: number): Finding[];
  /** False when the check isn't set up here: it is then left out of the results rather than reported as skipped. */
  applies?(env: NodeJS.ProcessEnv): boolean;
}

export interface MissingAlias { work: string; library: string; key: string; alias: string; citekey: string | null; recorded_at: string }

/**
 * Citekeys a Zotero work had (recorded in former_keys when they changed) that its item's tex.ids lacks: the
 * citekey-aliases check's second kind, and GET /api/citekey-aliases. Only real keys get here: former_keys takes
 * a work's citekeys, never a key corpus-mcp only proposed. A key some work holds now as its citekey or as a
 * tex.ids alias is left out: adding it would point it two ways, which a person decides.
 */
export function formerCitekeysOutsideExtra(db: DB): MissingAlias[] {
  const rows = db.prepare(`SELECT f.key, f.work_key, f.at, w.citekey FROM former_keys f JOIN works w ON w.key = f.work_key AND w.kind = 'zotero'
    WHERE f.key NOT LIKE 'calibre:%' AND f.key NOT LIKE 'quote:%' AND f.key NOT LIKE 'reading:%'
      AND NOT EXISTS (SELECT 1 FROM work_keys k WHERE k.key = f.key AND k.kind IN ('citekey', 'alias'))
    ORDER BY f.key`).all() as { key: string; work_key: string; at: string; citekey: string | null }[];
  return rows.map((r) => {
    const at = r.work_key.lastIndexOf("/");
    return { work: r.work_key, library: r.work_key.slice("zotero:".length, at), key: r.work_key.slice(at + 1), alias: r.key, citekey: r.citekey, recorded_at: r.at };
  });
}

/**
 * GET /api/citekey-aliases: what zotero-mcp's alias job writes (with the user's standing approval), the tex.ids
 * aliases items lack, less any a person dismissed on /worklist. holdings only reports; after writing, POST
 * /api/refresh and the finding leaves. Aliases another work holds are findings for a person, never listed here.
 */
export function citekeyAliasesJson(db: DB) {
  const dismissed = new Set(db.prepare("SELECT ref FROM check_dismissals WHERE check_name = 'citekey-aliases'").pluck().all() as string[]);
  const missing = formerCitekeysOutsideExtra(db).filter((m) => !dismissed.has(`citekey:${m.alias}`));
  const checked = db.prepare("SELECT result, at FROM checks WHERE name = 'citekey-aliases'").get() as { result: string; at: string } | undefined;
  // library is the Zotero API's own path prefix (users/827407, groups/61098), as in zotero:<library>/<item key>.
  return {
    version: 1, generated_at: checked?.at ?? null, result: checked?.result ?? null, count: missing.length,
    findings: missing.map((m) => ({ kind: "missing-alias", library: m.library, item_key: m.key, alias: m.alias, current_key: m.citekey, recorded_at: m.recorded_at, work: m.work })),
  };
}

/** Whether a feed's setting turns it on (src/feeds.ts, feedUrl): a check on a feed that's off is left out. */
const configured = (env: NodeJS.ProcessEnv, setting: string) => !!env[setting]?.trim() && env[setting]!.trim().toLowerCase() !== "off";

const zoteroFeeds = (db: DB) => (db.prepare("SELECT name FROM feeds WHERE name LIKE 'zotero:%' ORDER BY name").pluck().all() as string[]);

/** Why an item a feed names isn't a work, or null when it is one. */
function missingItem(db: DB, library: string, key: string): string | null {
  if (db.prepare("SELECT 1 FROM works WHERE key = ?").get(workKey(library, key))) return null;
  const item = db.prepare("SELECT item_type, deleted FROM zotero_items WHERE library = ? AND key = ?").get(library, key) as { item_type: string; deleted: number } | undefined;
  if (item?.deleted) return db.prepare("SELECT 1 FROM zotero_deletions WHERE library = ? AND key = ?").get(library, key) ? "deleted from Zotero" : "in Zotero's trash";
  return item ? `a ${item.item_type}, not a work` : "not in the mirror";
}

function calibreWorks(db: DB): { key: string; title: string; isbns: string }[] {
  return db.prepare("SELECT key, title, isbns FROM works WHERE kind = 'calibre'").all() as { key: string; title: string; isbns: string }[];
}

const sharedKeys = (db: DB, kinds: string) => db.prepare(`SELECT key, group_concat(work_key, ', ') AS works FROM work_keys
  WHERE kind IN (${kinds}) GROUP BY key COLLATE NOCASE HAVING COUNT(DISTINCT work_key) > 1 ORDER BY key`).all() as { key: string; works: string }[];

export const CHECKS: Check[] = [
  {
    // Drift first: quote-mcp's counts only learn of a trashed item at its next import, up to half an hour on.
    name: "items-exist",
    fix: "corpus-mcp for a book, quote-mcp for quotes",
    feeds: (db) => ["books", "counts", ...zoteroFeeds(db)],
    run: (db) => {
      const findings: Finding[] = [];
      const add = (ref: string, source: string, library: string, key: string) => {
        const why = missingItem(db, library, key);
        if (why) findings.push({ ref, detail: `${source} names ${library}/${key}, which is ${why}.`, severity: "drift", allowanceMs: HOUR });
      };
      for (const b of snapshot<BookEntry>(db, "books")) if (b.zotero) add(`book:${b.book_id}`, `Book ${b.book_id}`, b.zotero.library, b.zotero.key);
      for (const c of snapshot<CountEntry>(db, "counts")) {
        if (!c.zotero) continue;
        add(c.work_id === undefined ? `quotes:${c.zotero.library}/${c.zotero.key}` : `quote:${c.work_id}`, c.work_id === undefined ? "A quote-mcp entry with no work_id (so not placed in the holdings)" : `quote-mcp work ${c.work_id}`, c.zotero.library, c.zotero.key);
      }
      return findings;
    },
  },
  {
    // papers-mcp leaves out trashed items itself, so a finding here is the two catching up with Zotero at different times.
    name: "papers-are-works",
    fix: "papers-mcp",
    feeds: (db) => ["papers", ...zoteroFeeds(db)],
    applies: (env) => configured(env, "HOLDINGS_PAPERS_URL"),
    run: (db) => snapshot<PaperEntry>(db, "papers").flatMap((p) => {
      const why = missingItem(db, p.zotero.library, p.zotero.key);
      return why ? [{ ref: `paper:${p.zotero.library}/${p.zotero.key}`, detail: `papers-mcp lists ${p.zotero.library}/${p.zotero.key}, which is ${why}.`, severity: "drift" as const, allowanceMs: HOUR }] : [];
    }),
  },
  {
    // A reading whose item isn't a work stands as reading:<uuid>, marked not_in_zotero, until the two catch up.
    name: "readings-are-works",
    fix: "readings-mcp",
    feeds: (db) => ["readings", ...zoteroFeeds(db)],
    applies: (env) => configured(env, "HOLDINGS_READINGS_URL"),
    run: (db) => snapshot<ReadingEntry>(db, "readings").flatMap((r) => {
      const why = r.zotero && missingItem(db, r.zotero.library, r.zotero.key);
      const as = r.zotero?.relation === "excerpt_of" ? "as the book it's an excerpt of" : "as its item";
      return why ? [{ ref: `reading:${r.reading_uuid}`, detail: `readings-mcp names ${r.zotero!.library}/${r.zotero!.key} ${as}, which is ${why}.`, severity: "drift" as const, allowanceMs: HOUR }] : [];
    }),
  },
  {
    // papers-mcp indexes an item's PDFs from Zotero; readings-mcp its own copy. Both at once is the same text twice,
    // with two sets of page labels to cite from: a person unlinks the reading, or takes the PDF out of Zotero.
    name: "papers-readings-overlap",
    fix: "a person: unlink the reading in readings-mcp, or remove the PDF from the Zotero item",
    feeds: () => ["papers", "readings"],
    applies: (env) => configured(env, "HOLDINGS_PAPERS_URL") && configured(env, "HOLDINGS_READINGS_URL"),
    run: (db) => {
      const papers = new Set(snapshot<PaperEntry>(db, "papers").filter((p) => p.has_text).map((p) => `${p.zotero.library}/${p.zotero.key}`));
      const both = new Map<string, ReadingEntry[]>();
      for (const r of snapshot<ReadingEntry>(db, "readings")) {
        const item = r.zotero && `${r.zotero.library}/${r.zotero.key}`;
        if (item && r.has_text && papers.has(item)) both.set(item, [...both.get(item) ?? [], r]);
      }
      return [...both].map(([item, readings]) => ({
        ref: item,
        detail: `${item} is indexed by papers-mcp and by readings-mcp (${readings.map((r) => `reading:${r.reading_uuid}${r.zotero!.relation === "excerpt_of" ? `, an excerpt${r.excerpt_range ? ` (${r.excerpt_range})` : ""}` : ""}`).join("; ")}).`,
        severity: "drift" as const, allowanceMs: null,
      }));
    },
  },
  {
    name: "one-quote-work-per-item",
    fix: "quote-mcp",
    feeds: () => ["counts"],
    run: (db) => {
      const byItem = new Map<string, number[]>();
      for (const c of snapshot<CountEntry>(db, "counts")) {
        if (!c.zotero || c.work_id === undefined) continue;
        const item = `${c.zotero.library}/${c.zotero.key}`;
        byItem.set(item, [...byItem.get(item) ?? [], c.work_id]);
      }
      return [...byItem].filter(([, ids]) => ids.length > 1).map(([item, ids]) => ({
        ref: item, detail: `quote-mcp works ${ids.join(", ")} all name ${item}; filing should have merged them.`, severity: "fail" as const,
      }));
    },
  },
  {
    // Not ISBNs: editions share them, and find_work asks the caller to pick. A shared citekey is reported, never failed.
    name: "one-work-per-exact-key",
    fix: "holdings-mcp; Zotero for a citekey",
    feeds: (db, env) => ["books", "counts", ...(configured(env, "HOLDINGS_READINGS_URL") ? ["readings"] : []), ...zoteroFeeds(db)],
    run: (db) => [
      ...sharedKeys(db, "'work', 'item', 'calibre', 'book', 'quote', 'reading', 'former'").map((r) => ({ ref: r.key, detail: `Names ${r.works}.`, severity: "fail" as const })),
      ...sharedKeys(db, "'citekey'").map((r) => ({ ref: `citekey:${r.key}`, detail: `Citekey shared by ${r.works}.`, severity: "drift" as const, allowanceMs: null })),
    ],
  },
  {
    // The suite's rule: whoever changes a citekey keeps the old one in the item's Extra as "tex.ids:", so a
    // build that reads only an exported .bib still finds it. Both kinds wait for a person, in Zotero.
    name: "citekey-aliases",
    fix: "Zotero (the item's Extra)",
    feeds: (db) => zoteroFeeds(db),
    run: (db) => {
      const taken = db.prepare(`SELECT a.key, a.work_key, group_concat(DISTINCT c.work_key) AS holders FROM work_keys a
        JOIN work_keys c ON c.key = a.key AND c.kind = 'citekey' AND c.work_key != a.work_key
        WHERE a.kind = 'alias' GROUP BY a.key, a.work_key ORDER BY a.key`).all() as { key: string; work_key: string; holders: string }[];
      const unrecorded = formerCitekeysOutsideExtra(db);
      const findings = new Map<string, Finding>();
      for (const r of taken) findings.set(`citekey:${r.key}`, { ref: `citekey:${r.key}`, detail: `${r.work_key} lists ${r.key} in tex.ids, but it is ${r.holders}'s citekey now; take it out of tex.ids, or give that item another key.`, severity: "drift", allowanceMs: null });
      for (const r of unrecorded) if (!findings.has(`citekey:${r.alias}`)) findings.set(`citekey:${r.alias}`, { ref: `citekey:${r.alias}`, detail: `${r.work} was cited as ${r.alias} before its key became ${r.citekey ?? "(none)"}; add ${r.alias} to the item's Extra as "tex.ids: ${r.alias}" so a build from an exported .bib still finds it.`, severity: "drift", allowanceMs: null });
      return [...findings.values()];
    },
  },
  {
    name: "filed-but-unmatched",
    fix: "corpus-mcp",
    feeds: (db) => ["books", ...zoteroFeeds(db)],
    run: (db) => {
      const unfiled = new Set(calibreWorks(db).map((w) => w.key));
      const items = db.prepare("SELECT library, key, data FROM zotero_items WHERE deleted = 0 AND instr(data, 'Calibre UUID') > 0").all() as { library: string; key: string; data: string }[];
      return items.flatMap((item) => {
        const uuid = /Calibre UUID:\s*([0-9a-f-]+)/i.exec(String((JSON.parse(item.data) as { extra?: unknown }).extra ?? ""))?.[1]?.toLowerCase();
        const work = uuid && `calibre:${uuid}`;
        if (!work || !unfiled.has(work)) return [];
        return [{ ref: work, detail: `Filed as ${item.library}/${item.key}, whose Extra names this book's Calibre UUID; corpus-mcp hasn't matched it.`, severity: "drift" as const, allowanceMs: HOUR }];
      });
    },
  },
  {
    name: "likely-missed-matches",
    fix: "a person, on the book's page in corpus-mcp (pin the item's citekey)",
    feeds: (db) => ["books", ...zoteroFeeds(db)],
    run: (db) => {
      // With no ISBNs from corpus-mcp this can't find anything, and ok would claim it had looked.
      const books = snapshot<BookEntry>(db, "books");
      if (books.length && !books.some((b) => b.isbns?.length || b.isbn_candidates?.length)) throw new Error("corpus-mcp's books feed sends no ISBNs");
      const items = new Map<string, string[]>();
      for (const w of db.prepare("SELECT key, isbns FROM works WHERE kind = 'zotero' AND isbns != '[]'").all() as { key: string; isbns: string }[]) {
        for (const isbn of new Set((JSON.parse(w.isbns) as string[]).map(isbn13))) items.set(isbn, [...items.get(isbn) ?? [], w.key]);
      }
      const sharing = (isbns: string[]) => [...new Set(isbns.flatMap((isbn) => items.get(isbn13(isbn)) ?? []))];
      // ISBNs printed in the text, which many Calibre records lack (Interop test 2, finding 2), keyed as rebuildWorks keys the book's work.
      const printed = new Map<string, string[]>();
      for (const b of books) {
        const key = b.calibre_uuid ? `calibre:${b.calibre_uuid}` : b.book_id;
        printed.set(key, [...printed.get(key) ?? [], ...isbnsOf((b.isbn_candidates ?? []).join(" "))]);
      }
      return calibreWorks(db).flatMap((w) => {
        const shared = sharing(JSON.parse(w.isbns) as string[]);
        if (shared.length) return [{ ref: w.key, detail: `"${w.title}" shares an ISBN with ${shared.join(", ")}.`, severity: "drift" as const, allowanceMs: null }];
        const inText = sharing(printed.get(w.key) ?? []);
        return inText.length ? [{ ref: w.key, detail: `"${w.title}" prints an ISBN of ${inText.join(", ")} in its text (not in its Calibre record).`, severity: "drift" as const, allowanceMs: null }] : [];
      });
    },
  },
  {
    name: "zotero-readers-in-step",
    fix: "the reader's repository",
    feeds: () => [],
    run: (db, env, at) => zoteroReaders(env).flatMap((reader) => {
      const last = db.prepare("SELECT MAX(last_read) AS at FROM zotero_readers WHERE address = ?").get(reader.address) as { at: string | null };
      const allowed = 3 * reader.seconds * 1000;
      if (last.at && at - Date.parse(last.at) <= allowed) return [];
      const when = last.at ? `last read at ${last.at}` : "has not read since this was first checked";
      return [{ ref: reader.name, detail: `${reader.name} (${reader.address}) ${when}; it syncs every ${reader.seconds} s. It may have gone back to zotero.org, or its sync stopped.`, severity: "drift" as const, allowanceMs: allowed }];
    }),
  },
];

/**
 * Whose data a finding's fix changes, as a suite service name: what a dashboard counts it against, and what
 * /worklist?owner= filters by. "person" would be no help here, since everything on the worklist waits for one.
 */
export function ownerOf(check: string, ref: string, detail: string): string {
  switch (check) {
    case "items-exist": return ref.startsWith("book:") ? "corpus-mcp" : "quote-mcp";
    case "papers-are-works": return "papers-mcp";
    case "readings-are-works": case "papers-readings-overlap": return "readings-mcp";
    case "one-quote-work-per-item": return "quote-mcp";
    // A citekey a Calibre book also has came from corpus-mcp (pinned or proposed); two items' clash is fixed in Zotero.
    case "one-work-per-exact-key": return !ref.startsWith("citekey:") ? "holdings-mcp" : /\bcalibre:|\bmain:/.test(detail) ? "corpus-mcp" : "zotero-mcp";
    case "filed-but-unmatched": case "likely-missed-matches": return "corpus-mcp";
    case "citekey-aliases": return "zotero-mcp";
    case "zotero-readers-in-step": return ref;
    default: return "holdings-mcp";
  }
}

/** Services and sources: shown on /worklist as a banner, since no row of data would fix them. */
export const SERVICE_CHECKS = new Set(["zotero-readers-in-step"]);

/** A citekey on one work in each library is the same work twice, which is expected; two works in one library clash. */
function acrossLibraries(detail: string): boolean {
  const libraries = detail.match(/(?:users|groups)\/\d+/g) ?? [];
  return libraries.length > 1 && new Set(libraries).size === libraries.length;
}

/** Whether a finding should wait for a person (on /worklist): anything failing, plus the kinds only a person ever resolves. */
export function needsPerson(check: string, ref: string, detail: string, severity: string): boolean {
  if (SERVICE_CHECKS.has(check)) return false;
  if (severity === "fail") return true;
  if (check === "likely-missed-matches" || check === "papers-readings-overlap") return true;
  return ref.startsWith("citekey:") && !acrossLibraries(detail);
}

/** HOLDINGS_ZOTERO_READERS: who should be reading /zotero, as name=address:seconds[,…]. A bad entry is an error, not a silent gap. */
export function zoteroReaders(env: NodeJS.ProcessEnv = process.env): { name: string; address: string; seconds: number }[] {
  return (env.HOLDINGS_ZOTERO_READERS ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const m = /^([^=]+)=(.+):(\d+)$/.exec(entry);
    if (!m || !Number(m[3])) throw new Error(`HOLDINGS_ZOTERO_READERS: "${entry}" isn't name=address:seconds.`);
    return { name: m[1].trim(), address: m[2].trim(), seconds: Number(m[3]) };
  });
}

/** Why a check can't give a verdict now: the feeds it rests on that failed, are stale, or haven't answered. */
function unusable(db: DB, names: string[]): string | null {
  const feeds = new Map(holdingsFeeds(db).map((f) => [f.name, f]));
  const bad = names.map((name) => {
    const feed = feeds.get(name);
    return !feed ? `${name} has no data` : feed.error ? `${name} failed` : feed.stale ? `${name} is stale` : null;
  }).filter(Boolean);
  return bad.length ? bad.join("; ") : null;
}

/** Runs every check and stores what it found. One check that throws is reported skipped; the rest still run. */
export function runChecks(db: DB, env: NodeJS.ProcessEnv = process.env, at = Date.now()): void {
  const stamp = new Date(at).toISOString();
  const previous = db.prepare("SELECT ref, first_seen FROM check_findings WHERE check_name = ?");
  const remove = db.prepare("DELETE FROM check_findings WHERE check_name = ?");
  const insert = db.prepare("INSERT INTO check_findings (check_name, ref, detail, severity, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)");
  const save = db.prepare(`INSERT INTO checks (name, result, fix, feeds, reason, at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (name) DO UPDATE SET result = excluded.result, fix = excluded.fix, feeds = excluded.feeds, reason = excluded.reason, at = excluded.at`);
  const dismissals = db.prepare("SELECT ref FROM check_dismissals WHERE check_name = ?").pluck();
  const undismiss = db.prepare("DELETE FROM check_dismissals WHERE check_name = ? AND ref = ?");
  const forget = db.prepare("DELETE FROM checks WHERE name = ?");
  // A check this build no longer has leaves nothing behind (tools-skills-use moved to authoring-ops-mcp).
  const known = CHECKS.map((c) => c.name);
  const marks = known.map(() => "?").join(", ");
  for (const table of ["checks", "check_findings", "check_dismissals"]) {
    db.prepare(`DELETE FROM ${table} WHERE ${table === "checks" ? "name" : "check_name"} NOT IN (${marks})`).run(...known);
  }
  for (const check of CHECKS) {
    let applies = true;
    try { applies = check.applies?.(env) ?? true; } catch { /* a bad setting is reported by the check itself */ }
    if (!applies) {
      remove.run(check.name);
      forget.run(check.name);
      continue;
    }
    let findings: Finding[];
    const feeds = check.feeds(db, env);
    const reason = unusable(db, feeds);
    try {
      if (reason) throw new Error(reason);
      findings = check.run(db, env, at);
    } catch (error) {
      save.run(check.name, "skipped", check.fix, JSON.stringify(feeds), (error as Error).message, stamp);
      continue;
    }
    db.transaction(() => {
      const seen = new Map((previous.all(check.name) as { ref: string; first_seen: string }[]).map((r) => [r.ref, r.first_seen]));
      remove.run(check.name);
      let result: "ok" | "drift" | "fail" = "ok";
      const refs = new Set<string>();
      for (const f of findings) {
        if (refs.has(f.ref)) continue;
        refs.add(f.ref);
        const first = seen.get(f.ref) ?? stamp;
        const late = f.severity === "drift" && f.allowanceMs != null && at - Date.parse(first) > f.allowanceMs;
        const severity = late ? "fail" : f.severity;
        insert.run(check.name, f.ref, f.detail, severity, first, stamp);
        if (severity === "fail") result = "fail";
        else if (result === "ok") result = "drift";
      }
      // A finding that went away takes its dismissal with it; if it returns, it's a new question.
      for (const d of dismissals.all(check.name) as string[]) if (!refs.has(d)) undismiss.run(check.name, d);
      save.run(check.name, result, check.fix, JSON.stringify(feeds), null, stamp);
    })();
  }
}

interface FindingRow { check_name: string; ref: string; detail: string; severity: string; first_seen: string; last_seen: string }

/**
 * The stored results, with up to ten examples each; since: only findings first seen at or after that time.
 * Each example has its owner and whether it's waiting on /worklist (needs a person, not dismissed); owners and
 * waiting count every finding, not only the examples.
 */
export function checkResults(db: DB, since?: string) {
  const feeds = new Map(holdingsFeeds(db).map((f) => [f.name, f.ok_at]));
  const rows = db.prepare("SELECT name, result, fix, feeds, reason, at FROM checks ORDER BY name").all() as { name: string; result: string; fix: string; feeds: string; reason: string | null; at: string }[];
  const findings = db.prepare(`SELECT check_name, ref, detail, severity, first_seen, last_seen FROM check_findings
    WHERE check_name = ? AND (? IS NULL OR first_seen >= ?) ORDER BY severity = 'fail' DESC, first_seen, ref`);
  const dismissed = new Set((db.prepare("SELECT check_name, ref, detail FROM check_dismissals").all() as { check_name: string; ref: string; detail: string }[])
    .map((d) => JSON.stringify([d.check_name, d.ref, d.detail])));
  return rows.map((row) => {
    const all = (findings.all(row.name, since ?? null, since ?? null) as FindingRow[]).map((f) => ({ ...f,
      owner: ownerOf(f.check_name, f.ref, f.detail),
      waiting: needsPerson(f.check_name, f.ref, f.detail, f.severity) && !dismissed.has(JSON.stringify([f.check_name, f.ref, f.detail])) }));
    const tally = (some: typeof all) => some.reduce<Record<string, number>>((n, f) => ({ ...n, [f.owner]: (n[f.owner] ?? 0) + 1 }), {});
    return {
      name: row.name, result: row.result, count: all.length, fix: row.fix, checked_at: row.at,
      ...(row.reason ? { reason: row.reason } : {}),
      ...(all.length ? { first_seen: all.map((f) => f.first_seen).sort()[0] } : {}),
      feeds: (JSON.parse(row.feeds) as string[]).map((name) => ({ name, ok_at: feeds.get(name) ?? null })),
      owners: tally(all), waiting: tally(all.filter((f) => f.waiting)),
      examples: all.slice(0, EXAMPLES).map(({ ref, detail, severity, first_seen, last_seen, owner, waiting }) => ({ ref, detail, severity, first_seen, last_seen, owner, waiting })),
    };
  });
}

/** Who has read /zotero, for anyone asking whether a service switched. */
export function zoteroReads(db: DB) {
  return db.prepare("SELECT address, library, last_read, last_since FROM zotero_readers ORDER BY address, library").all();
}

/** How many checks stand at each result, and which fail, for /health. */
export function checkSummary(db: DB) {
  const rows = db.prepare("SELECT name, result FROM checks ORDER BY name").all() as { name: string; result: string }[];
  const count = (result: string) => rows.filter((r) => r.result === result).length;
  return { ok: count("ok"), drift: count("drift"), fail: count("fail"), skipped: count("skipped"), failing: rows.filter((r) => r.result === "fail").map((r) => r.name) };
}

/** Records a read of /zotero: the first page of a listing, or /deleted, so one write per sync request rather than per page. */
export function recordZoteroRead(db: DB, address: string | undefined, library: string, since: number): void {
  db.prepare(`INSERT INTO zotero_readers (address, library, last_read, last_since) VALUES (?, ?, ?, ?)
    ON CONFLICT (address, library) DO UPDATE SET last_read = excluded.last_read, last_since = excluded.last_since`)
    .run((address ?? "unknown").replace(/^::ffff:/, ""), library, now(), since);
}
