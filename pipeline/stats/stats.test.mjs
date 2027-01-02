// node --test pipeline/stats/stats.test.mjs — the CSV reader, the paging, the country assignment, the incremental merge,
// the area tiles and the checks that keep a wrong ComCat answer from being published.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseCSV, eventsFromCSV, pagesFor, eraSegments, fetchPage, comcatCount, baseParams, pageMustHaveRows, setRequestIntervalForTests,
  cachedEvents,
} from './comcat.mjs';
import { makeAssigner, polygonsOf, loadRegions, levelForMagnitude } from './assign.mjs';
import { aggregate, histogramYears, formatJSON, yearStart } from './aggregate.mjs';
import {
  comparison, countsFrom, earlierEventsProblem, plausibilityProblems, readPublished, windowCountProblem,
} from './plausibility.mjs';
import { judge, withFileEntries, withTilesPointer } from './build-stats.mjs';
import {
  VERIFY_OUTCOME, checkChain, repositoryBytes, repositorySizeProblem, tilesCheck, windowCheck, WINDOW_SAMPLE,
} from './verify-stats.mjs';
import {
  buildTiles, chainProblems, distanceKm, readTiles, readTilesIndex, rewriteTileEntries, rowCount, rowProblem,
  rowProblems, rowsWithin, tileCountProblems, tileFileEntry, tileName, tilesForCircle, tilesPointer, withTileEntries,
  writeTiles,
} from './tiles5.mjs';
import {
  SINCE, STATS_DIR, STATS_INDEX, SCHEMA_VERSION, TOP_LARGEST, TOP_RECENT, MIN_MAGNITUDE, EVENT_TYPE, TILE_DEGREES,
  TILES_SCHEMA_VERSION, TILES_SINCE, TILES_INDEX_MAX_BYTES, TILE_MAX_BYTES, REPOSITORY_MAX_BYTES,
} from './config.mjs';
import { INDEX_DIR } from '../../config.mjs';

test('CSV: quoted commas, doubled quotes, CRLF', () => {
  const rows = parseCSV('a,"b, c","d ""q"""\r\n1,,3\r\n');
  assert.deepEqual(rows, [['a', 'b, c', 'd "q"'], ['1', '', '3']]);
});

test('ComCat CSV rows become events; incomplete and non-earthquake rows are dropped', () => {
  const csv = [
    'time,latitude,longitude,depth,mag,magType,nst,gap,dmin,rms,net,id,updated,place,type',
    '2011-03-11T05:46:24.120Z,38.297,142.373,29,9.1,mww,541,9.5,,1.16,official,official20110311054624120_30,2022-01-01T00:00:00.000Z,"2011 Great Tohoku Earthquake, Japan",earthquake',
    '2011-03-11T06:00:00.000Z,,142.0,10,5.0,mb,,,,,us,usnoposition,2022-01-01T00:00:00.000Z,"nowhere",earthquake',
    '2011-03-12T00:00:00.000Z,10,10,0,4.6,mb,,,,,us,usblast,2022-01-01T00:00:00.000Z,"a blast",explosion',
  ].join('\n');
  const events = eventsFromCSV(csv);
  assert.equal(events.length, 1);
  assert.deepEqual(
    { ...events[0], t: undefined },
    {
      id: 'official20110311054624120_30', time: '2011-03-11T05:46:24Z', t: undefined, mag: 9.1,
      place: '2011 Great Tohoku Earthquake, Japan', lat: 38.297, lon: 142.373, depth: 29,
      timeMs: Date.parse('2011-03-11T05:46:24.120Z'), mag1: 9.1,
    },
  );
});

test('pages since 1936 are half-years, contiguous and cut at 1 January / 1 July', () => {
  const pages = pagesFor('1936-01-01T00:00:00.000Z', '2026-10-06T00:00:00.000Z');
  assert.equal(pages.length, 182);
  assert.equal(pages[0].start, '1936-01-01T00:00:00.000Z');
  assert.equal(pages[0].end, '1936-07-01T00:00:00.000Z');
  assert.equal(pages.at(-1).end, '2026-10-06T00:00:00.000Z');
  for (let i = 1; i < pages.length; i++) assert.equal(pages[i].start, pages[i - 1].end);
});

test('pages by era: one page before 1900, a year a page to 1935, half-years since; none spans two eras', () => {
  const pages = pagesFor('1500-01-01T00:00:00.000Z', '2026-10-17T00:00:00.000Z');
  assert.equal(pages.length, 1 + 36 + 182);
  assert.deepEqual(pages[0], { start: '1500-01-01T00:00:00.000Z', end: '1900-01-01T00:00:00.000Z' });
  assert.deepEqual(pages[1], { start: '1900-01-01T00:00:00.000Z', end: '1901-01-01T00:00:00.000Z' });
  assert.deepEqual(pages[36], { start: '1935-01-01T00:00:00.000Z', end: '1936-01-01T00:00:00.000Z' });
  assert.deepEqual(pages[37], { start: '1936-01-01T00:00:00.000Z', end: '1936-07-01T00:00:00.000Z' });
  assert.equal(pages.at(-1).end, '2026-10-17T00:00:00.000Z');
  for (let i = 1; i < pages.length; i++) assert.equal(pages[i].start, pages[i - 1].end);
  // A window that starts or ends inside an era's page is cut there, and at the era starts.
  assert.deepEqual(pagesFor('1568-03-05T00:00:00.000Z', '1902-03-01T00:00:00.000Z').map((p) => [p.start.slice(0, 10), p.end.slice(0, 10)]), [
    ['1568-03-05', '1900-01-01'], ['1900-01-01', '1901-01-01'], ['1901-01-01', '1902-01-01'], ['1902-01-01', '1902-03-01'],
  ]);
  assert.deepEqual(pagesFor('2026-03-01T00:00:00.000Z', '2026-10-17T00:00:00.000Z').map((p) => p.start.slice(0, 10)), ['2026-03-01', '2026-07-01']);
});

test('the empty-page rule follows the era: 100 years before 1900, a year to 1935, 7 days since', () => {
  const must = (a, b) => pageMustHaveRows(`${a}T00:00:00.000Z`, `${b}T00:00:00.000Z`);
  assert.equal(must('1500-01-01', '1900-01-01'), true);
  assert.equal(must('1800-01-01', '1899-01-01'), false, 'under 100 years before 1900 may be empty');
  assert.equal(must('1900-01-01', '1901-01-01'), true);
  assert.equal(must('1935-07-01', '1936-01-01'), false, 'half a year of 1900-1935 may be empty');
  assert.equal(must('1936-01-01', '1936-01-08'), true);
  assert.equal(must('2026-07-01', '2026-07-03'), false);
});

test('the window count runs per era: a full window in three, an incremental one in one', () => {
  assert.deepEqual(eraSegments('1500-01-01T00:00:00.000Z', '2026-10-17T00:00:00.000Z'), [
    { start: '1500-01-01T00:00:00.000Z', end: '1900-01-01T00:00:00.000Z' },
    { start: '1900-01-01T00:00:00.000Z', end: '1936-01-01T00:00:00.000Z' },
    { start: '1936-01-01T00:00:00.000Z', end: '2026-10-17T00:00:00.000Z' },
  ]);
  assert.deepEqual(eraSegments('2025-01-01T00:00:00.000Z', '2026-10-17T00:00:00.000Z'), [
    { start: '2025-01-01T00:00:00.000Z', end: '2026-10-17T00:00:00.000Z' },
  ]);
});

// Two square "countries" 2 degrees wide, one with a "province", on the equator.
const square = (x0, y0, x1, y1) => ({ type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] });
const fixture = () => makeAssigner({
  adm0: [
    { id: 'AAA', name: 'A-land', bbox: [0, 0, 2, 2], polygons: polygonsOf(square(0, 0, 2, 2)) },
    { id: 'BBB', name: 'B-land', bbox: [10, 0, 12, 2], polygons: polygonsOf(square(10, 0, 12, 2)) },
  ],
  adm1: [
    // A province of B that pokes out of B's outline (the bundle's ADM1 and ADM0 come from different sources).
    { id: 'BBB.1', name: 'B-province', bbox: [9.5, 0, 11, 2], polygons: polygonsOf(square(9.5, 0, 11, 2)) },
  ],
});

test('assignment: inside an outline, by province below M6, offshore within 4.5 degrees, else open ocean', () => {
  const { assign } = fixture();
  assert.deepEqual(assign(1, 1, 7.0), { iso3: 'AAA', name: 'A-land', offshore: false });
  // M5 resolves at the province level first, like the app: the province's country wins outside B's outline.
  assert.deepEqual(assign(1, 9.7, 5.0), { iso3: 'BBB', name: 'B-land', offshore: false });
  // M6 resolves at the country level: no outline holds the point, the nearest country is B (0.5 deg away).
  assert.deepEqual(assign(1, 9.7, 6.0), { iso3: 'BBB', name: 'B-land', offshore: true });
  // 3 degrees east of A: offshore A.
  assert.deepEqual(assign(1, 5, 5.0), { iso3: 'AAA', name: 'A-land', offshore: true });
  // 6 degrees from A's nearest vertex and from B's: open ocean.
  assert.equal(assign(-5, 6, 5.0), null);
  assert.equal(levelForMagnitude(4.5), 1);
  assert.equal(levelForMagnitude(6), 0);
});

// A deterministic pseudo-random catalogue.
function catalogue(n, seed = 7) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const since = Date.UTC(1936, 0, 1);
  const until = Date.UTC(2026, 9, 6);
  return Array.from({ length: n }, (_, i) => {
    const t = since + Math.floor(rnd() * (until - since));
    return {
      id: `ev${i}`, t, time: new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
      mag: Math.round((4.5 + rnd() * 4) * 10) / 10, place: `place ${i}`, lat: 0, lon: 0, depth: 10,
    };
  });
}

test('an incremental run over a full run of the older cutoff equals a full run', () => {
  const sinceMs = Date.UTC(1936, 0, 1);
  const all = catalogue(3000);
  const oldCutoff = Date.UTC(2025, 6, 15);
  const newCutoff = Date.UTC(2026, 9, 6);
  const oldEvents = all.filter((e) => e.t < oldCutoff);
  const full = aggregate({ events: all.filter((e) => e.t < newCutoff), windowStartMs: sinceMs, sinceMs, untilMs: newCutoff });
  const previous = aggregate({ events: oldEvents, windowStartMs: sinceMs, sinceMs, untilMs: oldCutoff });
  const windowStartMs = yearStart(2024);
  const incremental = aggregate({
    events: all.filter((e) => e.t >= windowStartMs && e.t < newCutoff),
    previous, windowStartMs, sinceMs, untilMs: newCutoff,
  });
  assert.deepEqual(incremental, full);
  // Running the same increment again changes nothing (idempotent).
  const again = aggregate({
    events: all.filter((e) => e.t >= windowStartMs && e.t < newCutoff),
    previous: incremental, windowStartMs, sinceMs, untilMs: newCutoff,
  });
  assert.deepEqual(again, full);
  assert.equal(full.total, all.length);
  assert.equal(full.largest.length, TOP_LARGEST);
  assert.equal(full.recent.length, TOP_RECENT);
});

test('a revised or deleted event inside the window replaces the old one', () => {
  const sinceMs = Date.UTC(1936, 0, 1);
  const untilMs = Date.UTC(2026, 0, 1);
  const e = { id: 'x', t: Date.UTC(2025, 5, 1), time: '2025-06-01T00:00:00Z', mag: 7.0, place: 'p', lat: 0, lon: 0, depth: 10 };
  const previous = aggregate({ events: [e], windowStartMs: sinceMs, sinceMs, untilMs });
  const revised = aggregate({ events: [{ ...e, mag: 6.8 }], previous, windowStartMs: yearStart(2025), sinceMs, untilMs });
  assert.equal(revised.total, 1);
  assert.equal(revised.largest[0].mag, 6.8);
  const deleted = aggregate({ events: [], previous, windowStartMs: yearStart(2025), sinceMs, untilMs });
  assert.equal(deleted.total, 0);
  assert.deepEqual(deleted.largest, []);
});

// The previous run listed events of the window that ComCat then deleted: older events the previous lists did not keep
// belong in the full run's lists, which the increment cannot know. It says so (`exact: false`), and the build runs in
// full instead.
test('an increment whose lists lost listed window events is flagged inexact', () => {
  const sinceMs = Date.UTC(1936, 0, 1);
  const oldCutoff = Date.UTC(2025, 9, 6);
  const newCutoff = Date.UTC(2026, 9, 6);
  const windowStartMs = yearStart(2024);
  const ev = (id, y, mag) => {
    const t = Date.UTC(y, 5, 1);
    return { id, t, time: new Date(t).toISOString().replace('.000Z', 'Z'), mag, place: id, lat: 0, lon: 0, depth: 10 };
  };
  // 25 older events (M5.0..M6.2) and 5 strong window events (M8) that make the previous strongest list.
  const older = Array.from({ length: 25 }, (_, i) => ev(`old${i}`, 1990 + i, 5 + i * 0.05));
  const strongWindow = Array.from({ length: 5 }, (_, i) => ev(`win${i}`, 2025, 8));
  const previous = aggregate({ events: [...older, ...strongWindow], windowStartMs: sinceMs, sinceMs, untilMs: oldCutoff });
  // ComCat deleted the five window events.
  const incremental = aggregate({ events: [], previous, windowStartMs, sinceMs, untilMs: newCutoff });
  const full = aggregate({ events: older, windowStartMs: sinceMs, sinceMs, untilMs: newCutoff });
  assert.equal(incremental.exact, false);
  assert.notDeepEqual(incremental.largest, full.largest, 'the merged list misses older events');
  assert.equal(full.exact, true);
});

// Random catalogues with random deletions and revisions inside the window: whenever the increment says it is exact it
// equals the full run, and the check is not vacuous (some increments are inexact, and some of those differ).
test('an increment that says it is exact equals the full run (randomized)', () => {
  const sinceMs = Date.UTC(1936, 0, 1);
  const oldCutoff = Date.UTC(2025, 6, 15);
  const newCutoff = Date.UTC(2026, 9, 6);
  const windowStartMs = yearStart(2024);
  let s = 11;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  let exactRuns = 0, inexactRuns = 0, inexactDiffering = 0;
  for (let run = 0; run < 400; run++) {
    const n = 5 + Math.floor(rnd() * 60);
    const all = catalogue(n, 1 + run);
    for (const e of all) if (rnd() < 0.4) { e.t = windowStartMs + Math.floor(rnd() * (oldCutoff - windowStartMs)); e.time = new Date(e.t).toISOString().replace('.000Z', 'Z'); }
    const before = all.filter((e) => e.t < oldCutoff);
    const previous = aggregate({ events: before, windowStartMs: sinceMs, sinceMs, untilMs: oldCutoff });
    // Now: window events deleted or revised (magnitude), new ones after the old cutoff.
    const now = [];
    for (const e of all) {
      if (e.t >= windowStartMs && rnd() < 0.3) continue;
      now.push(e.t >= windowStartMs && rnd() < 0.3 ? { ...e, mag: Math.round((e.mag - 0.4) * 10) / 10 } : e);
    }
    const full = aggregate({ events: now.filter((e) => e.t < newCutoff), windowStartMs: sinceMs, sinceMs, untilMs: newCutoff });
    const incremental = aggregate({
      events: now.filter((e) => e.t >= windowStartMs && e.t < newCutoff), previous, windowStartMs, sinceMs, untilMs: newCutoff,
    });
    if (incremental.exact) {
      exactRuns++;
      assert.deepEqual(incremental, full, `run ${run}`);
    } else {
      inexactRuns++;
      if (JSON.stringify(incremental.largest) !== JSON.stringify(full.largest)
        || JSON.stringify(incremental.recent) !== JSON.stringify(full.recent)) inexactDiffering++;
      assert.equal(incremental.total, full.total, 'the counts are exact either way');
    }
  }
  assert.ok(exactRuns > 100, `exact ${exactRuns}`);
  assert.ok(inexactRuns > 0 && inexactDiffering > 0, `inexact ${inexactRuns}, differing ${inexactDiffering}`);
});

test('histogram years run from the since year to the last full instant', () => {
  assert.deepEqual(histogramYears(Date.UTC(1936, 0, 1), Date.UTC(2026, 9, 6)), { first: 1936, length: 91 });
  assert.deepEqual(histogramYears(Date.UTC(1936, 0, 1), Date.UTC(2027, 0, 1)), { first: 1936, length: 91 });
});

test('formatting is stable and parses back', () => {
  const doc = { a: 1, histogram: { startYear: 1936, counts: [1, 2] }, list: [{ id: 'x', mag: 5 }] };
  assert.deepEqual(JSON.parse(formatJSON(doc)), doc);
  assert.equal(formatJSON(doc), formatJSON(JSON.parse(formatJSON(doc))));
});

// Against the repo's own polygons (skipped in a checkout without geo/).
test('real polygons: well-known epicentres', { skip: !existsSync(join(INDEX_DIR, 'adm0.json')) }, () => {
  const { assign } = loadRegions();
  // Tohoku 2011 (offshore, ~70 km from the coast), Kahramanmaras 2023, Amatrice 2016, Hindu Kush, Port Vila.
  assert.deepEqual(assign(38.297, 142.373, 9.1), { iso3: 'JPN', name: 'Japan', offshore: true });
  assert.equal(assign(37.226, 37.014, 7.8)?.iso3, 'TUR');
  assert.equal(assign(42.723, 13.188, 6.2)?.iso3, 'ITA');
  assert.equal(assign(36.5, 70.9, 5.0)?.iso3, 'AFG');
  assert.equal(assign(-17.74, 168.31, 5.5)?.iso3, 'VUT');
  // The Southwest Indian Ridge, 8 degrees from the nearest islands: open ocean. Near St Peter and St Paul Rocks the
  // Mid-Atlantic Ridge is offshore Brazil.
  assert.equal(assign(-40, 45, 5.0), null);
  assert.equal(assign(0.9, -29.5, 5.0)?.iso3, 'BRA');
});

// The published files (skipped until a build has run).
test('published files: schema, totals and ordering', { skip: !existsSync(STATS_INDEX) }, () => {
  const index = JSON.parse(readFileSync(STATS_INDEX, 'utf8'));
  assert.equal(index.schemaVersion, SCHEMA_VERSION);
  const files = readdirSync(join(STATS_DIR, 'adm0')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, Object.keys(index.countries).length);
  let sum = 0;
  for (const f of files) {
    const doc = JSON.parse(readFileSync(join(STATS_DIR, 'adm0', f), 'utf8'));
    assert.equal(doc.schemaVersion, SCHEMA_VERSION);
    assert.equal(`${doc.id}.json`, f);
    assert.equal(doc.total, doc.histogram.counts.reduce((a, b) => a + b, 0), f);
    assert.equal(doc.total, index.countries[doc.id], f);
    assert.equal(doc.until, index.until);
    // The histogram starts at the window's year (1500), whatever the country's first event (SHLTR-120).
    assert.equal(doc.since, index.since);
    assert.equal(doc.histogram.startYear, new Date(index.since).getUTCFullYear(), f);
    for (let i = 1; i < doc.largest.length; i++) assert.ok(doc.largest[i - 1].mag >= doc.largest[i].mag, f);
    for (let i = 1; i < doc.recent.length; i++) assert.ok(doc.recent[i - 1].time >= doc.recent[i].time, f);
    assert.ok(Buffer.byteLength(JSON.stringify(doc)) < 16 * 1024, `${f} is small`);
    sum += doc.total;
  }
  assert.equal(sum, index.assigned);
  assert.equal(index.total, index.assigned + index.unassigned.total);
});

// ---- index.json `files`: the sha256 and size of every country file ---------------------------------------------------

/** What is wrong with the `files` of a statistics directory's index (strings), by the bytes on the disk. */
function fileEntryProblems(dir) {
  const { files } = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  if (!files || typeof files !== 'object') return ['index.json has no file entries'];
  const problems = [];
  const names = readdirSync(join(dir, 'adm0'));
  for (const name of names) {
    const bytes = readFileSync(join(dir, 'adm0', name));
    const entry = files[name.replace(/\.json$/, '')];
    if (!entry) problems.push(`${name}: no entry`);
    else if (entry.bytes !== bytes.length) problems.push(`${name}: another size`);
    else if (entry.sha256 !== createHash('sha256').update(bytes).digest('hex')) problems.push(`${name}: another sha256`);
  }
  for (const id of Object.keys(files)) if (!names.includes(`${id}.json`)) problems.push(`${id}: an entry without a file`);
  return problems;
}

test('published files: index.json names the sha256 and size of every country file, and nothing else', { skip: !existsSync(STATS_INDEX) }, () => {
  assert.deepEqual(fileEntryProblems(STATS_DIR), []);
  const index = JSON.parse(readFileSync(STATS_INDEX, 'utf8'));
  assert.deepEqual(Object.keys(index.files), Object.keys(index.countries));
  for (const [id, entry] of Object.entries(index.files)) {
    assert.match(id, /^[A-Z]{3}$/, 'country codes only: the feed refuses an index with another key');
    assert.deepEqual(Object.keys(entry), ['sha256', 'bytes'], id);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, id);
  }
  // The readers cap a statistics file at 256 KB; the index stays far below it.
  assert.ok(statSync(STATS_INDEX).size < 64 * 1024, 'index.json is small');
});

test('file entries: the exact bytes, one entry per country; a changed, missing or extra file is seen', () => {
  const dir = tempDir('stats');
  mkdirSync(join(dir, 'adm0'));
  writeFileSync(join(dir, 'adm0', 'AAA.json'), 'abc');
  writeFileSync(join(dir, 'adm0', 'BBB.json'), 'é\n'); // bytes, not characters
  const before = { total: 3, files: 'an older index', countries: { AAA: 1, BBB: 2 } };
  const index = withFileEntries(before, join(dir, 'adm0'));
  assert.deepEqual(index.files.AAA, { sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', bytes: 3 });
  assert.equal(index.files.BBB.bytes, 3);
  assert.deepEqual({ total: index.total, countries: index.countries }, { total: 3, countries: before.countries });
  writeFileSync(join(dir, 'index.json'), formatJSON(index));
  assert.deepEqual(fileEntryProblems(dir), []);

  writeFileSync(join(dir, 'adm0', 'AAA.json'), 'abd');
  writeFileSync(join(dir, 'adm0', 'BBB.json'), 'longer');
  writeFileSync(join(dir, 'adm0', 'CCC.json'), '{}');
  assert.deepEqual(fileEntryProblems(dir), ['AAA.json: another sha256', 'BBB.json: another size', 'CCC.json: no entry']);
  assert.throws(() => withFileEntries({ countries: { DDD: 0 } }, join(dir, 'adm0')), /ENOENT/);
});

test('--files-only: writes the entries again from the files, without a request, and changes nothing else', { skip: !existsSync(STATS_INDEX) }, () => {
  const out = tempDir('stats-copy');
  cpSync(STATS_DIR, out, { recursive: true });
  const published = readFileSync(join(out, 'index.json'), 'utf8');
  // An index from before the entries: the same content with `files` as a text.
  const { filePath, files, ...rest } = JSON.parse(published);
  writeFileSync(join(out, 'index.json'), `${formatJSON({ ...rest, files: filePath })}\n`);
  const stub = join(tempDir('stub'), 'stub.mjs');
  writeFileSync(stub, "globalThis.fetch = async () => { throw new Error('no request expected'); };\n");
  const run = (...args) => spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, buildScript, ...args], {
    env: { ...process.env, STATS_OUT_DIR: out }, encoding: 'utf8', timeout: 60_000,
  });
  const r = run('--files-only');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(out, 'index.json'), 'utf8'), published);
  assert.match(run('--files-only', '--full').stderr, /--files-only takes no other argument/);
});

// What the refresh workflow runs after the build, and again after a rebase: no index names other bytes than the files'.
test('published files: the hashes hold from stats/index.json to every area tile', { skip: !existsSync(STATS_INDEX) }, () => {
  assert.deepEqual(chainProblems(STATS_DIR), []);
  const index = JSON.parse(readFileSync(STATS_INDEX, 'utf8'));
  assert.equal(index.tiles5 === undefined, !existsSync(join(STATS_DIR, 'tiles5', 'index.json')));
});

// ---- XR-1 (round 16): a wrong ComCat answer fails the build before anything is written ------------------------------

const CSV_HEADER = 'time,latitude,longitude,depth,mag,magType,nst,gap,dmin,rms,net,id,updated,place,type';
const csvRow = (id, time, mag = 5.1) => `${time},35.0,140.0,10,${mag},mb,,,,,us,${id},2026-01-01T00:00:00.000Z,"somewhere",earthquake`;

/** Answers every request with `answer(url)` -> {status, body}; records the URLs. */
function stubFetch(answer) {
  const urls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const { status = 200, body = '' } = answer(String(url));
    return new Response(status === 204 ? null : body, { status });
  };
  return { urls, restore: () => { globalThis.fetch = original; } };
}

const tempDir = (name) => mkdtempSync(join(tmpdir(), `region-tiles-${name}-`));

test('fetchPage: a half-year answered with 204, an empty body or a header-only CSV fails and caches nothing', async () => {
  setRequestIntervalForTests(0);
  for (const [status, body] of [[204, ''], [200, ''], [200, `${CSV_HEADER}\n`]]) {
    const cacheDir = tempDir('cache');
    const stub = stubFetch(() => ({ status, body }));
    try {
      await assert.rejects(
        fetchPage('2025-01-01T00:00:00.000Z', '2025-07-01T00:00:00.000Z', { cacheDir, log: () => {} }),
        /always holds M4\.5\+ earthquakes/,
      );
    } finally { stub.restore(); }
    assert.deepEqual(readdirSync(cacheDir), [], `nothing cached after ${status} ${JSON.stringify(body)}`);
  }
});

test('fetchPage: a short page may be empty (not cached); a populated page is cached; a non-CSV body fails uncached', async () => {
  setRequestIntervalForTests(0);
  const cacheDir = tempDir('cache');
  let stub = stubFetch(() => ({ status: 204 }));
  try {
    assert.deepEqual(await fetchPage('2026-07-01T00:00:00.000Z', '2026-07-03T00:00:00.000Z', { cacheDir, log: () => {} }), []);
  } finally { stub.restore(); }
  assert.deepEqual(readdirSync(cacheDir), []);
  assert.equal(pageMustHaveRows('2026-07-01T00:00:00.000Z', '2026-07-03T00:00:00.000Z'), false);
  assert.equal(pageMustHaveRows('2026-07-01T00:00:00.000Z', '2026-07-08T00:00:00.000Z'), true);

  stub = stubFetch(() => ({ body: `${CSV_HEADER}\n${csvRow('us1', '2025-02-01T00:00:00.000Z')}\n` }));
  try {
    const events = await fetchPage('2025-01-01T00:00:00.000Z', '2025-07-01T00:00:00.000Z', { cacheDir, log: () => {} });
    assert.deepEqual(events.map((e) => e.id), ['us1']);
  } finally { stub.restore(); }
  assert.equal(readdirSync(cacheDir).length, 1);

  const htmlDir = tempDir('cache');
  stub = stubFetch(() => ({ body: '<html><body>Service maintenance</body></html>\n' }));
  try {
    await assert.rejects(fetchPage('2025-01-01T00:00:00.000Z', '2025-07-01T00:00:00.000Z', { cacheDir: htmlDir, log: () => {} }), /no "time" column/);
  } finally { stub.restore(); }
  assert.deepEqual(readdirSync(htmlDir), []);
});

test('fetchPage: an empty page an older run cached is downloaded again, never trusted', async () => {
  setRequestIntervalForTests(0);
  const cacheDir = tempDir('cache');
  writeFileSync(join(cacheDir, '1990-01-01T000000Z_1990-07-01T000000Z.csv'), '');
  const stub = stubFetch(() => ({ body: `${CSV_HEADER}\n${csvRow('iscgem1', '1990-03-01T00:00:00.000Z')}\n` }));
  try {
    const events = await fetchPage('1990-01-01T00:00:00.000Z', '1990-07-01T00:00:00.000Z', { useCache: true, cacheDir, log: () => {} });
    assert.deepEqual(events.map((e) => e.id), ['iscgem1']);
    assert.equal(stub.urls.length, 1);
  } finally { stub.restore(); }
});

test('comcatCount: an answer without a count fails', async () => {
  setRequestIntervalForTests(0);
  for (const [status, body, ok] of [[200, '{"count":12,"maxAllowed":20000}', 12], [204, ''], [200, '{}'], [200, '{"count":-1}']]) {
    const stub = stubFetch(() => ({ status, body }));
    try {
      if (ok !== undefined) assert.equal(await comcatCount(baseParams('2025-01-01', '2025-02-01')), ok);
      else await assert.rejects(comcatCount(baseParams('2025-01-01', '2025-02-01')), /no count|JSON/);
    } finally { stub.restore(); }
  }
});

test('window count: a download short of ComCat\'s own count by more than the tolerance is a truncated page', () => {
  const window = 'w';
  assert.equal(windowCountProblem({ downloaded: 14407, comcat: 14407, window }), null);
  assert.equal(windowCountProblem({ downloaded: 14407 - 72, comcat: 14407, window }), null, '0.5 % of 14,407 is 72');
  assert.match(windowCountProblem({ downloaded: 14407 - 73, comcat: 14407, window }), /short by 73, at most 72/);
  assert.equal(windowCountProblem({ downloaded: 90, comcat: 100, window }), null, 'the slack of 10');
  assert.match(windowCountProblem({ downloaded: 89, comcat: 100, window }), /truncated/);
  assert.equal(windowCountProblem({ downloaded: 120, comcat: 100, window }), null, 'more than the count is not a loss');
});

test('plausibility: zero events, a dropping total, year or country fail; small revisions pass', () => {
  const previous = {
    total: 306470,
    countries: { JPN: 25769, ISL: 797, AIA: 3 },
    years: new Map([[1945, 127], [2024, 6397], [2025, 8556], [2026, 5851]]),
  };
  const ok = {
    total: 306470 - 3000,
    countries: { JPN: 25769 - 700, ISL: 797 - 23, AIA: 0 },
    years: new Map([[1945, 117], [2024, 6397 - 319], [2025, 8556 - 427], [2026, 6200]]),
  };
  assert.deepEqual(plausibilityProblems({ previous, next: ok, comparable: true, sameAssignment: true }), []);

  const zero = { total: 0, countries: {}, years: new Map() };
  const all = plausibilityProblems({ previous, next: zero, comparable: true, sameAssignment: true });
  assert.equal(all.length, 4, all.join('\n'));
  assert.match(all[0], /counts 0 earthquakes/);
  assert.match(all[1], /global total drops from 306470 to 0/);
  assert.match(all[2], /4 year\(s\) drops: 1945: 127 → 0/);
  assert.match(all[3], /2 countries drops: ISL 797 → 0 .*JPN 25769 → 0/);
  assert.doesNotMatch(all[3], /AIA/, 'a drop within the slack of 10');
  // Without a previous build, or with another filter or an earlier cutoff, only the zero total is judged.
  assert.deepEqual(plausibilityProblems({ previous: null, next: zero, comparable: false, sameAssignment: false }), [all[0]]);
  assert.deepEqual(plausibilityProblems({ previous, next: zero, comparable: false, sameAssignment: false }), [all[0]]);
  // Another assignment rule moves events between countries: their totals are not compared, the years still are.
  const moved = { ...ok, countries: { JPN: 100, ISL: 0, AIA: 0 } };
  assert.deepEqual(plausibilityProblems({ previous, next: moved, comparable: true, sameAssignment: false }), []);
  // One half-year page lost: about half of a year's events.
  const lostPage = { ...ok, total: ok.total, years: new Map([...ok.years, [2025, 4300]]) };
  assert.match(plausibilityProblems({ previous, next: lostPage, comparable: true, sameAssignment: true })[0], /2025: 8556 → 4300/);
  // The global total just past the 1 % tolerance.
  assert.match(plausibilityProblems({ previous, next: { ...ok, total: 306470 - 3065 }, comparable: true, sameAssignment: true })[0], /at most 3064 allowed/);
});

test('plausibility: --accept-drop turns the problems into warnings', () => {
  assert.throws(() => judge(['x drops'], { acceptDrop: false, log: () => {} }), /not plausible, nothing written:\n {2}- x drops/);
  const lines = [];
  judge(['x drops'], { acceptDrop: true, log: (l) => lines.push(l) });
  assert.deepEqual(lines, ['⚠ accepted (--accept-drop): x drops']);
  judge([], { acceptDrop: false, log: () => assert.fail('no log') });
});

test('readPublished sums the global histogram of the published files', () => {
  const dir = tempDir('stats');
  mkdirSync(join(dir, 'adm0'));
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    total: 9, countries: { AAA: 4, BBB: 2 }, unassigned: { total: 3, histogram: { startYear: 2000, counts: [1, 2] } },
  }));
  writeFileSync(join(dir, 'adm0', 'AAA.json'), JSON.stringify({ histogram: { startYear: 1999, counts: [1, 1, 2] } }));
  const p = readPublished(dir);
  assert.equal(p.total, 9);
  assert.deepEqual([...p.years], [[1999, 1], [2000, 2], [2001, 4]]);
  assert.deepEqual(p.missing, ['BBB']);
  assert.equal(readPublished(tempDir('empty')), null);
});

// End to end on a copy of the published files (skipped until a build has run): the scenario of the audit. Every page
// answers 204, every page holds a single row while ComCat's /count says thousands, or every page holds a single row and
// the /count agrees (only the comparison with the published files sees it): the build exits 1 and no published byte
// changes.
const buildScript = fileURLToPath(new URL('./build-stats.mjs', import.meta.url));
function runBuildWithStub(stubSource, args = [], prepare = () => {}) {
  const out = tempDir('stats-copy');
  cpSync(STATS_DIR, out, { recursive: true });
  // Published files from before the tiles would make every run a full one: an empty set of tiles of the same cut-off
  // keeps these builds incremental (the copy's index.json does not name it, which a build does not ask for).
  if (!readTilesIndex(out)) {
    writeTiles(out, new Map(), { untilMs: Date.parse(JSON.parse(readFileSync(STATS_INDEX, 'utf8')).until) });
  }
  prepare(out);
  const stub = join(tempDir('stub'), 'stub.mjs');
  writeFileSync(stub, stubSource);
  const before = snapshotDir(out);
  // An incremental run four weeks after the published cutoff (3 to 5 half-year pages: 5 when the four weeks end in the next year).
  const until = new Date(Date.parse(JSON.parse(readFileSync(STATS_INDEX, 'utf8')).until) + 28 * 86_400_000).toISOString().slice(0, 10);
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, buildScript, `--until=${until}`, ...args], {
    env: { ...process.env, STATS_OUT_DIR: out, COMCAT_CACHE_DIR: tempDir('cache') }, encoding: 'utf8', timeout: 60_000,
  });
  return { r, out, unchanged: JSON.stringify(snapshotDir(out)) === JSON.stringify(before) };
}
function snapshotDir(dir) {
  return readdirSync(dir, { recursive: true }).sort().map((f) => {
    const file = join(dir, f);
    return statSync(file).isDirectory() ? [f] : [f, readFileSync(file, 'utf8')];
  });
}

test('build: ComCat answering 204 everywhere fails before any write', { skip: !existsSync(STATS_INDEX) }, () => {
  const { r, unchanged } = runBuildWithStub('globalThis.fetch = async () => new Response(null, { status: 204 });\n');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /HTTP 204/);
  assert.ok(unchanged, 'the published files are unchanged');
});

test('build: a window short of ComCat\'s own count fails before any write', { skip: !existsSync(STATS_INDEX) }, () => {
  const { r, unchanged } = runBuildWithStub(`
    let n = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/count?')) {
        // Nothing before SINCE; 15,000 in the window.
        return new Response(String(url).includes('starttime=0001-') ? '{"count":0}' : '{"count":15000}', { status: 200 });
      }
      const start = new URL(String(url)).searchParams.get('starttime');
      n++;
      return new Response(${JSON.stringify(CSV_HEADER)} + '\\n' + start.slice(0, 19) + '.000Z,35.0,140.0,10,5.1,mb,,,,,us,stub' + n + ',2026-01-01T00:00:00.000Z,"x",earthquake\\n', { status: 200 });
    };
  `);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /▶ incremental: /);
  assert.match(r.stderr, /not plausible, nothing written:\n {2}- the download of .* holds [3-5] events, ComCat's \/count of the same window 15000/);
  assert.ok(unchanged, 'the published files are unchanged');
});

test('build: a shrunken catalogue that agrees with its /count fails on the drop; --accept-drop publishes it', { skip: !existsSync(STATS_INDEX) }, () => {
  // One event per half-year page, and a /count that agrees with it: the window check passes, the increment cannot prove
  // its lists and falls back to a full run, so only the comparison with the published files can stop the build.
  const stub = `
    import { pagesFor, setRequestIntervalForTests } from ${JSON.stringify(new URL('./comcat.mjs', import.meta.url).href)};
    setRequestIntervalForTests(0);
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      const start = u.searchParams.get('starttime');
      if (u.pathname.endsWith('/count')) {
        const count = start.startsWith('0001-') ? 0 : pagesFor(start, u.searchParams.get('endtime')).length;
        return new Response(JSON.stringify({ count }), { status: 200 });
      }
      return new Response(${JSON.stringify(CSV_HEADER)} + '\\n' + start.slice(0, 19) + '.000Z,35.0,140.0,10,5.1,mb,,,,,us,stub' + start.slice(0, 10) + ',2026-01-01T00:00:00.000Z,"x",earthquake\\n', { status: 200 });
    };
  `;
  const refused = runBuildWithStub(stub);
  assert.equal(refused.r.status, 1, refused.r.stdout + refused.r.stderr);
  assert.match(refused.r.stdout, /▶ full \(--full\): /);
  const counts = [...refused.r.stdout.matchAll(/▶ ComCat \/count of (\S+) → (\S+): (\d+), downloaded (\d+)/g)];
  const eras = eraSegments(SINCE, JSON.parse(readFileSync(STATS_INDEX, 'utf8')).until).length;
  assert.equal(counts.length, 1 + eras, 'the increment (one era), then the full run (one count per era)');
  // One event at each page's start; ComCat's /count is inclusive at the end, so an era's download also holds the next
  // era's first event.
  for (const [, , , comcat, downloaded] of counts) assert.ok(Number(downloaded) >= Number(comcat), 'the window check passes');
  assert.match(refused.r.stderr, /not plausible, nothing written:\n {2}- the global total drops from \d+ to \d+ /);
  assert.ok(refused.unchanged, 'the published files are unchanged');

  const accepted = runBuildWithStub(stub, ['--accept-drop']);
  assert.equal(accepted.r.status, 0, accepted.r.stdout + accepted.r.stderr);
  assert.match(accepted.r.stdout, /⚠ accepted \(--accept-drop\): the global total drops/);
  assert.equal(accepted.unchanged, false, 'written under --accept-drop');
  assert.deepEqual(fileEntryProblems(accepted.out), [], 'the new index names the new files');
  assert.deepEqual(chainProblems(accepted.out), [], 'and the new tiles');

  // A run that stops while it writes the country files leaves the index as it was: index.json is written last.
  const stopped = runBuildWithStub(stub, ['--accept-drop'], (out) => {
    const last = Object.keys(JSON.parse(readFileSync(join(out, 'index.json'), 'utf8')).countries).at(-1);
    mkdirSync(join(out, 'adm0', `${last}.json.tmp`)); // the write of the last country's file fails
  });
  assert.equal(stopped.r.status, 1, stopped.r.stdout + stopped.r.stderr);
  assert.match(stopped.r.stderr, /EISDIR/);
  assert.equal(stopped.unchanged, false, 'country files were written');
  assert.equal(readFileSync(join(stopped.out, 'index.json'), 'utf8'), readFileSync(STATS_INDEX, 'utf8'));
});

// SHLTR-120: a window opened earlier (SINCE moved back) keeps the drop checks over the previous window's years.
test('comparison: a window opened earlier is compared over the previous window\'s years', () => {
  const at = (iso) => Date.parse(iso);
  const filter = { minMagnitude: 4.5, eventType: 'earthquake', untilMs: at('2026-10-17T00:00:00Z') };
  const previous = { since: '1936-01-01T00:00:00Z', until: '2026-10-06T00:00:00Z', minMagnitude: 4.5, eventType: 'earthquake' };
  assert.deepEqual(comparison(previous, { ...filter, sinceMs: at('1500-01-01T00:00:00Z') }), { comparable: true, fromYear: 1936 });
  assert.deepEqual(comparison(previous, { ...filter, sinceMs: at('1936-01-01T00:00:00Z') }), { comparable: true, fromYear: 1936 });
  assert.deepEqual(comparison({ ...previous, since: '1500-01-01T00:00:00Z' }, { ...filter, sinceMs: at('1500-01-01T00:00:00Z') }), { comparable: true, fromYear: 1500 });
  // A later start, another floor, an earlier cutoff or no previous files: not compared.
  assert.equal(comparison({ ...previous, since: '1500-01-01T00:00:00Z' }, { ...filter, sinceMs: at('1936-01-01T00:00:00Z') }).comparable, false);
  assert.equal(comparison({ ...previous, minMagnitude: 5 }, { ...filter, sinceMs: at('1500-01-01T00:00:00Z') }).comparable, false);
  assert.equal(comparison(previous, { ...filter, sinceMs: at('1500-01-01T00:00:00Z'), untilMs: at('2026-01-01T00:00:00Z') }).comparable, false);
  assert.deepEqual(comparison(null, { ...filter, sinceMs: at('1500-01-01T00:00:00Z') }), { comparable: false, fromYear: 1500 });

  // The new build from 1500 counted over 1934-1936 and compared from 1936: the new years add nothing to the check, a
  // drop in the old ones still fails.
  const h = (counts) => ({ startYear: 1934, counts });
  const published = { total: 60, countries: { AAA: 40, BBB: 10 }, years: new Map([[1936, 60]]) };
  const grown = countsFrom({ countries: { AAA: h([5, 5, 40]), BBB: h([0, 3, 10]) }, unassigned: h([1, 1, 10]) }, 1936);
  assert.deepEqual(grown, { total: 60, countries: { AAA: 40, BBB: 10 }, years: new Map([[1936, 60]]) });
  assert.deepEqual(plausibilityProblems({ previous: published, next: grown, comparable: true, sameAssignment: true }), []);
  const shrunk = countsFrom({ countries: { AAA: h([50, 50, 4]), BBB: h([0, 3, 10]) }, unassigned: h([1, 1, 10]) }, 1936);
  const problems = plausibilityProblems({ previous: published, next: shrunk, comparable: true, sameAssignment: true });
  assert.equal(problems.length, 3, problems.join('\n'));
  assert.match(problems[0], /global total drops from 60 to 24/);
  assert.match(problems[1], /1936: 60 → 24/);
  assert.match(problems[2], /AAA 40 → 4/);
  // Over the whole window the shrunken build would have looked larger than the published one.
  assert.equal(countsFrom({ countries: { AAA: h([50, 50, 4]), BBB: h([0, 3, 10]) }, unassigned: h([1, 1, 10]) }, 1934).total, 129);
});

test('the window starts at the catalogue\'s earliest year: an earthquake ComCat lists before SINCE is a problem', () => {
  assert.equal(SINCE, '1500-01-01T00:00:00Z', 'the century before ComCat\'s earliest earthquake (1568-01-01, Moodus)');
  assert.equal(earlierEventsProblem({ count: 0, since: SINCE }), null);
  assert.match(earlierEventsProblem({ count: 2, since: SINCE }), /lists 2 earthquake\(s\) of the filter before 1500-01-01T00:00:00Z: .*Move SINCE/);
});

test('build: an earthquake ComCat lists before SINCE fails before any write', { skip: !existsSync(STATS_INDEX) }, () => {
  // Pages and the window's /count agree (one event a page); only the count before SINCE is wrong.
  const { r, unchanged } = runBuildWithStub(`
    import { pagesFor, setRequestIntervalForTests } from ${JSON.stringify(new URL('./comcat.mjs', import.meta.url).href)};
    setRequestIntervalForTests(0);
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      const start = u.searchParams.get('starttime');
      if (u.pathname.endsWith('/count')) {
        const count = start.startsWith('0001-') ? 2 : pagesFor(start, u.searchParams.get('endtime')).length;
        return new Response(JSON.stringify({ count }), { status: 200 });
      }
      return new Response(${JSON.stringify(CSV_HEADER)} + '\\n' + start.slice(0, 19) + '.000Z,35.0,140.0,10,5.1,mb,,,,,us,stub' + start.slice(0, 10) + ',2026-01-01T00:00:00.000Z,"x",earthquake\\n', { status: 200 });
    };
  `);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /▶ incremental: /);
  assert.match(r.stdout, /▶ ComCat \/count before 1500-01-01T00:00:00Z: 2/);
  assert.match(r.stderr, /not plausible, nothing written:\n {2}- ComCat lists 2 earthquake\(s\) of the filter before 1500-01-01T00:00:00Z/);
  assert.ok(unchanged, 'the published files are unchanged');
});

// ---- R16-FOLLOWUPS (4): the refresh workflow's bounded verification before the push -----------------------------------

test('window check: box count and window bins agree; a short box download and a wrong bin are problems', () => {
  const { assign } = fixture();
  const at = (iso, lat, lon, mag = 5.0) => ({ id: `${iso}-${lat}-${lon}`, t: Date.parse(iso), lat, lon, mag });
  const windowStartMs = Date.UTC(2025, 0, 1);
  const untilMs = Date.UTC(2026, 9, 14);
  const events = [
    at('2025-03-01T00:00:00Z', 1, 1), at('2025-07-01T00:00:00Z', 1, 1.5), at('2026-02-01T00:00:00Z', 1, 0.5),
    at('2026-05-01T00:00:00Z', 1, 4), // offshore A: counts for A, outside A's box
    at('2026-05-02T00:00:00Z', 1, 11), // B
    at('2026-10-14T00:00:00Z', 1, 1), // at the cutoff's second: ComCat's endtime is inclusive, the next run counts it
  ];
  const contains = (e) => e.lon >= 0 && e.lon <= 2 && e.lat >= 0 && e.lat <= 2;
  const doc = { histogram: { startYear: 1936, counts: [...new Array(2025 - 1936).fill(7), 2, 2] } };
  const ok = windowCheck({ id: 'AAA', events, contains, comcatBox: 4, doc, assign, windowStartMs, untilMs });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.row, { id: 'AAA', comcatBox: 4, downloadedBox: 4, published: 4, recount: 4 });

  // ComCat counts more in the box than the download holds, beyond max(10, 0.5 %): a truncated page.
  const short = windowCheck({ id: 'AAA', events, contains, comcatBox: 15, doc, assign, windowStartMs, untilMs });
  assert.equal(short.problems.length, 1);
  assert.match(short.problems[0], /AAA's box holds 4 events, ComCat's \/count of the same window 15/);
  // A difference within the tolerance passes (an event revised into the box between the download and the count).
  assert.deepEqual(windowCheck({ id: 'AAA', events, contains, comcatBox: 5, doc, assign, windowStartMs, untilMs }).problems, []);

  // A published window bin the recount does not reproduce; the bins before the window are not the check's business.
  const wrong = { histogram: { startYear: 1936, counts: [...new Array(2025 - 1936).fill(0), 2, 3] } };
  const bad = windowCheck({ id: 'AAA', events, contains, comcatBox: 4, doc: wrong, assign, windowStartMs, untilMs });
  assert.deepEqual(bad.problems, ['AAA: the published bins of the window differ from a recount of its events (2026: published 3, recount 2)']);
  // The verify step runs after the build wrote the files on the runner, before the commit and push: its refusal says so.
  assert.throws(
    () => judge(bad.problems, { acceptDrop: false, log: () => {}, outcome: VERIFY_OUTCOME }),
    /not plausible, nothing committed or pushed:\n {2}- AAA: the published bins/,
  );
  assert.doesNotThrow(() => judge(bad.problems, { acceptDrop: true, log: () => {}, outcome: VERIFY_OUTCOME }));
  assert.match(readFileSync(fileURLToPath(new URL('./verify-stats.mjs', import.meta.url)), 'utf8'), /judge\(problems, \{ acceptDrop, log: console\.log, outcome: VERIFY_OUTCOME \}\)/);
});

test('window check: the workflow verifies a bounded sample before the push, in dry runs too', () => {
  assert.deepEqual(WINDOW_SAMPLE, ['JPN', 'CHL', 'AFG']);
  const yml = readFileSync(fileURLToPath(new URL('../../.github/workflows/stats-refresh.yml', import.meta.url)), 'utf8');
  const steps = yml.split('\n      - ').map((s) => s.split('\n')[0]);
  const verify = steps.findIndex((s) => s.startsWith('name: Verify a sample against ComCat'));
  assert.ok(verify > steps.findIndex((s) => s.startsWith('name: Test the statistics')), 'after the tests');
  assert.ok(verify < steps.findIndex((s) => s.startsWith('name: What changed (dry run)')), 'before the dry-run report');
  assert.ok(verify < steps.findIndex((s) => s.startsWith('name: Commit and push')), 'before the push');
  assert.match(yml, /args=\(--window\)/);
  assert.match(yml, /node pipeline\/stats\/verify-stats\.mjs "\$\{args\[@\]\}"/);
  // A push that had to take in new commits of main tests the files again first: the index must still name their bytes.
  assert.match(yml, /git rebase origin\/main\n\s+node --test pipeline\/stats\/stats\.test\.mjs\n\s+done/);
  for (const f of ['stats-refresh.yml', 'stats-ci.yml']) {
    const w = readFileSync(fileURLToPath(new URL(`../../.github/workflows/${f}`, import.meta.url)), 'utf8');
    assert.match(w, /runs-on: ubuntu-24\.04\b/, `${f}: a pinned runner image (HYG-5)`);
  }
});

// ---- Area tiles (SHLTR-189) ---------------------------------------------------------------------------------------

test('tile magnitudes are rounded from ComCat\'s own figure, and times keep their milliseconds', () => {
  const events = eventsFromCSV([
    CSV_HEADER,
    csvRow('a', '1935-12-31T23:59:59.999Z', 4.949),
    csvRow('b', '1960-05-22T19:11:20.123Z', 6.96),
    csvRow('c', '2026-01-01T00:00:00.000Z', 4.95),
  ].join('\n'));
  assert.deepEqual(events.map((e) => e.mag1), [4.9, 7, 5]);
  assert.deepEqual(events.map((e) => e.mag), [4.95, 6.96, 4.95], 'the country files keep two decimals');
  assert.equal(events[1].timeMs, Date.parse('1960-05-22T19:11:20.123Z'));
  assert.equal(events[1].t, Date.parse('1960-05-22T19:11:20.000Z'));
});

test('tiles: an event ComCat lists with a preferred magnitude under the floor has no row, and loses the old one', () => {
  const windowStartMs = yearStart(2025);
  const e = event('low', '2025-03-01T00:00:00Z', 35.5, -120.8, 4.6);
  const older = event('older', '2004-05-17T21:41:12Z', 35.5, -120.8, 3.4);
  const previous = buildTiles({ events: [e, older], windowStartMs: Date.parse(SINCE) });
  assert.deepEqual([...previous.values()].flat().map((r) => r[4]), ['low']);
  assert.equal(rowCount(buildTiles({ events: [{ ...e, mag1: 4.4 }], previous, windowStartMs })), 0);
});

test('tile index: floor() of 5 degrees, the longitude wrapped at the antimeridian, 90 N in the top row', () => {
  for (const [value, index] of [[0, 0], [4.999, 0], [5, 1], [-0.001, -1]]) {
    assert.equal(tileName(value, 0), `${index}_0`, `latitude ${value}`);
    assert.equal(tileName(0, value), `0_${index}`, `longitude ${value}`);
  }
  assert.equal(tileName(0, 179.999), '0_35');
  assert.equal(tileName(0, -180), '0_-36');
  assert.equal(tileName(0, 180), '0_-36', '180 E is 180 W');
  assert.equal(tileName(90, 0), '17_0');
  assert.equal(tileName(-90, 0), '-18_0');
  assert.equal(tileName(-0, -0), '0_0');
});

const event = (id, iso, lat, lon, mag = 5) => ({ id, timeMs: Date.parse(iso), t: Math.floor(Date.parse(iso) / 1000) * 1000, lat, lon, mag1: mag, place: `near ${id}` });
const TWENTY = [
  event('e01', '1935-12-31T23:59:59.999Z', 1, 1), // before 1936: in no tile
  event('e02', '1936-01-01T00:00:00.000Z', 0, 0),
  event('e03', '1940-01-01T00:00:00.000Z', 4.999, 4.999),
  event('e04', '1941-01-01T00:00:00.000Z', 5, 0),
  event('e05', '1942-01-01T00:00:00.000Z', 0, 5),
  event('e06', '1943-01-01T00:00:00.000Z', -0.001, 0),
  event('e07', '1944-01-01T00:00:00.000Z', 0, -0.001),
  event('e08', '1945-01-01T00:00:00.000Z', -0.001, -0.001),
  event('e09', '1946-01-01T00:00:00.000Z', 0, 179.999),
  event('e10', '1947-01-01T00:00:00.000Z', 0, 180),
  event('e11', '1948-01-01T00:00:00.000Z', 0, -180),
  event('e12', '1949-01-01T00:00:00.000Z', 90, 0),
  event('e13', '1950-01-01T00:00:00.000Z', -90, 0),
  event('e14', '2011-03-11T05:46:24.120Z', 38.297, 142.373, 9.1),
  event('e15', '2011-03-11T06:15:40.000Z', 36.281, 141.111, 7.9),
  event('e16', '2000-06-01T00:00:00.000Z', 38.1, 142.1),
  event('e17', '1999-08-17T00:01:39.000Z', 40.76, 29.955, 7.6),
  event('e18', '2007-09-12T11:10:26.000Z', -4.438, 101.367, 8.4),
  event('e20', '2010-01-01T00:00:00.000Z', 2, 2),
  event('e19', '2010-01-01T00:00:00.000Z', 2, 2),
];

test('a fixture of 20 events gives the expected tiles, rows sorted by time then id', () => {
  assert.equal(TWENTY.length, 20);
  const tiles = buildTiles({ events: TWENTY, windowStartMs: Date.parse(SINCE) });
  assert.deepEqual(Object.fromEntries([...tiles].map(([name, rows]) => [name, rows.map((r) => r[4])])), {
    '0_0': ['e02', 'e03', 'e19', 'e20'],
    '1_0': ['e04'],
    '0_1': ['e05'],
    '-1_0': ['e06'],
    '0_-1': ['e07'],
    '-1_-1': ['e08'],
    '0_35': ['e09'],
    '0_-36': ['e10', 'e11'],
    '17_0': ['e12'],
    '-18_0': ['e13'],
    '7_28': ['e16', 'e14', 'e15'],
    '8_5': ['e17'],
    '-1_20': ['e18'],
  });
  assert.equal(rowCount(tiles), 19);
  assert.deepEqual(tiles.get('7_28')[1], [Date.parse('2011-03-11T05:46:24.120Z'), 38.297, 142.373, 9.1, 'e14', 'near e14']);
  assert.deepEqual(rowProblems(tiles, { untilMs: Date.UTC(2026, 0, 1) }), []);
});

// A deterministic catalogue spread over the globe.
const scattered = (n, seed = 5) => {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  return catalogue(n, seed + 1).map((e) => ({
    ...e, timeMs: e.t, mag1: e.mag, lat: Math.round((rnd() * 180 - 90) * 1000) / 1000, lon: Math.round((rnd() * 360 - 180) * 1000) / 1000,
  }));
};

test('tiles: an increment over the previous squares equals a full run', () => {
  const all = scattered(3000);
  const oldCutoff = Date.UTC(2025, 6, 15);
  const windowStartMs = yearStart(2024);
  const previous = buildTiles({ events: all.filter((e) => e.t < oldCutoff), windowStartMs: Date.parse(SINCE) });
  // The window as ComCat lists it later: one event deleted, one moved to another square.
  const inWindow = all.filter((e) => e.t >= windowStartMs);
  const now = inWindow.slice(1).map((e, i) => (i === 0 ? { ...e, lat: -e.lat, lon: -e.lon } : e));
  const incremental = buildTiles({ events: now, previous, windowStartMs });
  const full = buildTiles({ events: [...all.filter((e) => e.t < windowStartMs), ...now], windowStartMs: Date.parse(SINCE) });
  assert.deepEqual(incremental, full);
  // An older event whose revised time moved it into the window is counted once, where the window puts it.
  const moved = { ...all.find((e) => e.t < windowStartMs), timeMs: windowStartMs, t: windowStartMs };
  const once = buildTiles({ events: [...now, moved], previous, windowStartMs });
  assert.equal(rowCount(once), rowCount(full));
});

test('the squares a circle touches hold every event within it, across the antimeridian and round a pole', () => {
  assert.deepEqual(tilesForCircle(0.5, 179.9, 300).filter((n) => n.startsWith('0_')).sort(), ['0_-36', '0_35']);
  assert.equal(tilesForCircle(89, 10, 300).length, 72, 'every longitude of the top row');
  assert.deepEqual(tilesForCircle(2.5, 2.5, 100), ['0_0']);
  // Points at every bearing, just inside 300 km of a centre, lie in a listed square.
  const R = 6371;
  const deg = 180 / Math.PI;
  for (const [lat, lon] of [[0, 0], [52.5, 13.4], [-3.03, 99.2], [68, -179.5], [-84, 100], [88.5, 0], [4.99, -5.01]]) {
    const listed = new Set(tilesForCircle(lat, lon, 300));
    for (let bearing = 0; bearing < 360; bearing += 3) {
      const [d, b, p] = [299.9 / R, bearing / deg, lat / deg];
      const q = Math.asin(Math.sin(p) * Math.cos(d) + Math.cos(p) * Math.sin(d) * Math.cos(b));
      const l = lon / deg + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p), Math.cos(d) - Math.sin(p) * Math.sin(q));
      const [y, x] = [q * deg, ((((l * deg + 180) % 360) + 360) % 360) - 180];
      assert.ok(distanceKm(lat, lon, y, x) <= 300);
      assert.ok(listed.has(tileName(y, x)), `${lat},${lon} bearing ${bearing}: ${tileName(y, x)}`);
    }
  }
});

test('row check and count check: a wrong row or a lost row is a problem', () => {
  const ok = [Date.parse('2011-03-11T05:46:24.120Z'), 38.297, 142.373, 9.1, 'x', ''];
  const options = { untilMs: Date.UTC(2026, 0, 1) };
  assert.equal(rowProblem(ok, '7_28', options), null);
  const broken = (i, value) => ok.map((v, j) => (j === i ? value : v));
  for (const [row, name, expected] of [
    [ok.slice(0, 5), '7_28', /columns/],
    [broken(0, Date.UTC(1935, 0, 1)), '7_28', /time/],
    [broken(0, options.untilMs), '7_28', /time/],
    [broken(1, 91), '7_28', /latitude/],
    [broken(2, 181), '7_28', /longitude/],
    [broken(3, 4.4), '7_28', /magnitude/],
    [broken(3, 9.15), '7_28', /magnitude/],
    [broken(4, ''), '7_28', /id/],
    [broken(5, null), '7_28', /place/],
    [ok, '0_0', /belongs to the square 7_28/],
  ]) assert.match(rowProblem(row, name, options), expected);
  assert.match(rowProblems(new Map([['7_28', [ok, broken(0, ok[0] - 1)]]]), options)[0], /not sorted by time/);
  const many = rowProblems(new Map([['0_0', Array.from({ length: 9 }, () => ok)]]), options);
  assert.equal(many.length, 6);
  assert.match(many.at(-1), /4 more/);

  assert.deepEqual(tileCountProblems({ total: 1000, histogramTotal: 1010, previousTotal: 1010 }), []);
  assert.deepEqual(tileCountProblems({ total: 1000, histogramTotal: 1000, previousTotal: null }), []);
  assert.match(tileCountProblems({ total: 1000, histogramTotal: 1011, previousTotal: null })[0], /histograms since 1936 count 1011/);
  assert.match(tileCountProblems({ total: 1000, histogramTotal: 1000, previousTotal: 1100 })[0], /drops from 1100 to 1000/);
});

test('tile files: index with counts and sizes, empty squares removed, only a whole matching set is built on', () => {
  const dir = tempDir('tiles');
  const untilMs = Date.UTC(2026, 0, 1);
  const until = '2026-01-01T00:00:00Z';
  assert.equal(readTiles(dir, { until }), null, 'no tiles yet');
  const tiles = buildTiles({ events: TWENTY, windowStartMs: Date.parse(SINCE) });
  const index = writeTiles(dir, tiles, { untilMs });
  assert.deepEqual(readTilesIndex(dir), index);
  assert.deepEqual(
    [index.since, index.until, index.firstYear, index.minMagnitude, index.tileDegrees, index.total, index.tiles.length],
    [TILES_SINCE, until, 1936, MIN_MAGNITUDE, 5, 19, 13],
  );
  assert.deepEqual(index.tiles.slice(0, 3).map((f) => f.id), ['-18_0', '-1_-1', '-1_0'], 'south to north, west to east');
  for (const { id, count, bytes, sha256 } of index.tiles) {
    const file = join(dir, 'tiles5', `${id}.json`);
    assert.equal(statSync(file).size, bytes);
    assert.equal(sha256, sha256Of(readFileSync(file)), id);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual([doc.schemaVersion, doc.id, doc.rows.length], [TILES_SCHEMA_VERSION, id, count]);
  }
  assert.deepEqual(readTiles(dir, { until }), tiles);
  assert.equal(readTiles(dir, { until: '2025-01-01T00:00:00Z' }), null, 'another cut-off than the country files');

  // The same rows give the same bytes under a later cut-off, and a square that emptied loses its file.
  const before = readFileSync(join(dir, 'tiles5', '0_0.json'), 'utf8');
  tiles.delete('8_5');
  writeTiles(dir, tiles, { untilMs: untilMs + 86_400_000 });
  assert.equal(readFileSync(join(dir, 'tiles5', '0_0.json'), 'utf8'), before);
  assert.equal(existsSync(join(dir, 'tiles5', '8_5.json')), false);

  const check = (events) => tilesCheck({ statsDir: dir, events, fromMs: Date.parse(SINCE), until: '2026-01-02T00:00:00Z' });
  const read = TWENTY.filter((e) => e.id !== 'e17');
  assert.deepEqual(check(read).problems, []);
  assert.equal(check(read).rows, 18);
  assert.match(check(TWENTY).problems.join('\n'), /hold 18 events .* 19 were read/);
  writeFileSync(join(dir, 'tiles5', '0_0.json'), `${before.split('\n').slice(0, -3).join('\n').replace(/,$/, '')}\n]}\n`);
  assert.match(check(read).problems.join('\n'), /tile 0_0: 3 rows/);
  assert.equal(readTiles(dir, { until: '2026-01-02T00:00:00Z' }), null, 'a square short of its count');
});

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('tile entries: the exact bytes of every square; a changed, missing, extra or oversized file is named', () => {
  const dir = tempDir('tiles');
  const squares = join(dir, 'tiles5');
  const square = (id) => join(squares, `${id}.json`);
  assert.deepEqual(chainProblems(dir), [], 'nothing there yet');
  const options = { untilMs: Date.UTC(2026, 0, 1) };
  const until = '2026-01-01T00:00:00Z';
  const tiles = buildTiles({ events: TWENTY, windowStartMs: Date.parse(SINCE) });
  const index = writeTiles(dir, tiles, options);
  const pointTo = () => writeFileSync(join(dir, 'index.json'), formatJSON(withTilesPointer({}, dir)));
  pointTo();
  assert.deepEqual(chainProblems(dir), []);
  for (const entry of index.tiles) assert.deepEqual(Object.keys(entry), ['id', 'count', 'bytes', 'sha256']);
  assert.match(readFileSync(join(squares, 'index.json'), 'utf8'), /\{"id":"-18_0","count":1,"bytes":\d+,"sha256":"[0-9a-f]{64}"\}/);

  // Another content of the same size, seen by the hash alone: no increment builds on it.
  const original = readFileSync(square('0_0'), 'utf8');
  writeFileSync(square('0_0'), original.replace('near e02', 'near e0X'));
  assert.deepEqual(chainProblems(dir), ['tile 0_0: another sha256 than its entry']);
  assert.equal(readTiles(dir, { until }), null, 'a square with other bytes than its entry');
  assert.match(tilesCheck({ statsDir: dir, events: TWENTY, fromMs: Date.parse(SINCE), until }).problems.join('\n'), /^tile 0_0: another sha256/);
  writeFileSync(square('0_0'), `${original}\n`);
  assert.deepEqual(chainProblems(dir), [`tile 0_0: ${original.length + 1} bytes, its entry says ${original.length}`]);
  assert.throws(() => checkChain(dir), /do not hold, nothing committed or pushed:\n {2}- tile 0_0: /);
  writeFileSync(square('0_0'), original);
  assert.deepEqual(readTiles(dir, { until }), tiles);

  writeFileSync(square('3_3'), 'abc');
  assert.deepEqual(chainProblems(dir), ['tiles5/3_3.json: the index does not list it']);
  const abc = { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
  assert.deepEqual(tileFileEntry(squares, '3_3'), abc);
  assert.deepEqual(withTileEntries({ total: 9, tiles: [{ id: '3_3', count: 9, bytes: 1 }] }, squares), { total: 9, tiles: [{ id: '3_3', count: 9, ...abc }] });
  rmSync(square('3_3'));
  rmSync(square('0_0'));
  assert.deepEqual(chainProblems(dir), ['tile 0_0: listed, but there is no file']);
  assert.throws(() => rewriteTileEntries(dir), /ENOENT/);
  writeFileSync(square('0_0'), original);

  // An index from before the hashes is no base for an increment.
  const published = readFileSync(join(squares, 'index.json'), 'utf8');
  writeFileSync(join(squares, 'index.json'), published.replace(/,"sha256":"[0-9a-f]+"/g, ''));
  assert.equal(readTiles(dir, { until }), null, 'no sha256');
  assert.equal(chainProblems(dir).length, 1 + index.tiles.length);
  writeFileSync(join(squares, 'index.json'), published);
  assert.deepEqual(chainProblems(dir), []);

  // What the app would refuse for its size, although every entry is right.
  writeFileSync(square('0_0'), ' '.repeat(TILE_MAX_BYTES));
  rewriteTileEntries(dir);
  pointTo();
  assert.deepEqual(chainProblems(dir), [], 'the limit itself passes');
  writeFileSync(square('0_0'), ' '.repeat(TILE_MAX_BYTES + 1));
  rewriteTileEntries(dir);
  const padded = readFileSync(join(squares, 'index.json'), 'utf8');
  writeFileSync(join(squares, 'index.json'), padded + ' '.repeat(TILES_INDEX_MAX_BYTES + 1 - padded.length));
  pointTo();
  assert.deepEqual(chainProblems(dir), [
    `tiles5/index.json: ${TILES_INDEX_MAX_BYTES + 1} bytes, the app takes at most ${TILES_INDEX_MAX_BYTES}`,
    `tile 0_0: ${TILE_MAX_BYTES + 1} bytes, the app takes at most ${TILE_MAX_BYTES}`,
  ]);
});

test('tiles pointer: the exact bytes of tiles5/index.json as the last key of stats/index.json; none without tiles', () => {
  const dir = tempDir('tiles');
  const index = { schemaVersion: 1, tiles5: { sha256: 'stale', bytes: 1 }, filePath: 'adm0/{ISO3}.json', files: {} };
  const write = (value) => writeFileSync(join(dir, 'index.json'), formatJSON(value));
  assert.equal(tilesPointer(dir), null);
  assert.equal(rewriteTileEntries(dir), null);
  assert.deepEqual(Object.keys(withTilesPointer(index, dir)), ['schemaVersion', 'filePath', 'files'], 'a stale key is removed');
  write(index);
  assert.deepEqual(chainProblems(dir), ['stats/index.json names tiles5/index.json, but there is none']);

  writeTiles(dir, buildTiles({ events: TWENTY, windowStartMs: Date.parse(SINCE) }), { untilMs: Date.UTC(2026, 0, 1) });
  const bytes = readFileSync(join(dir, 'tiles5', 'index.json'));
  const pointed = withTilesPointer(index, dir);
  assert.deepEqual(Object.keys(pointed), ['schemaVersion', 'filePath', 'files', 'tiles5']);
  assert.deepEqual(Object.entries(pointed.tiles5), [['sha256', sha256Of(bytes)], ['bytes', bytes.length]]);
  write(pointed);
  assert.deepEqual(chainProblems(dir), []);
  write({ ...pointed, tiles5: { ...pointed.tiles5, sha256: sha256Of('') } });
  assert.deepEqual(chainProblems(dir), ['tiles5/index.json: another sha256 than its entry']);
  write({ ...pointed, tiles5: { ...pointed.tiles5, bytes: 1 } });
  assert.deepEqual(chainProblems(dir), [`tiles5/index.json: ${bytes.length} bytes, its entry says 1`]);
  write({ schemaVersion: 1, files: {} });
  assert.deepEqual(chainProblems(dir), ['stats/index.json does not name tiles5/index.json']);
});

test('--files-only with tiles: a changed square reaches both indexes; a second run changes nothing; no tiles, no key', { skip: !existsSync(STATS_INDEX) }, () => {
  const out = tempDir('stats-copy');
  cpSync(STATS_DIR, out, { recursive: true });
  rmSync(join(out, 'tiles5'), { recursive: true, force: true });
  writeTiles(out, buildTiles({ events: TWENTY, windowStartMs: Date.parse(SINCE) }), { untilMs: Date.UTC(2026, 0, 1) });
  const run = () => {
    const r = spawnSync(process.execPath, [buildScript, '--files-only'], { env: { ...process.env, STATS_OUT_DIR: out }, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(chainProblems(out), []);
    assert.deepEqual(fileEntryProblems(out), []);
    return JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
  };
  const first = run();
  assert.equal(Object.keys(first).at(-1), 'tiles5');
  const before = readTilesIndex(out);

  const file = join(out, 'tiles5', '7_28.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('near e14', 'off the east coast'));
  const second = run();
  assert.notDeepEqual(second.tiles5, first.tiles5);
  assert.deepEqual({ ...second, tiles5: null }, { ...first, tiles5: null }, 'nothing else changed');
  const changed = readTilesIndex(out).tiles.filter((t, i) => t.sha256 !== before.tiles[i].sha256);
  assert.deepEqual(changed, [{ id: '7_28', count: 3, bytes: statSync(file).size, sha256: sha256Of(readFileSync(file)) }]);
  const settled = snapshotDir(out);
  run();
  assert.deepEqual(snapshotDir(out), settled);

  rmSync(join(out, 'tiles5'), { recursive: true });
  const { tiles5, ...rest } = second;
  assert.deepEqual(Object.entries(run()), Object.entries(rest), 'the stale key is gone');
});

// A catalogue ComCat could answer with: something in every page the empty-page rule holds to account.
function comcatCatalogue() {
  const spots = [[35.7, 139.7], [38.3, 142.4], [-3.03, 99.2], [41, 29], [-17.7, 168.3], [0, -179.9], [36.5, 70.9]];
  const list = [['old', '1600-05-01T00:00:00.000Z'], ['extra', '2025-03-01T00:00:00.000Z']];
  for (let year = 1900; year < 1936; year++) list.push([`y${year}`, `${year}-06-01T00:00:00.000Z`]);
  for (let year = 1936; year <= 2026; year++) list.push([`a${year}`, `${year}-02-01T00:00:00.500Z`], [`b${year}`, `${year}-08-01T00:00:00.000Z`]);
  return list.map(([id, time], i) => ({ id, time, lat: spots[i % spots.length][0], lon: spots[i % spots.length][1], mag: 4.6 + (i % 30) / 10 }));
}

/** Runs a script with ComCat answered from `list` (filtered by the query's window, both ends inclusive, not by its box). */
function spawnOnCatalogue(list, out, script, args, cache = tempDir('cache')) {
  const dir = tempDir('stub');
  writeFileSync(join(dir, 'catalogue.json'), JSON.stringify(list));
  const stub = join(dir, 'stub.mjs');
  writeFileSync(stub, `
    import { readFileSync } from 'node:fs';
    import { setRequestIntervalForTests } from ${JSON.stringify(new URL('./comcat.mjs', import.meta.url).href)};
    setRequestIntervalForTests(0);
    const list = JSON.parse(readFileSync(${JSON.stringify(join(dir, 'catalogue.json'))}, 'utf8'));
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      const [from, to] = [Date.parse(u.searchParams.get('starttime')), Date.parse(u.searchParams.get('endtime'))];
      const hit = list.filter((e) => Date.parse(e.time) >= from && Date.parse(e.time) <= to);
      if (u.pathname.endsWith('/count')) return new Response(JSON.stringify({ count: hit.length }), { status: 200 });
      const rows = hit.map((e) => [e.time, e.lat, e.lon, 10, e.mag, 'mb', '', '', '', '', 'us', e.id, e.time, '"somewhere, far"', 'earthquake'].join(','));
      return new Response([${JSON.stringify(CSV_HEADER)}, ...rows].join('\\n') + '\\n', { status: 200 });
    };
  `);
  return spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, script, ...args], {
    env: { ...process.env, STATS_OUT_DIR: out, COMCAT_CACHE_DIR: cache }, encoding: 'utf8', timeout: 120_000,
  });
}

/** A build that succeeds: every index it leaves names the bytes of the files. */
function runBuildOnCatalogue(list, out, until, cache) {
  const r = spawnOnCatalogue(list, out, buildScript, [`--until=${until}`], cache);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fileEntryProblems(out), []);
  assert.deepEqual(chainProblems(out), []);
  assert.equal(Object.keys(JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'))).at(-1), 'tiles5');
  return r.stdout;
}
const tilesSnapshot = (out) => snapshotDir(join(out, 'tiles5'));

test('build: writes the tiles, keeps them up by increments, and runs in full when the published files have none', () => {
  const list = comcatCatalogue();
  const out = tempDir('stats-tiles');
  runBuildOnCatalogue(list, out, '2026-03-01');
  const first = readTilesIndex(out);
  assert.equal(first.until, '2026-03-01T00:00:00Z');
  assert.equal(first.total, list.filter((e) => e.time >= '1936' && e.time < '2026-03-01').length);

  // ComCat since: one event of the window deleted, one moved to another square, new ones.
  const later = list.filter((e) => e.id !== 'extra').map((e) => (e.id === 'a2025' ? { ...e, lat: -41.2, lon: 174.8 } : e));
  const log = runBuildOnCatalogue(later, out, '2026-12-01');
  assert.match(log, /▶ incremental: 2025-01-01T00:00:00Z/);
  const fresh = tempDir('stats-tiles-full');
  runBuildOnCatalogue(later, fresh, '2026-12-01');
  assert.deepEqual(tilesSnapshot(out), tilesSnapshot(fresh));
  assert.deepEqual(
    tilesCheck({ statsDir: out, events: eventsFromCSV([CSV_HEADER, ...later.map((e) => csvRow(e.id, e.time))].join('\n')), fromMs: Date.parse(SINCE), until: '2026-12-01T00:00:00Z' }).problems,
    [],
  );

  // Right after a build, --files-only writes the same bytes.
  const built = snapshotDir(out);
  const again = spawnOnCatalogue(later, out, buildScript, ['--files-only']);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(snapshotDir(out), built);

  // A run whose tiles fail their check (a dozen events the histograms count and the tiles do not) writes nothing.
  const low = Array.from({ length: 12 }, (_, i) => ({ id: `low${i}`, time: '2026-03-01T00:00:00.000Z', lat: 0, lon: 0, mag: 4.4 }));
  const refused = spawnOnCatalogue([...later, ...low], out, buildScript, ['--until=2026-12-01']);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /nothing written:\n {2}- the tiles hold \d+ events, the histograms since 1936 count \d+/);
  assert.deepEqual(snapshotDir(out), built);

  // The state of the repository on the first run with tiles: country files, no tiles, no word of them in the index.
  rmSync(join(out, 'tiles5'), { recursive: true });
  assert.equal(spawnOnCatalogue(later, out, buildScript, ['--files-only']).status, 0);
  assert.equal(JSON.parse(readFileSync(join(out, 'index.json'), 'utf8')).tiles5, undefined);
  const rebuilt = runBuildOnCatalogue(later, out, '2026-12-01');
  assert.match(rebuilt, /▶ full \(no stats\/tiles5 of the previous run\)/);
  assert.deepEqual(tilesSnapshot(out), tilesSnapshot(fresh));
});

test('build: a run that stops while it writes the squares leaves both indexes, and the next run is a full one', () => {
  const list = comcatCatalogue();
  const out = tempDir('stats-tiles');
  runBuildOnCatalogue(list, out, '2026-03-01');
  const indexes = () => ['index.json', join('tiles5', 'index.json')].map((f) => readFileSync(join(out, f), 'utf8'));
  const before = indexes();
  const squares = readTilesIndex(out).tiles.map((t) => t.id);
  const first = readFileSync(join(out, 'tiles5', `${squares[0]}.json`), 'utf8');
  const blocked = join(out, 'tiles5', `${squares.at(-1)}.json.tmp`);
  mkdirSync(blocked); // the write of the last square fails
  const [lat, lon] = JSON.parse(first).rows[0].slice(1, 3);
  const later = [...list, { id: 'new', time: '2026-03-05T00:00:00.000Z', lat, lon, mag: 5 }];
  const stopped = spawnOnCatalogue(later, out, buildScript, ['--until=2026-04-01']);
  assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stderr, /EISDIR/);
  assert.notEqual(readFileSync(join(out, 'tiles5', `${squares[0]}.json`), 'utf8'), first, 'the first square was written');
  assert.deepEqual(indexes(), before, 'neither index was');
  assert.ok(chainProblems(out).some((p) => p.startsWith(`tile ${squares[0]}: `)), 'the tests would refuse the half-written state');

  rmSync(blocked, { recursive: true });
  assert.match(runBuildOnCatalogue(later, out, '2026-04-01'), /▶ full \(no stats\/tiles5 of the previous run\)/);
  const fresh = tempDir('stats-tiles-full');
  runBuildOnCatalogue(later, fresh, '2026-04-01');
  assert.deepEqual(tilesSnapshot(out), tilesSnapshot(fresh));
});

test('verify: a square with other bytes than its entry stops the run, also with --accept-drop', () => {
  const list = comcatCatalogue();
  const out = tempDir('stats-tiles');
  const cache = tempDir('cache');
  runBuildOnCatalogue(list, out, '2026-03-01', cache);
  const verifyScript = fileURLToPath(new URL('./verify-stats.mjs', import.meta.url));
  const verify = () => spawnOnCatalogue(list, out, verifyScript, ['--window', '--accept-drop'], cache);
  const ok = verify();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /The hashes hold from stats\/index\.json to every area tile\./);

  const file = join(out, 'tiles5', `${readTilesIndex(out).tiles[0].id}.json`);
  writeFileSync(file, readFileSync(file, 'utf8').replace('somewhere', 'elsewhere'));
  const bad = verify();
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /⚠ accepted \(--accept-drop\): tile \S+: another sha256 than the index says/);
  assert.match(bad.stderr, /the hashes of the area tiles do not hold, nothing committed or pushed:\n {2}- tile \S+: another sha256/);
});

test('the size of the repository: tracked and new files count, ignored and removed ones do not; the limit is the last size that passes', () => {
  const root = mkdtempSync(join(tmpdir(), 'repository-size-'));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));
  git('init', '-q');
  for (const [name, size] of [['.gitignore', 0], ['tracked', 100], ['removed', 1000], ['Zürich "1"', 20]]) writeFileSync(join(root, name), 'x'.repeat(size));
  writeFileSync(join(root, '.gitignore'), 'ignored\n'); // 8 bytes
  git('add', '.');
  rmSync(join(root, 'removed'));
  writeFileSync(join(root, 'new'), 'xxx');
  writeFileSync(join(root, 'ignored'), 'x'.repeat(5000));
  assert.equal(repositoryBytes(root), 8 + 100 + 20 + 3);
  rmSync(root, { recursive: true });

  assert.equal(repositorySizeProblem(REPOSITORY_MAX_BYTES), null);
  assert.match(repositorySizeProblem(REPOSITORY_MAX_BYTES + 1), /jsDelivr does not serve a package over 150 MB/);
});

test('this repository is small enough for jsDelivr', () => {
  assert.equal(repositorySizeProblem(repositoryBytes()), null);
});

// The published tiles (skipped until a build has run).
test('published tiles: index, sizes, rows and totals', { skip: !existsSync(join(STATS_DIR, 'tiles5', 'index.json')) }, () => {
  const index = readTilesIndex(STATS_DIR);
  assert.equal(index.schemaVersion, TILES_SCHEMA_VERSION);
  assert.deepEqual([index.since, index.minMagnitude, index.eventType, index.tileDegrees], [TILES_SINCE, MIN_MAGNITUDE, EVENT_TYPE, TILE_DEGREES]);
  assert.equal(index.until, JSON.parse(readFileSync(STATS_INDEX, 'utf8')).until);
  const tiles = readTiles(STATS_DIR, { until: index.until });
  assert.ok(tiles, 'every listed file is there with its bytes and its count');
  for (const { id, bytes, sha256 } of index.tiles) {
    const content = readFileSync(join(STATS_DIR, 'tiles5', `${id}.json`));
    assert.deepEqual([content.length, sha256Of(content)], [bytes, sha256], id);
  }
  assert.equal(readdirSync(join(STATS_DIR, 'tiles5')).length, index.tiles.length + 1);
  assert.equal(rowCount(tiles), index.total);
  assert.deepEqual(rowProblems(tiles, { untilMs: Date.parse(index.until) }), []);
});

// The counts within 300 km of five places, measured on the cached ComCat pages at the 2026-10-17 cut-off: total, M 7+,
// M 5 to 6.9, M 4.5 to 4.9. Read through the tiles, as the app reads them. It needs the pages of a full build, which are
// not in git, so it skips without them; the tolerance is for ComCat's later revisions of the catalogue, and for a row's
// one decimal: an M6.95 to 6.99 is a 7.0 here, as ComCat shows it (one or two of a place's events). It skips in CI too:
// it holds the catalogue to a past day, and ComCat's revisions must not stop a monthly refresh.
const PLACES = [
  ['Mentawai', -3.03, 99.2, [1721, 8, 616, 1097]],
  ['Tokyo', 35.68, 139.69, [6153, 16, 1703, 4434]],
  ['off Tohoku', 38.3, 142.4, [7941, 42, 2312, 5587]],
  ['Istanbul', 41, 29, [369, 6, 179, 184]],
  ['Berlin', 52.5, 13.4, [82, 0, 9, 73]],
];

test('five places: the counts within 300 km by magnitude are reproduced from the cached pages', { skip: !!process.env.CI }, (t) => {
  const events = cachedEvents(TILES_SINCE, '2026-10-17T00:00:00Z');
  if (!events) return t.skip('the ComCat pages are not cached (npm run stats -- --full)');
  const tiles = buildTiles({ events, windowStartMs: Date.parse(SINCE) });
  for (const [name, lat, lon, expected] of PLACES) {
    const rows = rowsWithin(tiles, lat, lon, 300);
    const counts = [
      rows.length,
      rows.filter((r) => r[3] >= 7).length,
      rows.filter((r) => r[3] >= 5 && r[3] < 7).length,
      rows.filter((r) => r[3] < 5).length,
    ];
    t.diagnostic(`${name}: ${counts.join(', ')}`);
    counts.forEach((n, i) => {
      const allowed = Math.max(3, Math.round(expected[i] * 0.02));
      assert.ok(Math.abs(n - expected[i]) <= allowed, `${name} [${i}]: ${n}, expected ${expected[i]} ± ${allowed}`);
    });
  }
});
