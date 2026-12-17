# holdings-mcp

What do I have, and in what form? One lookup over every work, whatever the medium: an item filed in Zotero,
a Calibre book with or without text, an article or web page in readings-mcp, a paper book with quotes in quote-mcp. Each work is keyed the way every
other authoring service keys it (the Zotero item, its citekey) and says what can be done with it next: read
its text, find its quotes and notes, cite it.

It keeps a mirror of the Zotero libraries listed in `HOLDINGS_ZOTERO_LIBRARIES` (a library taken off the list is
dropped from the mirror at the next refresh) and polls four feeds: corpus-mcp's books, quote-mcp's quote
counts, papers-mcp's indexed papers (Zotero items whose PDFs it can search, listed as their text holding), and
readings-mcp's indexed readings (`HOLDINGS_READINGS_URL`). A reading of a Zotero item is a text holding of it; a
scanned excerpt of a shelf book is a text holding of the book, marked `coverage: "excerpt"` with its
`excerpt_range`; a reading not yet filed is a work of its own, `reading:<uuid>`, which keeps resolving once it is. It writes to none of them, and its MCP tools are read-only. [PLAN.md](PLAN.md) is the plan of record.

corpus-mcp and quote-mcp read Zotero through it, so only holdings-mcp syncs with zotero.org (see
[Zotero through holdings-mcp](#zotero-through-holdings-mcp)). Writes to Zotero go through zotero-mcp.

## MCP tools

Through the portal, which prefixes each server's tools, these appear as `holdings_find_work`, `holdings_get_work`, and `holdings_status`.

| Name | What it does |
|---|---|
| `find_work` | Works by words in the title or creators, by author, by any key, or by what they have (`text`, `file`, `quotes`, `notes`). |
| `get_work` | One work by any key: every key it has, every holding, and what stands in the way of citing it. |
| `status` | Each source's freshness and errors, counts, Calibre books not yet filed, and feed entries that couldn't be placed. |

Every tool takes any key a work has, and the answer lists all of them:
`zotero:<library>/<item key>` (the work's key), the citekey (`@` optional), the bare item key, a Calibre book
id (`main:42`), `calibre:<uuid>`, `quote:<id>`, or an ISBN. A Calibre book not filed in Zotero is keyed
`calibre:<uuid>`, and a quoted work quote-mcp can't match to one item is keyed `quote:<id>`. Once the work
is filed and matched, its old key is recorded under `former_keys` and keeps resolving.

## Quick start

Requires Node.js 22 or later; `better-sqlite3` compiles natively.

```bash
npm install
cp .env.example .env    # then set HOLDINGS_ZOTERO_API_KEY, and the feed URLs once they're deployed
npm run refresh         # sync Zotero, poll the feeds, build the works
npm run serve           # MCP at http://localhost:8000/mcp, refreshing every 2 minutes
```

`npm run holdings -- status` prints what the `status` tool answers. Run the tests with `npm test`.

## Zotero through holdings-mcp

Research to-dos from any source whose citekeys begin with `placeholder` (case-insensitive, with an optional leading `@`) are excluded from the holdings index;
they and their notes remain intact in Zotero and its mirror. Incomplete real references remain searchable.

The root library page allows read-only browsing through the Cloudflare tunnel without sign-in;
its tunnel view has no Admin link. Search result citekeys link to the Zotero record, falling back to the corpus or quote record for works outside Zotero. Calibre, Zotero, and quote glyphs link directly to their respective records. Expand the disclosure arrow for Zotero desktop links and locating instructions
for each Calibre copy (library, book ID, formats, and an exact `id:` search). On the LAN,
Calibre links open the book’s corpus detail page; set `HOLDINGS_CATALOG_URL` to your public
corpus catalogue base URL to offer book links to tunnel visitors too. Without a public catalogue,
remote visitors still see the locating instructions. Set `HOLDINGS_QUOTES_URL` to the public quote site
to link directly to each current quote-store record, including works matched to Zotero. A paper papers-mcp has
indexed links to its papers-mcp page on the LAN (PDFs and reader); set `HOLDINGS_PAPERS_SITE_URL` to the public
papers catalogue to link tunnel visitors to its catalogue entry (bibliographic details only). Zotero child notes are counted in results and included by the Notes filter. Their readable text appears in expanded details on the LAN; public visitors see the count and a link to the Zotero record. `/admin`, `/worklist`, the Zotero mirror, and maintenance APIs
remain LAN-only (authenticated tunnel requests get a 404). MCP and health requests through the tunnel
continue to require a verified Cloudflare Access token. Existing portal registrations at the root URL
remain supported: authenticated MCP POSTs at `/` use the same transport as `/mcp`, while ordinary
browser GETs show the library. Anonymous root POSTs remain disallowed.

On the LAN, the server also answers the part of the Zotero Web API that
corpus-mcp and quote-mcp sync with, from its mirror, notes included:

| Request | Answers |
|---|---|
| `GET /zotero/<library>/items` | Items changed since a library version: `since`, `includeTrashed`, `itemType`, `itemKey`, `limit` (100 at most), `start`, `format=json` |
| `GET /zotero/<library>/items/top` | The same, for items without a parent |
| `GET /zotero/<library>/deleted` | Keys deleted for good since a version (`since`) |
| `POST /api/refresh` | Refreshes now, after any refresh already running: for a service that just wrote to Zotero |
| `/` | Read-only library browsing, also available through the Cloudflare tunnel without sign-in. Library search with minimal stat cards, title/author and exact-key search, and material filters. Search uses `q`, `key`, `has` (text/file/quotes/notes), and `offset` |
| `/admin` | Library maintenance: worklist access, complete formatted health and check responses (including deployment metadata, finding timestamps, source snapshots, and Zotero readers), feed freshness, and live service links. Addresses can be overridden with `HOLDINGS_LINKS` |
| `/worklist` | The page below: what the checks found that needs a person; `?owner=<service>` for one owner's |
| `GET /api/worklist` | The same as JSON, uncapped: `{ owner, count, worklist, items: [{ check, label, owner, severity, ref, detail, fix, first_seen, target? }] }`; `?owner=` as above |
| `GET /api/bibliography?citekeys=a,b` | A bibliography for the citekeys a document cites (500 at most; `keys=zotero:<library>/<item key>` asks for an item by key instead, for one with no citekey, its `id` the key as asked), so a renderer needn't be handed a `.bib`: `items` (CSL JSON from the mirror, each `id` the citekey), `unfiled` (Calibre books and readings not in Zotero that have the citekey, pinned or only proposed: a book with the `book_id` to ask corpus-mcp's `/api/csl` about, a reading with the `reading_uuid` to ask readings-mcp's `/api/csl?reading=reading:<uuid>` about), `ambiguous` (a citekey two works share, with its candidates), and `missing` |
| `GET /api/checks` | The cross-service checks in full, and who last read `/zotero`; `since=<time>` limits findings to those first seen since then |
| `GET /api/zotero/stats` | Each mirrored library in numbers, counts only: items (by type), notes, attachments, annotations, the trash, collections and saved searches, its version, and when it last synced. Items come from the mirror; collections and searches from Zotero's `Total-Results`, asked at a refresh that finds the library changed (the mirror doesn't keep them). authoring-ops-mcp shows them on zotero-mcp's page |

Each sets `Last-Modified-Version` and, for listings, `Total-Results`, as Zotero does. The versions are
Zotero's own, so a service that synced from Zotero carries on from its version. Any other parameter
(`q`, `tag`, `sort`, …) is refused rather than ignored. To switch a service, set its base URL:

```bash
CORPUS_ZOTERO_API=http://holdings-mcp.localdomain:8000/zotero   # corpus-mcp
QUOTE_ZOTERO_API=http://holdings-mcp.localdomain:8000/zotero    # quote-mcp
```

It's as fresh as the last refresh: every `HOLDINGS_REFRESH_SECONDS` (120 by default), or sooner with
`POST /api/refresh`.

## Cross-service checks

After every refresh holdings-mcp tests what must hold between the services and reports it; it never fixes
anything ([docs/cross-service-checks.md](docs/cross-service-checks.md)). `/health` has the summary,
`status` and `GET /api/checks` the results. `/worklist` on the LAN lists what needs a person, with links
to where each fix happens: anything failing, likely missed matches, and a citekey clash inside one library. A
citekey shared across two mirrored libraries is expected and left out. Fix an item at its source and it leaves at the
next refresh. To accept one, dismiss it with a reason, kept in the store; different wording brings it back, as does
its returning after it went away. `GET /api/citekey-aliases` on the LAN lists, for zotero-mcp's alias job,
the citekeys items had that their Extra's `tex.ids` lacks (the `citekey-aliases` check's findings, less any
dismissed): `{ version, generated_at, result, count, findings: [{ kind: "missing-alias", library, item_key, alias,
current_key, recorded_at, work }] }`. To check who reads the Zotero mirror, list them:

```bash
HOLDINGS_ZOTERO_READERS=corpus-mcp=192.168.1.179:300,quote-mcp=192.168.1.210:1800   # name=address:seconds it syncs every
```

Whether each service still lists the tools the authoring skills call is checked by authoring-ops-mcp, which
also reports whether each service is up. `HOLDINGS_TOOL_SERVERS` is no longer read.

The whole-suite interop runs that used to be kept here (The Chamber and the System, The Glass Office, and the Glass
Office brief, plan, and follow-up) are in authoring-ops-mcp's `docs/interop/`. The two portal-article essays that
sat untracked in `docs/demo` are authoring-skills' `examples/portal-article/`.

## Deploying

On its own LXC (`holdings-mcp.localdomain`, port 8000), on quote-mcp's pattern:

```bash
npm run deploy -- --provision   # once: Node 22, the holdings user, directories
npm run deploy -- --env         # copy the Zotero and feed settings from .env to /etc/holdings-mcp/env
npm run deploy                  # build, test, install a release, health-check, roll back on failure
```

A deploy whose migration changes the store's schema keeps a copy of the store from before it, and a
rollback puts that copy back, since the previous release refuses a newer schema.

A nightly timer backs the store up to `/var/lib/holdings-mcp/backups` and keeps 14 days. Everything in the
store can be rebuilt from Zotero and the feeds except `former_keys`, which is why it's backed up.
After the first deploy, add a Cloudflare Access application for the host and add it to the Authoring MCP portal.
