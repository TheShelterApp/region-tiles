// The committed lockfile: the minimum versions of packages that mapshaper brings in (the overrides in package.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../../config.mjs';

const { packages } = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));

// Every installed copy of a package, nested ones included.
const copies = (name) => Object.entries(packages)
  .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
  .map(([path, { version }]) => ({ path, version }));

const atLeast = (version, minimum) => version.localeCompare(minimum, 'en', { numeric: true }) >= 0;

const MINIMUM = {
  'adm-zip': '0.6.1',
  fflate: '0.8.3',
  '@ngageoint/geopackage': '4.2.10',
  'image-size': '2.0.3',
  'file-type': '21.3.1', // geopackage 4.2.10 no longer brings it in
  qs: '6.16.1',
};

for (const [name, minimum] of Object.entries(MINIMUM)) {
  test(`package-lock.json holds ${name} only at ${minimum} or later`, () => {
    for (const { path, version } of copies(name)) assert.ok(atLeast(version, minimum), `${path} is ${version}`);
  });
}
