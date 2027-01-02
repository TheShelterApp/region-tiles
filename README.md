# region-tiles

Pre-baked admin-region polygons (country / province / district) + a country-keyed
point→region lookup index for **TheShelter**. When a user taps an earthquake, the
app highlights the admin region containing the epicenter, at a granularity chosen
by magnitude. Everything is static and served from a public GitHub repo via
jsDelivr — no runtime tiling, no server, no vector-tile decoding on the client.

> Boundaries © geoBoundaries (CC-BY), Natural Earth. — see [LICENSES.md](LICENSES.md)

## Levels

| Level | Meaning        | Magnitude (thresholds live on iOS) | Count |
|-------|----------------|------------------------------------|-------|
| ADM0  | country        | `M ≥ 6.0`                          | 255   |
| ADM1  | province/state | `4.0 ≤ M < 6.0`                     | 4,596 |
| ADM2  | district       | `M < 4.0`                          | 59,993 |

## Region ids

Stable dotted hierarchy, identical in the index and the geometry filenames:

- ADM0 — `CUB`
- ADM1 — `CUB.7`
- ADM2 — `CUB.7.3`

Parent of any id: `id.split('.').slice(0, -1).join('.')`.
ISO3 shard of any id: `id.split('.')[0]`.

## CDN layout

```
index/
  adm0.json                 # [{id, name, bbox}] — all countries (one small file)
  adm1/<ISO3>.json          # [{id, name, bbox}] — a country's provinces
  adm2/<ISO3>.json          # [{id, name, bbox}] — a country's districts
geo/
  adm0/<ISO3>.geojson       # a GeoJSON Feature (country outline)
  adm1/<ISO3>/<id>.geojson  # a GeoJSON Feature (province)
  adm2/<ISO3>/<id>.geojson  # a GeoJSON Feature (district)
version.json                # {version, generated, source, counts, lookup, attribution}
LICENSES.md
```

Served like the earthquake feed:

```
https://cdn.jsdelivr.net/gh/TheShelterApp/region-tiles@<tag>/index/adm0.json
https://cdn.jsdelivr.net/gh/TheShelterApp/region-tiles@<tag>/geo/adm2/CUB/CUB.7.3.geojson
```

Mirror: `https://raw.githubusercontent.com/TheShelterApp/region-tiles/<tag>/…`.
Pin a git tag (`v1.0.0`) as `<tag>` so the app is reproducible; jsDelivr's CORS +
long cache are used as-is.

- **index entry:** `{ "id": "CUB.7.3", "name": "El Salvador", "bbox": [minLng, minLat, maxLng, maxLat] }`
- **geometry file:** a GeoJSON `Feature`, `geometry` = `Polygon` | `MultiPolygon`,
  coordinates **[lng, lat]** WGS84, `properties = {id, name, level, country}`.
  Display-simplified: **every file ≤ 150 KB** (the hard cap). Target ≤ ~5,000
  vertices; a few genuine many-island archipelago districts keep more parts and
  exceed that soft target while still fitting the 150 KB byte cap.

## Lookup variant: country-keyed bbox + point-in-polygon

The app holds no global raster. To resolve `(lat, lng, level) → region id`:

1. **Country:** bbox-prefilter `index/adm0.json`; for each candidate fetch
   `geo/adm0/<ISO3>.geojson` and point-in-polygon. If none contain the point
   (offshore epicenter), pick the country with the nearest polygon **edge**.
2. **Region:** fetch `index/adm{level}/<ISO3>.json`; bbox-prefilter → fetch the
   few candidate `geo/…` files → point-in-polygon; nearest-edge fallback otherwise.
   The geometry you fetch to hit-test **is** the geometry you draw — no waste.
3. **Fall back up:** if the level has no data for that country (e.g. a micro-state
   with no ADM2), fall back `adm2 → adm1 → adm0`.

A complete reference implementation is [`pipeline/lib/resolve.mjs`](pipeline/lib/resolve.mjs)
(`resolveRegion(lat, lng, level)`), exercised by the acceptance tests.

> **Note on cross-provider parenting.** ADM2 comes from geoBoundaries and ADM1
> from Natural Earth, so an ADM2 id's embedded parent (`CUB.7` in `CUB.7.3`) is
> derived by a build-time point-in-polygon join and can occasionally disagree
> with the ADM1 you'd resolve independently at the same point (~2% of districts,
> at borders). This is harmless: magnitude selects a single level to display, and
> "fall back up" re-queries the index rather than trusting the id's parent.

## Building

```bash
npm install
npm run build          # stage → normalize → simplify → index → version → validate
npm run build -- --restage   # also re-copy sources + re-download Natural Earth admin-0
npm run test:pipeline  # country codes, the pinned download, the workflow files, the lockfile (no network, no dependencies)
```

Sources are **read-only**: ADM2 + admin-1 are snapshotted from the NeoFeoda
`grid-gen/cache` (never modified); Natural Earth admin-0 is downloaded fresh.
Individual steps: `npm run stage|normalize|simplify|index|version|validate`.

The admin-0 download is pinned in `config.mjs` by commit (`NE_ADMIN0_URL`) and
sha256 (`NE_ADMIN0_SHA256`): the stage step accepts only those bytes, also for a
copy already in `src-data/`. Country codes become file names, so each must be
three capital letters A–Z after the aliases in `config.mjs` (`-99`, `-1` or an
empty code means "no country" and the row is skipped), and an ADM2 file must
already be named by its canonical code. Anything else stops the build.

mapshaper stays on 0.6.x, because it decides the published geometry. `package.json` overrides two of its
dependencies, `adm-zip` and `fflate`, to newer versions than it asks for; both overrides go away with the move to
mapshaper 0.8, which comes with a geometry rebuild. `pipeline/test/lockfile.test.mjs` holds the minimum versions.

Pipeline is idempotent: `geo/` and `index/` are byte-identical across rebuilds
from the same sources. `version.json`'s `generated` timestamp is the only varying
field — set `SOURCE_DATE_EPOCH` (unix seconds) to pin it for bit-reproducible builds.

## Publishing

Commit `geo/`, `index/`, `version.json` on a branch, merge it through a pull
request, then tag the merged commit and push only the tag; jsDelivr picks up the
tag.

```bash
git switch -c data-v1.0.0
git add geo index version.json README.md LICENSES.md
git commit -m "data v1.0.0"
git push -u origin data-v1.0.0      # open a pull request and merge it
git switch main && git pull --ff-only
git tag v1.0.0 && git push origin v1.0.0
```

### Size of the repository

jsDelivr gzips the files in transit, and by default does not support a GitHub
package **over 150 MB** or a file over 20 MB ([its README](https://github.com/jsdelivr/jsdelivr#readme)).
The package is the whole repository at the tag or branch in the URL. Its files are
121.8 MB (2027-01-01): `geo/` 105.0, `places/` 9.5, `index/` 5.5, `stats/` 1.3; on
disk they take more, as most are smaller than a disk block. The area tiles add
25 MB with their first refresh, which makes about 147 MB, and then some 0.6 MB a
year (about 7,700 earthquakes).

So there is room for the tiles, and for **little else**: a second places pack or
larger geometry does not fit beside them. Over the limit, `@main` (the statistics
and the tiles) and every tag made from then on would depend on the raw mirror.
Before adding anything of more than 1 MB, ask jsDelivr for a higher limit (an issue
in its repository), or move a tree, such as `stats/tiles5/`, to a repository of its
own. `npm run stats:verify` adds up the files as the next commit would have them and
fails over 149 MB, also with `--accept-drop`, so the monthly workflow stops before
its push; `npm run test:stats` checks the same.

## Offline SQLite bundle

An addition to the CDN for fully-offline point→region resolution on-device (the
per-region CDN files above stay the fallback). One SQLite file bundles all three
levels + a spatial index; iOS downloads it once and resolves locally.

- **`regions-db.json`** (committed to the repo root — the stable pointer iOS polls):
  `{ version, url, sizeBytes, sha256 }` where `url` is the direct download of the
  Release asset and `sizeBytes`/`sha256` are of the **`.gz`**.
- **`regions.sqlite.gz`** — the gzipped DB, published as a **GitHub Release asset**
  under tag **`bundle-v1`** (too big for comfortable jsDelivr; Releases handle 20–40 MB).

Schema (fixed — iOS depends on it exactly):

```sql
CREATE TABLE regions (
  id TEXT PRIMARY KEY,            -- 'USA' / 'USA.6' / 'USA.6.75'
  level INTEGER NOT NULL,         -- 0 / 1 / 2
  name TEXT NOT NULL,
  min_lng REAL NOT NULL, min_lat REAL NOT NULL, max_lng REAL NOT NULL, max_lat REAL NOT NULL,
  geometry BLOB NOT NULL          -- gzip of the BARE GeoJSON geometry object, [lng,lat] WGS84
);
CREATE INDEX idx_regions_level ON regions(level);
CREATE VIRTUAL TABLE regions_rtree USING rtree(rowid, min_lng, max_lng, min_lat, max_lat); -- rowid = regions.rowid
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);  -- version, generated, count_adm0/1/2, attribution
```

`geometry` is `gunzip` → a bare `{"type":"Polygon"|"MultiPolygon","coordinates":…}`
(no Feature wrapper) — the same simplified polygons as `geo/`. Note the R*Tree
column order is `(min_lng, max_lng, min_lat, max_lat)` (paired per axis).

iOS flow: read `regions-db.json` → if `version` changed, download `url`, verify
`sha256`/`sizeBytes`, gunzip → open. Resolve `(lat,lng,level)`:

```sql
SELECT r.id, r.name, r.geometry
FROM regions_rtree rt JOIN regions r ON r.rowid = rt.rowid
WHERE rt.min_lng <= :lng AND rt.max_lng >= :lng
  AND rt.min_lat <= :lat AND rt.max_lat >= :lat
  AND r.level = :level;
```

then gunzip each candidate's `geometry` and point-in-polygon to pick the container;
offshore/border → nearest by polygon edge; missing level → fall back up
`adm2→adm1→adm0` (same semantics as `pipeline/lib/resolve.mjs`).

Build + publish the bundle:

```bash
npm run sqlite                                   # -> dist/regions.sqlite(.gz) + regions-db.json
node pipeline/verify-sqlite.mjs                  # acceptance checks
gh release create bundle-v1 dist/regions.sqlite.gz --title "Region SQLite bundle v1" --notes "…"
git switch -c bundle-pointer        # then the pointer, through a pull request
git add regions-db.json && git commit -m "…" && git push -u origin bundle-pointer
```

Bump `BUNDLE_VERSION` in `config.mjs` on any geometry/composition change (and use
a new tag, e.g. `bundle-v2`, if you don't want to overwrite the existing asset).

## Area history statistics

Per country, the USGS ComCat earthquakes of magnitude 4.5 or more since 1500, from the earliest year ComCat has (its
earliest such earthquake is from 1568): the count, a yearly histogram, the strongest and the latest events.
TheShelter's event page shows the count of the event's country on its Statistics card ("N-year area history") and the
lists on the Previous earthquakes screen behind it.

> Earthquake data: U.S. Geological Survey, ANSS Comprehensive Earthquake Catalog (ComCat) — public domain
> (https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits, DOI 10.5066/F7MS3QZH).

```
stats/
  index.json            # schema, window, source, assignment rule, totals, {ISO3: count} for every country, and the
                        # sha256 and size of every country file and of tiles5/index.json
  adm0/<ISO3>.json      # one country (every ADM0 id of index/adm0.json, zero counts included)
  tiles5/               # every event since 1936 by 5-degree square (below, "Area tiles")
```

Served from `main` (refreshed monthly, so no tag):

```
https://cdn.jsdelivr.net/gh/TheShelterApp/region-tiles@main/stats/adm0/JPN.json
https://raw.githubusercontent.com/TheShelterApp/region-tiles/main/stats/adm0/JPN.json
```

A country file (`schemaVersion` 1; times are UTC, `[since, until)`):

```json
{
  "schemaVersion": 1, "id": "JPN", "name": "Japan",
  "since": "1500-01-01T00:00:00Z", "until": "2026-10-17T00:00:00Z",
  "minMagnitude": 4.5, "eventType": "earthquake",
  "source": "USGS ANSS Comprehensive Earthquake Catalog (ComCat)", "attribution": "…",
  "total": 26300,
  "histogram": { "startYear": 1500, "counts": [0, 0, …, 2, 4, 1, 0, 2, 5, …] },
  "largest": [ {"id": "official20110311054624120_30", "time": "2011-03-11T05:46:24Z", "mag": 9.1,
                "place": "2011 Great Tohoku Earthquake, Japan", "lat": 38.297, "lon": 142.373, "depth": 29}, … ],
  "recent":  [ … ]
}
```

`largest` (20, strongest first, equal magnitudes oldest first) and `recent` (20, newest first) carry the ComCat event
id (its page is `https://earthquake.usgs.gov/earthquakes/eventpage/<id>`), the time to the second, the preferred
magnitude, ComCat's place text as published (older ISC-GEM places carry `?` for the letters ComCat's text lost), the
epicentre and the depth in km (`null` when unknown). Times are ISO 8601 in the proleptic Gregorian calendar, as ComCat
publishes them (Apple's Foundation reads a date before 1582-10-15 as a Julian one: the same calendar date back, an
instant 9 or 10 days apart). Every country file is under 8 KB (the largest, the Dominican Republic's, 7,948 bytes;
1.33 MB in all), `index.json` about 33 KB.

**File hashes** — `index.json` names the exact bytes of every country file of the same commit, so a reader that trusts an
`index.json` can check any file it gets from a mirror:

```json
{
  "filePath": "adm0/{ISO3}.json",
  "files": { "ABW": {"sha256":"<64 hex digits>","bytes":3619}, … },
  "tiles5": {"sha256":"<64 hex digits>","bytes":<integer>}
}
```

`files` has one entry for every country of `countries`, and none without a file; it holds country codes only. `tiles5`,
the last key, names the exact bytes of `tiles5/index.json`, which names every square ("Area tiles"); an index without
the key has no tiles beside it. Read both files at one commit
(`@<commit>` instead of `@main`): a mirror may serve a branch's files from different months. In older commits
`files` was the path pattern (a string) that is now `filePath`; such an index has no hashes. `schemaVersion` stays 1, as
the country files did not change. A build writes the country files first, then the area tiles, and `index.json` last,
over the files as they are on the disk; a run that stops in between leaves the older index, which the tests then refuse.
After any change to a country file or a square outside a build, `npm run stats -- --files-only` writes the entries again.

**Window** (SHLTR-120) — from the earliest year ComCat has. Its earliest earthquake of M4.5+, and its earliest event of
any kind, is the M4.9 of 1568-01-01 near Moodus, Connecticut (`ushis15680101000000000`); the window opens at
1500-01-01, the century before it, and every run checks that ComCat lists no earthquake before 1500 (below). The
histogram of every country starts in 1500; a country's history starts at its first non-zero year, which is how the app
reads its span. ComCat holds 321 such earthquakes before 1900 (in 11 countries, none in open ocean), 5,057 in 1900–1935
(296 of them in open ocean) and 306,770 since 1936 (2026-10-17). The 255 countries and territories by the year of their
first event:

| First event | Span to 2026 | Countries |
|---|---:|---:|
| before 1700: United States 1568, Dominican Republic 1615, Canada 1661, Saint Kitts and Nevis 1690, Jamaica 1692, Italy 1693 | 333–458 years | 6 |
| 1700–1799: Puerto Rico 1787 | 239 years | 1 |
| 1800–1899: France 1843, Mexico 1852, US Virgin Islands 1867, Cuba 1880 | 146–183 years | 4 |
| 1900–1935 | 91–126 years | 126 |
| 1936–1959 | 67–90 years | 19 |
| 1960–1999 | 27–66 years | 44 |
| 2000 on | up to 26 years | 11 |
| none | — | 44 |

The United States holds 290 of the 321 (mostly from the US and California historical catalogues, ComCat networks `ushis`
and `cdmg`), 1,003 before 1936 in all; the 1700 Cascadia M9 is now its second strongest. App builds that read the span
from `since` (560–600) show the window's ("526-year area history", "M4.5+ since 1500"), true of the window but not of
each country.

**Country assignment** — the same rule as the app's region lookup (iOS `RegionTilesDatabase.resolve`), so the card
counts what the app itself places in the country: the level by magnitude (ADM1 below M6, ADM0 from M6) walking up to
ADM0, the first region whose box and polygon (`geo/`, the geometry of `regions.sqlite`) contain the epicentre; else,
offshore, the nearest of the 10 countries nearest by box, measured to the nearest vertex of its outline in
equirectangular degrees (longitude scaled by cos latitude), when within 4.5° (about 500 km: subduction trenches
100–300 km out count for their coast); else the event is in open ocean and counts for no country (`unassigned` in
`index.json`). Most M4.5+ earthquakes are at sea: 69.4 % count offshore for a country, 7.4 % are in open ocean.

**Building** (Node ≥ 20, no dependencies):

```bash
npm run stats                 # incremental: from 1 January of the year of (last cutoff − 365 days) to today 00:00 UTC
npm run stats -- --full       # everything since 1500 (cached pages before the revision window are reused)
npm run stats -- --until=2026-10-06   # a fixed cutoff: the same cutoff gives the same files
npm run stats -- --accept-drop        # publish although the plausibility checks fail (below; review the log first)
# every `npm run stats` also writes the area tiles, stats/tiles5/ (below, "Area tiles")
npm run stats -- --files-only         # no download: only the sha256 and size entries of both indexes, from the files
npm run test:stats            # unit tests, the real-polygon assignments, the published files' schema, totals and hashes
npm run stats:verify          # compare with ComCat /count (below)
npm run stats:verify -- --window   # the same, bounded to the last build's window and 3 countries (the workflow's check)
```

ComCat is read in pages by era (`PAGE_ERAS` in `pipeline/stats/config.mjs`): one page before 1900 (321 rows), a year a
page for 1900–1935 (14 to 312 rows), half-years since 1936 (the largest, the first half of 2011, 5,828 rows);
`orderby=time-asc`, `limit=20000` (a page at the cap is split in two), at most one request per 1.1 s, cached as CSV
under `.cache/comcat/` (never committed; `COMCAT_CACHE_DIR` moves it). A full read is 219 page requests and 4 `/count`s
(4½ minutes on 2026-10-17, 51 MB), an incremental one 3 or 4 pages and 2 `/count`s. An incremental run replaces whole
years from its window start: the old files keep the earlier years' bins and events, the window's events (new ones and
ComCat's revisions and deletions) are read again, so running it twice gives the same files. It falls back to a full run
by itself when there is no previous `index.json` or it was built with another schema, window start, filter, list size,
assignment rule or region set, and when a country's strongest or latest list cannot be proven equal to a full run's
(listed events of the window were deleted or revised away, so an older event the old file did not list may belong in it;
checked before any file is written). Checked on real data: a full run to 2026-09-01 followed by an incremental run to
2026-10-06 gives the same files as a full run to 2026-10-06; on 2026-10-17 an incremental run over the full run from
1500 (same cutoff) gave the same files but for one event ComCat revised between the two runs.

**Plausibility** (round 16) — a wrong ComCat answer fails the build (exit 1) before any file is written, so the
workflow pushes nothing and the app keeps the last good files (a device keeps a fetched file up to jsDelivr's 7-day
max-age, so a bad publish could not be taken back in time):

- a page with no events (a 204, an empty body, a header-only CSV) fails when it is at least as long as its era is never
  empty: 100 years before 1900 (every century from 1500 on holds M4.5+ earthquakes, the 1500s the 1568 one), a year in
  1900–1935 (at least 14, in 1900), 7 days since 1936 (at least 127 a year, in 1945). A page is a whole page of its era
  except the run's last one. No empty page is ever cached, and an empty page an older run cached is downloaded again;
- the run's window must hold events, and its download may fall short of ComCat's `/count` of the same window by at most
  max(10, 0.5 %), era by era (one extra request for an incremental run, three for a full one: the whole catalogue's
  0.5 %, about 1,560, would hide the loss of every earthquake before 1936): more is a truncated page;
- ComCat must list no earthquake before 1500 (one `/count` from year 1): one it adds later fails the run, which says to
  move `SINCE` back (the next run is then a full one by itself);
- against the published files (same filter, a cutoff no earlier, a start no later): the global total may drop by at
  most 1 %, a year's global count by at most max(10, 5 %), and, with the same assignment rule and regions, a country's
  total by at most max(10, 3 %); the area tiles have checks of their own ("Area tiles"). A window opened earlier is compared over the published window's years, so moving the
  start keeps every drop check (the move from 1936 to 1500 was compared over 1936–2026). ComCat's revisions delete
  duplicates and move a few events across M4.5; the catalogue grows.

The thresholds live in `pipeline/stats/config.mjs`. `--accept-drop` (the workflow's `accept_drop`) turns the window
count and the comparison into warnings, for a genuine large revision someone has reviewed; an empty page always fails.
A dry run of the checks on real data (2026-10-06, a copy of the files): the window count matched (306,469 of 306,469)
and the total moved 306,470 → 306,469 (a Dominican Republic event deleted or revised below M4.5 since the morning's build).
The move to 1500 (2026-10-17, a full run): every era's download equalled its `/count` (321, 5,057 and 306,770), ComCat
listed nothing before 1500, and against the published files over 1936–2026 the total moved 306,470 → 306,770 with no
year or country dropping.

**Refresh** — `.github/workflows/stats-refresh.yml`: on the 2nd of every month (04:17 UTC) incremental, every January
(and on a manual run with `full`) the whole catalogue again, so revisions of older events reach the files once a year.
A run that fails the plausibility checks pushes nothing (run it again later, or with `accept_drop` after a review); a
manual run with `dry_run` builds, tests and verifies without committing or pushing. Before the push the workflow runs
`verify-stats.mjs --window` (R16-FOLLOWUPS (4)): for Japan, Chile and Afghanistan, ComCat's `/count` inside the box over
the run's window against the download (short by more than the window tolerance fails), and the published bins of the
window's years against a recount of its events, and checks the area tiles. It reads the pages the build cached and asks ComCat 3 `/count`s; the
full verification below would read the whole catalogue again (219 page requests on a fresh runner). Checked
2026-10-14 on a copy of the files: a full and then an incremental build to 2026-10-14, each verified with 3 requests,
every box and every window bin equal. When `main` moved during the run, the workflow rebases its commit and runs the
tests again before it pushes. The runner image is pinned (`ubuntu-24.04`, HYG-5).
Other changes reach `main` through a pull request; this workflow pushes `stats/` to `main` itself with the default
`GITHUB_TOKEN` (`contents: write`): `main`'s ruleset forbids only deletion and non-fast-forward updates, and the
repository does not let Actions open pull requests. No other secret. GitHub pauses scheduled workflows of a public
repository after 60 days without activity; the monthly commit is that activity. `.github/workflows/stats-ci.yml` runs
`npm run test:stats` on every change to the pipeline or the files, and `.github/workflows/ci.yml` runs those tests and
`npm run test:pipeline` on every pull request. Every action in the workflows is pinned by commit;
`.github/dependabot.yml` proposes updates weekly. It does not propose better-sqlite3: a newer one
can bring another SQLite, which writes the place names pack with other bytes, so it is updated together with a new places
release.

**Verification** (2026-10-17, cutoff 2026-10-17 00:00 UTC, `npm run stats:verify`): the whole download equals ComCat's
own count (312,148 events since 1500), and inside each sample country's box the download equals ComCat's `/count`
(Indonesia one fewer, on 2026-10-06 as well: ComCat's pages hold one event fewer than its box count). The published
total is the events inside the outline plus the offshore events within 4.5°; the last column shows what a tighter 1.8°
(about 200 km) cap would keep offshore.

| Country | ComCat /count in its box | Downloaded in the box | Published total | inside the outline | offshore ≤ 4.5° | of the total, in the box | offshore ≤ 1.8° (comparison) |
|---|---:|---:|---:|---:|---:|---:|---:|
| Japan (JPN) | 29731 | 29731 | 26300 | 2693 | 23607 | 24789 | 21457 |
| Indonesia (IDN) | 41438 | 41437 | 42015 | 7299 | 34716 | 39898 | 33301 |
| Chile (CHL) | 15133 | 15133 | 10504 | 4922 | 5582 | 9962 | 5035 |
| Turkey (TUR) | 2201 | 2201 | 1792 | 1517 | 275 | 1759 | 275 |
| Italy (ITA) | 935 | 935 | 697 | 460 | 237 | 687 | 236 |
| Iceland (ISL) | 592 | 592 | 812 | 492 | 320 | 592 | 197 |
| Afghanistan (AFG), landlocked | 4421 | 4421 | 2533 | 2533 | 0 | 2533 | 0 |
| Vanuatu (VUT), island state | 7206 | 7206 | 9259 | 407 | 8852 | 7118 | 8716 |

The countries whose history starts before 1900, by the same check (`npm run stats:verify -- CAN DOM MEX JAM CUB FRA
PRI KNA`; the United States' box crosses the antimeridian): every box equal but Mexico's, one fewer (an epicentre at
14.5463° N, inside the box's southern edge at 14.54628°, published rounded to 14.546).

A box is a rectangle: Japan's takes in the Kurils (4,810 events assigned to Russia) and a few of Korea's and China's,
Chile's the Argentine and Bolivian Andes and open ocean, Afghanistan's the Hindu Kush of Pakistan and Tajikistan, so
the published total is lower; Iceland's and Vanuatu's totals are higher because the ridge and trench events beyond
their boxes count for them offshore. Earthquakes before the 1960s are the
large ones only (ComCat's early years come from the ISC-GEM catalogue), so the histogram's first decades are sparse;
before 1900 ComCat holds the historical catalogues' earthquakes only, nearly all of them in North America and the
Caribbean.

## Area tiles

Every ComCat earthquake of magnitude 4.5 or more since 1936, by 5-degree square: what TheShelter reads to count and
list all the earthquakes within 300 km of a place over 90 years (SHLTR-189). A country file cannot answer that, as it
holds a country's totals and only its strongest and latest events. The app shows the counts with the line

> M 4.5 and stronger. Older years are less complete.

because that is what the catalogue is: the growth from 1936 to the 1970s is mostly more seismic stations, not more
earthquakes. A place whose first event is later than 1936 is titled with its real span. The tiles start in 1936, not in
1500 like the country statistics: before that the catalogue is far too sparse for a count around a point.

```
stats/tiles5/
  index.json                  # cut-off, first year, filter, and every non-empty square with its count, size and sha256
  <latIndex>_<lonIndex>.json  # one square; a square without events has no file
```

Served from the same mirrors as the statistics, static files only, and read at a commit:

```
https://cdn.jsdelivr.net/gh/TheShelterApp/region-tiles@<commit>/stats/tiles5/index.json
https://raw.githubusercontent.com/TheShelterApp/region-tiles/<commit>/stats/tiles5/7_28.json
```

`index.json` (`schemaVersion` 1):

```json
{
  "schemaVersion": 1,
  "since": "1936-01-01T00:00:00Z", "until": "2027-01-01T00:00:00Z", "firstYear": 1936,
  "minMagnitude": 4.5, "eventType": "earthquake", "tileDegrees": 5,
  "columns": ["timeMs", "lat", "lon", "mag", "id", "place"],
  "source": "USGS ANSS Comprehensive Earthquake Catalog (ComCat)", "attribution": "…",
  "files": "{latIndex}_{lonIndex}.json",
  "total": 308457,
  "tiles": [ {"id":"-17_-9","count":1,"bytes":106,"sha256":"<64 hex digits>"}, …,
             {"id":"0_25","count":8381,"bytes":693627,"sha256":"<64 hex digits>"}, … ]
}
```

A square holds packed rows, sorted by time (equal times by id):

```json
{"schemaVersion":1,"id":"7_28","rows":[
[1299822384120,38.297,142.373,9.1,"official20110311054624120_30","2011 Great Tohoku Earthquake, Japan"],
…
]}
```

| Column | Meaning |
|---|---|
| `timeMs` | origin time, milliseconds since 1970 UTC (negative before 1970) |
| `lat`, `lon` | epicentre, degrees, 3 decimals |
| `mag` | preferred magnitude, 1 decimal, so the ranges "7 and up", "5 to 6.9" and "4.5 to 4.9" leave no gap |
| `id` | ComCat event id (its page is `https://earthquake.usgs.gov/earthquakes/eventpage/<id>`) |
| `place` | ComCat's place text as published (English) |

An event ComCat answers with although its preferred magnitude is under 4.5 (one so far, an M3.4 of 2004) has no row.

**Squares.** `latIndex = floor(lat / 5)` (-18 to 17; 90° N counts into 17) and `lonIndex = floor(lon / 5)` wrapped into
-36 to 35 (180° is -180°), from the row's published coordinates: a point on a border belongs to the square north or
east of it. **To read a circle**, fetch the listed squares it touches (across the antimeridian; all longitudes when it
reaches a pole), then keep the rows within the radius by great-circle distance (Earth radius 6,371 km).
[`pipeline/stats/tiles5.mjs`](pipeline/stats/tiles5.mjs) (`tilesForCircle`, `rowsWithin`) is the reference.

A square carries no cut-off date, so one without new events keeps its bytes from month to month.

**Hashes.** `stats/index.json` names the sha256 and the size of `tiles5/index.json` (its key `tiles5`), and
`tiles5/index.json` those of every square. Read all three at one commit, and take a file only with the size and the
sha256 its parent names: whoever trusts `stats/index.json` can then take the squares from any mirror. A square the index
does not list holds no earthquakes. The app refuses a `tiles5/index.json` over 512 KB and a square over 2 MB, and so do
the tests.

**Size** (2027-01-02 cut-off): 1,395 squares with 308,470 events, 25 MB in all (6.7 MB gzipped file by file); the
largest square holds 8,381 events in 694 KB (174 KB gzipped); the index is 167 KB (68 KB gzipped: hashes do not
compress).

**Building and checks.** `npm run stats` writes the tiles from the download it already makes; the monthly workflow
needs no change. An increment replaces the rows of its window and takes the older rows from the published tiles, which
gives a full run's files (apart from ComCat's revisions of older events, which arrive each January). A run with no
tiles yet, with tiles of another cut-off or format, or with a square that is not the one the index names is a full one
by itself. Before anything is written: every row passes the row check (time in [1936, cut-off), coordinates in range,
magnitude 4.5 to 10 with one decimal, an id, the right square, time order); the tiles' total is within 10 events of what the country and
open-ocean histograms count since 1936 and has not dropped by more than 1 % against the published tiles
(`--accept-drop` turns these into warnings too). Then the files are written in this order: the country files, the
squares, `tiles5/index.json`, `stats/index.json`; each index takes the sizes and hashes from the files on the disk, so
none of them names bytes that were not written. After a change to a square by hand, `npm run stats -- --files-only`
writes both indexes again. `npm run stats:verify` checks that the sum of the tile counts equals
the number of events read, that every row passes and that every file matches its index entry; with `--window` (the
workflow) it compares the window's rows with the window's events. Both modes, and `npm run test:stats`, fail when a hash
or a size does not hold on the way from `stats/index.json` to a square, `--accept-drop` or not. The refresh commits the
squares that changed, so the repository's history grows by them every month. What the CDN allows is under "Size of the repository" above.
