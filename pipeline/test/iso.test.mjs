// Country codes (pipeline/lib/iso.mjs) and the writer that turns them into file names (pipeline/lib/util.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GEO_DIR, ISO_ALIAS } from '../../config.mjs';
import { assertIso3, canonIso, iso3FromAdmin0 } from '../lib/iso.mjs';
import { writeCollection } from '../lib/util.mjs';

const REFUSED = ['../../X', 'DE', 'DEU/..', 'DEU\0', 'D1U', 'constructor', '__proto__', 'A'.repeat(10_000)];

test('canonIso maps the aliases and accepts three letters in any case', () => {
  for (const [from, to] of Object.entries(ISO_ALIAS)) {
    assert.equal(canonIso(from), to);
    assert.equal(canonIso(from.toLowerCase()), to);
  }
  assert.equal(canonIso('deu'), 'DEU');
  assert.equal(canonIso(' DEU '), 'DEU');
  assert.equal(canonIso('XKX'), 'XKX');
});

test('canonIso gives null when there is no code', () => {
  for (const code of ['-99', '-1', -99, '', ' ', null, undefined]) assert.equal(canonIso(code), null, String(code));
});

test('canonIso refuses everything else', () => {
  for (const code of REFUSED) assert.throws(() => canonIso(code), /unexpected country code/, code.slice(0, 40));
});

test('iso3FromAdmin0 applies the same check to every property it reads', () => {
  for (const key of ['ADM0_A3', 'adm0_a3', 'ISO_A3', 'iso_a3', 'SOV_A3', 'sov_a3', 'GU_A3', 'gu_a3']) {
    assert.throws(() => iso3FromAdmin0({ [key]: '../../X' }), /unexpected country code/, key);
  }
  assert.equal(iso3FromAdmin0({ ADM0_A3: 'KOS' }), 'XKX');
  assert.equal(iso3FromAdmin0({ ADM0_A3: '-99' }), null);
});

test('assertIso3 rejects a name instead of converting it', () => {
  assert.equal(assertIso3('XKX'), 'XKX');
  for (const name of ['KOS', 'PSX', 'deu', ' DEU', '../X', '..', '-99', '', null, undefined, ...REFUSED]) {
    assert.throws(() => assertIso3(name), /not a canonical ISO3 code/, String(name).slice(0, 40));
  }
});

test('every published country code passes', () => {
  const names = readdirSync(join(GEO_DIR, 'adm0')).map((f) => f.replace(/\.geojson$/, ''));
  for (const level of [1, 2]) names.push(...readdirSync(join(GEO_DIR, `adm${level}`)));
  assert.ok(names.length > 255);
  for (const name of names) assert.equal(assertIso3(name), name);
});

test('writeCollection writes inside the level directory only', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'rt-write-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const norm = join(tmp, 'a', 'norm');

  writeCollection(norm, 0, 'DEU', []);
  assert.deepEqual(JSON.parse(readFileSync(join(norm, 'adm0', 'DEU.geojson'), 'utf8')), {
    type: 'FeatureCollection',
    features: [],
  });

  for (const iso of ['../../../X', '/X', '..', 'deu']) {
    assert.throws(() => writeCollection(norm, 0, iso, []), /not a canonical ISO3 code/, iso);
  }
  assert.equal(existsSync(join(tmp, 'X.geojson')), false);
  assert.deepEqual(readdirSync(join(norm, 'adm0')), ['DEU.geojson']);
});
