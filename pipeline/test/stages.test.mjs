// Runs the real stage scripts on a copy of the pipeline with small fixture inputs: config.mjs derives every path from
// its own location, so the copy reads and writes only inside its temporary directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NE_ADMIN0_SHA256, NE_ADMIN0_URL, ROOT } from '../../config.mjs';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'rt-stage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(ROOT, 'config.mjs'), join(root, 'config.mjs'));
  cpSync(join(ROOT, 'pipeline', 'lib'), join(root, 'pipeline', 'lib'), { recursive: true });
  for (const script of ['00-stage-sources.mjs', '01-normalize.mjs']) {
    cpSync(join(ROOT, 'pipeline', script), join(root, 'pipeline', script));
  }
  mkdirSync(join(root, 'src-data', 'adm2'), { recursive: true });
  return root;
}

const run = (root, script, nodeArgs = []) =>
  spawnSync(process.execPath, [...nodeArgs, join(root, 'pipeline', script)], { cwd: root, encoding: 'utf8' });

const square = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
const collection = (features) => JSON.stringify({ type: 'FeatureCollection', features });
const feature = (properties) => ({ type: 'Feature', properties, geometry: square });

function normalize(t, { adm0 = [], adm1 = [], adm2 = [] }) {
  const root = sandbox(t);
  writeFileSync(join(root, 'src-data', 'ne_admin0.json'), collection(adm0.map((code) => feature({ ADM0_A3: code }))));
  writeFileSync(join(root, 'src-data', 'ne_admin1.json'),
    collection(adm1.map((code, i) => feature({ adm0_a3: code, adm1_code: `C${i}`, name: `P${i}` }))));
  for (const name of adm2) {
    writeFileSync(join(root, 'src-data', 'adm2', `${name}.geojson`), collection([feature({ shapeName: 'D' })]));
  }
  return { root, result: run(root, '01-normalize.mjs') };
}

const geojsonFiles = (root) =>
  readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.geojson') && !f.startsWith('src-data')).sort();

test('normalize writes canonical names, and nothing for a row without a code', (t) => {
  const { root, result } = normalize(t, { adm0: ['KOS', '-99'], adm1: ['KOS', '-99', '-1'], adm2: ['XKX'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(geojsonFiles(root), [0, 1, 2].map((level) => join('.build', 'norm', `adm${level}`, 'XKX.geojson')));
});

test('normalize stops on an admin-0 or admin-1 code that is not three letters', (t) => {
  for (const input of [{ adm0: ['../../../OUTSIDE'] }, { adm1: ['../../../OUTSIDE'] }]) {
    const { root, result } = normalize(t, input);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unexpected country code/);
    assert.equal(existsSync(join(root, 'OUTSIDE.geojson')), false);
    assert.deepEqual(geojsonFiles(root), []);
  }
});

test('normalize stops on an ADM2 file name that is not a canonical ISO3', (t) => {
  for (const name of ['KOS', 'deu', 'DEU-old']) {
    const { root, result } = normalize(t, { adm0: ['DEU'], adm2: [name] });
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /not a canonical ISO3 code/);
    assert.deepEqual(geojsonFiles(root), []);
  }
});

// A stage sandbox with the NeoFeoda snapshot already present, so the stage has only admin-0 to handle.
function stageSandbox(t) {
  const root = sandbox(t);
  writeFileSync(join(root, 'src-data', 'ne_admin1.json'), collection([]));
  return root;
}

// Answers the download locally with `body`: no test touches the network.
function fakeFetch(root, body) {
  const file = join(root, 'fake-fetch.mjs');
  writeFileSync(file, `globalThis.fetch = async () => new Response(${JSON.stringify(body)});\n`);
  return ['--import', pathToFileURL(file).href];
}

test('the admin-0 source is pinned by commit and sha256', () => {
  assert.match(NE_ADMIN0_URL, /\/[0-9a-f]{40}\//);
  assert.match(NE_ADMIN0_SHA256, /^[0-9a-f]{64}$/);
});

test('stage refuses a download with another sha256 and writes nothing', (t) => {
  const root = stageSandbox(t);
  const result = run(root, '00-stage-sources.mjs', fakeFetch(root, collection([])));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sha256 is [0-9a-f]{64}/);
  assert.equal(existsSync(join(root, 'src-data', 'ne_admin0.json')), false);
});

test('stage refuses an admin-0 file that is already there with another sha256', (t) => {
  const root = stageSandbox(t);
  const file = join(root, 'src-data', 'ne_admin0.json');
  writeFileSync(file, collection([]));
  const result = run(root, '00-stage-sources.mjs', fakeFetch(root, 'unused'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sha256 is [0-9a-f]{64}/);
  assert.equal(readFileSync(file, 'utf8'), collection([]));
});

test('stage keeps the downloaded bytes when the sha256 matches', (t) => {
  const root = stageSandbox(t);
  const body = collection([]);
  const config = join(root, 'config.mjs');
  const sha = createHash('sha256').update(body).digest('hex');
  writeFileSync(config, readFileSync(config, 'utf8').replace(NE_ADMIN0_SHA256, sha));
  const fetch = fakeFetch(root, body);
  for (let pass = 0; pass < 2; pass++) { // download, then the file already present
    const result = run(root, '00-stage-sources.mjs', fetch);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(root, 'src-data', 'ne_admin0.json'), 'utf8'), body);
  }
});
