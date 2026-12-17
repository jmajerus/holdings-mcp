# Cross-service checks

**Status: proposed 2026-11-03, revised 2026-11-04 after phase 4. Step 1 of "Order of work" is built
(`src/checks.ts`); the quote and anchor checks and the deploy step aren't.**

Each service tests its own logic, and each passes. The bugs found so far
live in the seams, where one service assumes what another has already
done. The example that prompted this brief: quote-mcp's take-over of
corpus-mcp's quotes returned an existing quote with the same words before
it asked corpus-mcp anything, so the origin, the tags, and the anchor were
never recorded. quote-mcp's tests passed, because from its side returning
the existing quote was right; Copilot caught it in review. Phase 4 showed a second kind of gap:
after corpus-mcp and quote-mcp switched to reading Zotero through holdings-mcp, nothing over HTTP
could show they had, and confirming it took a person running commands on each server.

holdings-mcp already reads from every service and changes nothing, so it's
where the seams get checked. After each refresh it tests a short list of
things that must hold between the services, and reports what it found.

## Rules

- **Read-only.** A check never fixes anything. Each names the repository
  that owns the fix.
- **Two severities.** `fail`: the data is wrong (a dangling id, an item that
  isn't there). `drift`: something expected to heal on its own hasn't
  yet (an anchor waiting for its retry, a match not yet confirmed). Drift
  that lasts longer than its allowance becomes `fail`.
- **Age matters.** Each finding is stored with when it was first and last seen, so a
  finding that's been there for a minute (a feed between refreshes) reads
  differently from one that's been there for a week.
- **No verdict on stale inputs.** A check whose inputs include a feed that
  failed or is stale reports `skipped`, naming the feed,
  rather than passing or failing on old data. `holdings_status` already marks a feed stale
  after 30 minutes without a good fetch; the checks use that.
- **Examples, not dumps.** Each check reports a count and up to ten
  examples (ids and keys), enough to start fixing.
- **Correct data passes.** A check fires only on something that is wrong or waiting. Editions
  that share an ISBN, or duplicates that share a citekey, are allowed (`find_work` already asks the
  caller to pick), so no check fails on them.

## The checks

### Works and keys (holdings-mcp and its feeds)

These need nothing beyond what holdings-mcp reads today.

| Check | Severity | What it catches | Fix in |
|---|---|---|---|
| **Items that exist.** Every Zotero item the books or counts feed names is a work in holdings-mcp's mirror (not trashed, deleted, or missing). An entry with no `work_id` whose item is gone isn't placed on any work, and the finding says so. Replaces the `problems` list `holdings_status` had. | drift (an hour), then fail: quote-mcp's counts only learn of a trashed item at its next import, up to half an hour later | A book or quotes still tied to an item trashed in Zotero; quotes lost from the holdings because their entry couldn't be placed | corpus-mcp or quote-mcp |
| **One quote-mcp work per item.** No two quote-mcp works in the counts feed name the same Zotero item. | fail | A filing that should have merged works (`former_work_ids`) and didn't | quote-mcp |
| **One work per exact key.** No Zotero item key, Calibre UUID, Calibre book id, `reading:` key, or `quote:` id names two works. Citekeys two works share are reported as drift (two libraries' Better BibTeX keys colliding, or duplicate items); ISBNs aren't checked. | fail; drift for citekeys | An exact key that resolves to the wrong work; a former key reused | holdings-mcp; Zotero for citekeys |
| **Citekey aliases.** The suite's rule: whoever changes a Zotero citekey keeps the old one in the item's Extra as `tex.ids: old, …`, which Better BibTeX exports as BibLaTeX `ids`, so a build that reads only an exported `.bib` still finds it. Reports an alias that is another work's citekey now, and a changed citekey holdings-mcp kept in `former_keys` that the item's `tex.ids` lacks (changed without the rule, as in desktop Zotero). | drift (reported, never fails) | A manuscript citing an old key that its book build can't find; an alias pointing two ways | Zotero (the item's Extra) |
| **Papers are works.** Each item papers-mcp's papers feed lists is a work in the Zotero mirror. Left out unless `HOLDINGS_PAPERS_URL` is set. | drift (an hour), then fail | papers-mcp and holdings-mcp catching up with a trashed or deleted item at different times | papers-mcp |
| **Readings are works.** Each Zotero item readings-mcp's readings feed names (as the reading's item, or the book it's an excerpt of) is a work in the Zotero mirror; until it is, the reading stands as its own `reading:<uuid>` work. Left out unless `HOLDINGS_READINGS_URL` is set. | drift (an hour), then fail | readings-mcp and holdings-mcp catching up with a trashed or deleted item at different times | readings-mcp |
| **Papers and readings don't overlap.** No Zotero item is indexed both by papers-mcp (its PDFs in Zotero) and by readings-mcp (a reading of the item, or an excerpt of it). Left out unless both `HOLDINGS_PAPERS_URL` and `HOLDINGS_READINGS_URL` are set. | drift (reported, never fails); waits on the worklist | The same text indexed twice, with two sets of page labels to cite from | a person: unlink the reading in readings-mcp, or remove the PDF from the Zotero item |
| **Filed but unmatched.** A `calibre:` work whose UUID is in a Zotero item's Extra (`Calibre UUID: …`) in holdings-mcp's mirror. Each finding names the item's library. | drift (an hour), then fail | corpus-mcp's mirror lagging. An item filed in `groups/61098` can never match: corpus-mcp matches against one library (`CORPUS_ZOTERO_LIBRARY`, `users/827407`), and holdings-mcp mirrors two. Until corpus-mcp reads both, those findings stay `fail` and say why. | corpus-mcp |
| **Likely missed matches.** A `calibre:` work and a Zotero item that share an ISBN, from the Calibre record or, failing that, printed in the book's text (the feed's `isbn_candidates`). | drift (reported, never fails); `skipped` if corpus-mcp's books feed sends no `isbns` or `isbn_candidates` | Matches waiting for a person; 558 books were unmatched at deploy. corpus-mcp's `/admin/zotero` lists a pair only when title, first author, and year agree, so the worklist links the book's own page | a person, on the book's page in corpus-mcp (pin the item's citekey) |

### Zotero readers (holdings-mcp ↔ corpus-mcp, quote-mcp)

holdings-mcp records, for each client address and library, when it last read `/zotero/<library>/…` (a
listing's first page, or `/deleted`) and the `since` it asked from. That needs nothing from the other services.

| Check | Severity | What it catches | Fix in |
|---|---|---|---|
| **Readers in step.** Each service configured as a reader (`HOLDINGS_ZOTERO_READERS`, e.g. `corpus-mcp=192.168.1.179:300,quote-mcp=192.168.1.210:1800`: address and sync interval in seconds) has read `/zotero` within three of its intervals. The `since` it last asked from is shown beside it, so a reader stuck on an old version is visible too. | drift (three intervals), then fail | A service that went back to reading zotero.org (a lost env line, a deploy that didn't push it), or whose sync timer stopped | the reader's repository |

### Tools the skills call (moved)

Built here 2026-11-14 and moved to authoring-ops-mcp on 2026-11-17, with the list of tools (now `tools-used.json`
in authoring-skills). It asked about services and skills, not works, and needed nothing from the mirror. The
rule for what stays: a check belongs here if it needs the store of works to answer.

### Quotes and anchors (corpus-mcp ↔ quote-mcp)

These need the snapshots under "What holdings-mcp needs from the others".

| Check | Severity | What it catches | Fix in |
|---|---|---|---|
| **Verified without an anchor.** Every quote-mcp quote checked against a Calibre book has an anchor in corpus-mcp under its id. Quotes flagged `anchor_missing` count as drift for a day (`retryAnchors` posts them again after each import), then fail. | fail / drift | The take-over bug above; a lost `POST /api/anchors` | quote-mcp |
| **Anchor without a quote.** Every corpus-mcp anchor's `quote_id` is a quote in quote-mcp. | fail | A quote deleted or merged without `DELETE /api/anchors` | quote-mcp |
| **Anchor on the wrong book.** An anchor's `calibre_uuid` is a book of the quote's work. | fail | An anchor posted under the wrong id; a work merged into the wrong item | quote-mcp |
| **Orphans passed on.** An anchor corpus-mcp has marked `orphaned` shows on its quote in quote-mcp as `anchor_lost`. quote-mcp follows `GET /api/anchors/changes` (quote-mcp #9), so this is drift for one quote-mcp import interval, then fail. | drift, then fail | A rescan that lost a quote's place, unseen by quote-mcp | quote-mcp |
| **corpus-mcp holds no quotes.** corpus-mcp's own store is empty apart from quotes 1 (waiting on the user) and 2 (a test quote, skipped). The take-over of the rest is done (old→new 1→831, 3→830, 4→829, 5→828). Dropped once corpus-mcp's quote tools retire and its store is empty. | fail | A quote saved through corpus-mcp's retiring `save_quote` | corpus-mcp, then quote-mcp |

### Later

When phase 5 lands: every concept quote-mcp resolves a tag to is a term in
terminology-mcp that isn't retired, and quote-mcp's and corpus-mcp's
changelog cursors are within a few changes of terminology-mcp's head.

## What holdings-mcp needs from the others

The quote and anchor checks need read-only snapshots. Each is LAN-only, with an ETag, like the feeds:

| From | Endpoint | Gives |
|---|---|---|
| corpus-mcp | `GET /api/anchors/changes` from the start (exists), or `GET /api/anchors` | Every anchor: `quote_id`, `calibre_uuid`, `status`, `updated_at`. No text: the checks need only the ids. Replaying the changes feed from the start gives every anchor's current state if corpus-mcp never trims its log; ask corpus-mcp before adding a second route. |
| quote-mcp | `GET /api/holdings/quotes` | Every quote that has, or should have, an anchor: `id`, `work_id`, `calibre_uuid` of its book, `status`, `flags`, and its origins (`kind`, `ref`). |
| corpus-mcp | `GET /api/quotes` (exists) | Its own quotes, for the "holds no quotes" check. Already paged at 200. |

## Where results show

- **`holdings_status`** gains `checks`: each check's name, result (`ok`,
  `drift`, `fail`, `skipped`), count, first and last seen, the feeds it used with
  their age, and up to ten examples. Its `problems` list goes.
- **`/health`** gains a summary: how many checks are `ok`, `drift`, `fail`, and `skipped`, and
  the names of those failing, so the state is visible over HTTP without MCP.
- **`GET /api/checks`** (LAN only) returns the full results, as `holdings_status` does.
  Each example has an `owner`, the suite service whose data its fix changes (`corpus-mcp`, `quote-mcp`,
  `papers-mcp`, `readings-mcp`, `zotero-mcp`, `holdings-mcp`, or a Zotero reader's name), and `waiting`, true when it's open on
  `/worklist`. Since examples stop at ten, each check also has `owners` and `waiting`, counts per owner of all its
  findings and of those waiting: `{ "corpus-mcp": 2, "quote-mcp": 1 }`. The check's `fix` text stays as it is.
- **`checks` and `check_findings` tables** keep each check's last result, and findings with when each was
  first and last seen, so the results can say how long something's been wrong. `holdings_status` and
  `GET /api/checks` also list `zotero_readers`.

On live data at 2026-11-04: five checks `ok`, none failing; `one-work-per-exact-key` at
`drift` with 41 citekeys (28 a work held in both libraries, 11 pairs of placeholder records, 2 pairs inside one library); `likely-missed-matches` `ok` with none, across the 72 unmatched books with an ISBN (the other 486 have none in Calibre).

**`/worklist`** (built) is a LAN page over these results for what needs a person, with links to the fix and a
dismissal with a reason. `/worklist?owner=<service>` lists only that owner's items; an owner with none
is an empty list. `GET /api/worklist?owner=<service>` (LAN only) returns the same items as JSON, uncapped, with
the sentence the page shows as `fix` and, where there is one, `target: { service, id }`: the object the fix acts on
in the owner's service (a corpus-mcp book id, a quote-mcp work id, a papers-mcp item key, a readings-mcp reading UUID), so a service can show
its own items on its admin pages. It isn't a queue of its own. The parser audit's records in quote-mcp aren't in it; step 2's
quote feed would bring them in.

## Checks after a deploy

corpus-mcp's and quote-mcp's deploys run from the workstation against their own servers; they
can't run a holdings-mcp command, whose store is on holdings-mcp's server. So after its release
switch a deploy calls holdings-mcp over the LAN:

1. `POST /api/refresh`, so the checks see the newly deployed service's feeds.
2. `GET /api/checks?since=<the release switch>`, which reports the findings first seen since then.

Only new findings count, so a finding that was there before the deploy doesn't block an unrelated
one. A new `fail` is printed as a warning and doesn't roll the deploy back: a rollback puts back
code, units, and schema, not data a release has already sent to another service. Once the checks
have run for a while without false alarms, a new `fail` can fail the deploy.

## Tests

Each check gets a fixture in which its invariant is broken, and a test that
it's reported, and a fixture of correct data it must pass (editions sharing an ISBN; a feed
between refreshes). The first broken fixture is the take-over bug above: a corpus-mcp quote whose
words quote-mcp already has, taken over without its origin, tags, or
anchor. The verified-without-an-anchor check should fail on it.

## Order of work

1. Built. In holdings-mcp alone: the tables and results in `holdings_status`, `/health` and
   `GET /api/checks`; the works-and-keys checks (replacing `problems`); and the Zotero-readers check.
2. The snapshots: ask corpus-mcp whether its changes feed is a full history, and add
   `GET /api/holdings/quotes` in quote-mcp; then the quote and anchor checks.
3. The deploy step (refresh, then new findings since the switch) in corpus-mcp's and quote-mcp's
   deploys, as a warning first.
