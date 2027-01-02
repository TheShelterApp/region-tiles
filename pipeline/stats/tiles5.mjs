// The area tiles (stats/tiles5/, README "Area tiles"): every earthquake of M4.5+ since 1936 in 5-degree squares, so the
// app can count and list all of them within 300 km of a place (SHLTR-189). A country file cannot answer that: it holds
// only the country's strongest and latest events. build-stats.mjs makes the files, verify-stats.mjs checks them.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  TILES_SCHEMA_VERSION, TILES_SINCE, TILE_DEGREES, TILES_DIR_NAME, MIN_MAGNITUDE, EVENT_TYPE, SOURCE,
  TILES_INDEX_MAX_BYTES, TILE_MAX_BYTES, COUNT_SLACK, TOTAL_DROP_TOLERANCE,
} from './config.mjs';
import { formatJSON, isoSeconds } from './aggregate.mjs';

/** The columns of a row, in order. */
export const TILE_COLUMNS = ['timeMs', 'lat', 'lon', 'mag', 'id', 'place'];

const SINCE_MS = Date.parse(TILES_SINCE);
const LAT_SQUARES = 180 / TILE_DEGREES;
const LON_SQUARES = 360 / TILE_DEGREES;
const FILE_NAME = /^-?\d+_-?\d+\.json$/;

// ---- Squares ------------------------------------------------------------------------------------------------------

const latIndexOf = (lat) => Math.min(Math.floor(lat / TILE_DEGREES), LAT_SQUARES / 2 - 1); // 90 N has no row of its own

/** A longitude index brought into [-36, 35]: the squares go round the antimeridian. */
export const wrapLonIndex = (i) => ((((i + LON_SQUARES / 2) % LON_SQUARES) + LON_SQUARES) % LON_SQUARES) - LON_SQUARES / 2;

/** The square that contains a point, by floor(): `<latIndex>_<lonIndex>`, the file's name. */
export const tileName = (lat, lon) => `${latIndexOf(lat)}_${wrapLonIndex(Math.floor(lon / TILE_DEGREES))}`;

// ---- Reading a circle (the reference of what the app does) --------------------------------------------------------

const EARTH_RADIUS_KM = 6371;
const rad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance in km (haversine). */
export function distanceKm(lat1, lon1, lat2, lon2) {
  const h = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The names of every square a circle touches, across the antimeridian and round a pole. Some may have no file. */
export function tilesForCircle(lat, lon, radiusKm) {
  const angle = radiusKm / EARTH_RADIUS_KM;
  const dLat = (angle * 180) / Math.PI;
  // A circle that holds a pole touches every longitude; else its widest point is asin(sin r / cos lat) away.
  const dLon = Math.abs(lat) + dLat >= 90 ? 180 : (Math.asin(Math.sin(angle) / Math.cos(rad(lat))) * 180) / Math.PI;
  const names = new Set();
  for (let y = Math.floor(Math.max(-90, lat - dLat) / TILE_DEGREES); y <= latIndexOf(Math.min(90, lat + dLat)); y++) {
    for (let x = Math.floor((lon - dLon) / TILE_DEGREES); x <= Math.floor((lon + dLon) / TILE_DEGREES); x++) {
      names.add(`${y}_${wrapLonIndex(x)}`);
    }
  }
  return [...names];
}

/** The rows within `radiusKm` of a point. `tiles`: Map square name -> rows. */
export function rowsWithin(tiles, lat, lon, radiusKm) {
  return tilesForCircle(lat, lon, radiusKm)
    .flatMap((name) => tiles.get(name) ?? [])
    .filter((row) => distanceKm(lat, lon, row[1], row[2]) <= radiusKm);
}

// ---- Building -----------------------------------------------------------------------------------------------------

/**
 * Whether an event has a row: since 1936, and M4.5 or more by its preferred magnitude. ComCat's `minmagnitude` also
 * answers with an event whose preferred magnitude is lower (nc21364840, M3.38), which the app's "M 4.5 and stronger"
 * must not count.
 */
export const inTiles = (e) => e.timeMs >= SINCE_MS && e.mag1 >= MIN_MAGNITUDE;

/** One event (comcat.mjs `toEvent`) as a row. */
export const tileRow = (e) => [e.timeMs, e.lat, e.lon, e.mag1, e.id, e.place];

const rowOrder = (a, b) => a[0] - b[0] || (a[4] < b[4] ? -1 : a[4] > b[4] ? 1 : 0);

/**
 * The squares as a Map name -> rows sorted by time. `events`: the download of the run's window [windowStart, until).
 * `previous` (null on a full run): the previous squares, which supply every row before the window. A square holds all
 * of its events, not the top of a list, so this increment equals a full run, apart from ComCat's revisions of older
 * events. An event whose revised time moved it into the window is taken from the window alone.
 */
export function buildTiles({ events, previous = null, windowStartMs }) {
  // Every id of the window, not only those with a row: an event revised below the floor loses its old row too.
  const ids = new Set(events.map((e) => e.id));
  const rows = events.filter(inTiles).map(tileRow);
  for (const list of previous?.values() ?? []) {
    for (const row of list) if (row[0] < windowStartMs && !ids.has(row[4])) rows.push(row);
  }
  rows.sort(rowOrder);
  const tiles = new Map();
  for (const row of rows) {
    const name = tileName(row[1], row[2]);
    if (!tiles.has(name)) tiles.set(name, []);
    tiles.get(name).push(row);
  }
  return tiles;
}

export const rowCount = (tiles) => [...tiles.values()].reduce((sum, rows) => sum + rows.length, 0);

// ---- Plausibility -------------------------------------------------------------------------------------------------

/** What is wrong with a row of the square `name`, or null. */
export function rowProblem(row, name, { untilMs }) {
  if (!Array.isArray(row) || row.length !== TILE_COLUMNS.length) return `not ${TILE_COLUMNS.length} columns`;
  const [timeMs, lat, lon, mag, id, place] = row;
  if (!Number.isInteger(timeMs) || timeMs < SINCE_MS || timeMs >= untilMs) return `time ${timeMs} outside [${TILES_SINCE}, cut-off)`;
  if (!(Number.isFinite(lat) && Math.abs(lat) <= 90)) return `latitude ${lat}`;
  if (!(Number.isFinite(lon) && Math.abs(lon) <= 180)) return `longitude ${lon}`;
  if (!(Number.isFinite(mag) && mag >= MIN_MAGNITUDE && mag <= 10 && Math.round(mag * 10) / 10 === mag)) return `magnitude ${mag}`;
  if (typeof id !== 'string' || !id) return 'no ComCat id';
  if (typeof place !== 'string') return 'no place string';
  if (tileName(lat, lon) !== name) return `belongs to the square ${tileName(lat, lon)}`;
  return null;
}

/** Every row of every square, and the order within a square: the problems (the first few), empty when all pass. */
export function rowProblems(tiles, { untilMs }) {
  const problems = [];
  let bad = 0;
  const report = (text) => { if (++bad <= 5) problems.push(text); };
  for (const [name, rows] of tiles) {
    rows.forEach((row, i) => {
      const problem = rowProblem(row, name, { untilMs });
      if (problem) report(`tile ${name} row ${i} (${row?.[4]}): ${problem}`);
      else if (i && rows[i - 1][0] > row[0]) report(`tile ${name} row ${i} (${row[4]}): not sorted by time`);
    });
  }
  if (bad > problems.length) problems.push(`… ${bad - problems.length} more row(s) of the tiles fail`);
  return problems;
}

/**
 * Before any write: the squares against the run's own histograms and against the published squares. `histogramTotal`:
 * the events since 1936 the country and open-ocean histograms hold (COUNT_SLACK apart at most: ComCat can move an
 * event's time across the window start between two runs). `previousTotal`: the published tiles/index.json total, or
 * null.
 */
export function tileCountProblems({ total, histogramTotal, previousTotal }) {
  const problems = [];
  if (Math.abs(total - histogramTotal) > COUNT_SLACK) {
    problems.push(`the tiles hold ${total} events, the histograms since ${TILES_SINCE.slice(0, 4)} count ${histogramTotal}`);
  }
  const allowed = previousTotal === null ? 0 : Math.floor(previousTotal * TOTAL_DROP_TOLERANCE);
  if (previousTotal !== null && total < previousTotal - allowed) {
    problems.push(`the tiles' total drops from ${previousTotal} to ${total} (at most ${allowed} allowed)`);
  }
  return problems;
}

// ---- Files --------------------------------------------------------------------------------------------------------

/** A square's file: one row per line. It carries no cut-off, so a square without new events keeps its bytes. */
export const tileText = (name, rows) =>
  `{"schemaVersion":${TILES_SCHEMA_VERSION},"id":"${name}","rows":[\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`;

const byPosition = (a, b) => {
  const [ay, ax] = a.split('_').map(Number);
  const [by, bx] = b.split('_').map(Number);
  return ay - by || ax - bx;
};

/** The index document. `files`: [{id, count}], and the size and hash of each once the files are there (withTileEntries). */
export const tilesIndex = (files, { untilMs }) => ({
  schemaVersion: TILES_SCHEMA_VERSION,
  since: TILES_SINCE,
  until: isoSeconds(untilMs),
  firstYear: new Date(SINCE_MS).getUTCFullYear(),
  minMagnitude: MIN_MAGNITUDE,
  eventType: EVENT_TYPE,
  tileDegrees: TILE_DEGREES,
  columns: TILE_COLUMNS,
  source: SOURCE.name,
  attribution: SOURCE.attribution,
  files: '{latIndex}_{lonIndex}.json',
  total: files.reduce((sum, f) => sum + f.count, 0),
  tiles: files,
});

function writeAtomic(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The size and the hash of a square's file as it is on the disk, as its entry in the index gives them. */
export function tileFileEntry(dir, id) {
  const bytes = readFileSync(join(dir, `${id}.json`));
  return { bytes: bytes.length, sha256: sha256Of(bytes) };
}

/** `index` with `bytes` and `sha256` of every listed square from its file in `dir`. A square without a file is an error. */
export const withTileEntries = (index, dir) => ({
  ...index, tiles: index.tiles.map(({ id, count }) => ({ id, count, ...tileFileEntry(dir, id) })),
});

const writeTilesIndex = (dir, index) => writeAtomic(join(dir, 'index.json'), `${formatJSON(index)}\n`);

/**
 * Writes every square into `<statsDir>/tiles5`, removes the squares that hold nothing now, and writes the index last,
 * over the files as they are on the disk.
 */
export function writeTiles(statsDir, tiles, { untilMs }) {
  const dir = join(statsDir, TILES_DIR_NAME);
  mkdirSync(dir, { recursive: true });
  const ids = [...tiles.keys()].sort(byPosition);
  for (const id of ids) writeAtomic(join(dir, `${id}.json`), tileText(id, tiles.get(id)));
  for (const f of readdirSync(dir)) {
    if (FILE_NAME.test(f) && !tiles.has(f.slice(0, -'.json'.length))) rmSync(join(dir, f));
  }
  const index = withTileEntries(tilesIndex(ids.map((id) => ({ id, count: tiles.get(id).length })), { untilMs }), dir);
  writeTilesIndex(dir, index);
  return index;
}

/** The published tiles5/index.json, or null when there is none yet. */
export function readTilesIndex(statsDir) {
  const file = join(statsDir, TILES_DIR_NAME, 'index.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

/**
 * The published squares (Map name -> rows) an increment can build on: of this format, written up to the same cut-off
 * as the country files (`until`), each file there with the bytes and the rows the index names. Else null, and the run
 * is a full one.
 */
export function readTiles(statsDir, { until }) {
  const index = readTilesIndex(statsDir);
  if (!index || index.schemaVersion !== TILES_SCHEMA_VERSION || index.since !== TILES_SINCE || index.until !== until
    || index.minMagnitude !== MIN_MAGNITUDE || index.eventType !== EVENT_TYPE || index.tileDegrees !== TILE_DEGREES) {
    return null;
  }
  const tiles = new Map();
  for (const { id, count, bytes, sha256 } of index.tiles) {
    const file = join(statsDir, TILES_DIR_NAME, `${id}.json`);
    if (!existsSync(file)) return null;
    const content = readFileSync(file);
    if (content.length !== bytes || sha256Of(content) !== sha256) return null;
    const { rows } = JSON.parse(content.toString('utf8'));
    if (rows.length !== count) return null;
    tiles.set(id, rows);
  }
  return tiles;
}

// ---- The chain: stats/index.json -> tiles5/index.json -> the squares ----------------------------------------------

/** What stats/index.json says of the tiles: the hash and the size of tiles5/index.json, or null without tiles. */
export function tilesPointer(statsDir) {
  const file = join(statsDir, TILES_DIR_NAME, 'index.json');
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  return { sha256: sha256Of(bytes), bytes: bytes.length };
}

/** Writes tiles5/index.json again with the entries of the squares as they are; null without tiles. */
export function rewriteTileEntries(statsDir) {
  const published = readTilesIndex(statsDir);
  if (!published) return null;
  const dir = join(statsDir, TILES_DIR_NAME);
  const index = withTileEntries(published, dir);
  writeTilesIndex(dir, index);
  return index;
}

/** Where a hash or a size on the way from stats/index.json to a square does not hold, or a file is too large for the app. */
export function chainProblems(statsDir) {
  const problems = [];
  const differs = (name, actual, entry) => {
    if (actual.bytes !== entry.bytes) problems.push(`${name}: ${actual.bytes} bytes, its entry says ${entry.bytes}`);
    else if (actual.sha256 !== entry.sha256) problems.push(`${name}: another sha256 than its entry`);
  };
  const tooLarge = (name, bytes, max) => {
    if (bytes > max) problems.push(`${name}: ${bytes} bytes, the app takes at most ${max}`);
  };

  const pointer = tilesPointer(statsDir);
  const indexFile = join(statsDir, 'index.json');
  const named = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')).tiles5 : undefined;
  if (pointer && !named) problems.push('stats/index.json does not name tiles5/index.json');
  else if (!pointer && named) problems.push('stats/index.json names tiles5/index.json, but there is none');
  else if (pointer) differs('tiles5/index.json', pointer, named);
  if (pointer) tooLarge('tiles5/index.json', pointer.bytes, TILES_INDEX_MAX_BYTES);

  const dir = join(statsDir, TILES_DIR_NAME);
  const files = new Set(existsSync(dir) ? readdirSync(dir).filter((f) => f !== 'index.json') : []);
  for (const entry of readTilesIndex(statsDir)?.tiles ?? []) {
    if (!files.delete(`${entry.id}.json`)) { problems.push(`tile ${entry.id}: listed, but there is no file`); continue; }
    const actual = tileFileEntry(dir, entry.id);
    differs(`tile ${entry.id}`, actual, entry);
    tooLarge(`tile ${entry.id}`, actual.bytes, TILE_MAX_BYTES);
  }
  for (const f of files) problems.push(`tiles5/${f}: the index does not list it`);
  return problems;
}
