// The workflow files: every action is pinned by commit, and the place-names CI runs for the shared code it builds with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../../config.mjs';

const DIR = join(ROOT, '.github', 'workflows');
const read = (name) => readFileSync(join(DIR, name), 'utf8');

test('every action is pinned by a full commit sha with its version, the same one in every file', () => {
  const pins = new Map();
  for (const name of readdirSync(DIR)) {
    for (const line of read(name).split('\n')) {
      const uses = /^\s*(?:- )?uses:\s*(.+)$/.exec(line)?.[1];
      if (!uses) continue;
      const pin = /^([\w.-]+\/[\w./-]+)@([0-9a-f]{40}) # v\d+\.\d+\.\d+$/.exec(uses);
      assert.ok(pin, `${name}: ${uses}`);
      const [, action, sha] = pin;
      assert.equal(sha, pins.get(action) ?? sha, `${name}: ${action} is pinned differently elsewhere`);
      pins.set(action, sha);
    }
  }
  assert.ok(pins.size >= 3);
});

test('places-ci runs on a change to pipeline/lib or config.mjs, on pull requests and on main', () => {
  const text = read('places-ci.yml');
  for (const path of ["- 'pipeline/lib/**'", "- 'config.mjs'"]) {
    assert.equal(text.split(path).length - 1, 2, path);
  }
});
