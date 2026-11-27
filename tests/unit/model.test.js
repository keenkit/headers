import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeState, normalizeProfile, addProfile, addRow, addFilter, duplicateProfile, deleteProfile,
  moveProfile, addImportedProfiles, activeProfile, applyProfile, MODEL_LIMITS, SCHEMA_VERSION,
} from '../../extension/lib/model.js';
import { buildRules } from '../../extension/lib/rules.js';

const counter = () => { let n = 0; return () => `id${++n}`; };

describe('normalizeState', () => {
  test('missing or broken storage gives one empty profile', () => {
    for (const raw of [undefined, null, 42, 'x', [], { profiles: 'nope' }, { profiles: [null, 3] }]) {
      const s = normalizeState(raw, { idGen: counter() });
      assert.equal(s.schemaVersion, SCHEMA_VERSION);
      assert.equal(s.profiles.length, 1);
      assert.equal(s.profiles[0].name, 'Profile 1');
      assert.equal(s.profiles[0].num, 1);
      assert.equal(s.activeProfileId, null);
      assert.equal(s.paused, false);
    }
  });

  test('is idempotent', () => {
    const raw = {
      profiles: [
        { name: 'A', requestHeaders: [{ name: 'X', value: 1 }, 'junk'], filters: [{ pattern: '||a' }], resourceTypes: ['script', 'bogus'] },
        { id: 'dup', num: 5, name: 'B' },
        { id: 'dup', num: 5, name: 'C', responseHeaders: [{ id: 'dup', name: 'Y', operation: 'nope' }] },
      ],
      activeProfileId: 'missing',
      paused: 'yes',
    };
    const once = normalizeState(raw, { idGen: counter() });
    assert.deepEqual(normalizeState(once, { idGen: counter() }), once);
    assert.deepEqual(JSON.parse(JSON.stringify(once)), once, 'plain JSON');
  });

  test('repairs ids, numbers, operations and resource types', () => {
    const s = normalizeState({
      profiles: [
        { id: 'dup', num: 5, name: 'B' },
        { id: 'dup', num: 5, name: 'C', responseHeaders: [{ id: 'dup', name: 'Y', operation: 'nope', enabled: 0 }] },
        { name: 'D', resourceTypes: ['script', 'bogus', 'main_frame'] },
      ],
      paused: true,
    }, { idGen: counter() });
    const ids = [s.profiles.map((p) => p.id), s.profiles[1].responseHeaders.map((r) => r.id)].flat();
    assert.equal(new Set(ids).size, ids.length, 'ids unique across profiles and rows');
    assert.deepEqual(s.profiles.map((p) => p.num), [5, 1, 2]);
    assert.deepEqual(s.profiles[1].responseHeaders[0], { id: s.profiles[1].responseHeaders[0].id, enabled: true, name: 'Y', value: '', operation: 'set' });
    assert.deepEqual(s.profiles[2].resourceTypes, ['main_frame', 'script']);
    assert.equal(s.activeProfileId, null);
    assert.equal(s.paused, true);
  });

  test('H1 migration keeps legacy profiles as inactive drafts and caps list sizes', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ name: `R${i}`, value: 'v' }));
    const s = normalizeState({ profiles: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', requestHeaders: many }], activeProfileId: 'b' });
    assert.equal(activeProfile(s).id, 'a');
    assert.equal(s.appliedProfile, null);
    assert.equal(s.profiles[1].requestHeaders.length, MODEL_LIMITS.rowsPerList);
  });
});

describe('profile operations', () => {
  const base = () => normalizeState({ profiles: [{ id: 'a', num: 1, name: 'A', requestHeaders: [{ id: 'r1', name: 'X-A', value: '1' }], scopeMode: 'filtered', destinationHosts: 'a.example', filters: [{ id: 'f1', type: 'urlFilter', pattern: '||a.example^' }] }] });

  test('addProfile picks the lowest free number', () => {
    const s = base();
    const p = addProfile(s, { name: 'New', idGen: counter() });
    assert.equal(p.num, 2);
    assert.equal(s.profiles.length, 2);
    assert.equal(p.name, 'New');
    assert.deepEqual([p.requestHeaders, p.responseHeaders, p.filters, p.resourceTypes], [[], [], [], null]);
  });

  test('duplicateProfile copies content with new ids and a new number, right after the source', () => {
    const s = base();
    addProfile(s, { name: 'Other' });
    const copy = duplicateProfile(s, 'a', { name: 'A (copy)' });
    assert.deepEqual(s.profiles.map((p) => p.name), ['A', 'A (copy)', 'Other']);
    assert.notEqual(copy.id, 'a');
    assert.equal(copy.num, 3);
    assert.notEqual(copy.requestHeaders[0].id, 'r1');
    assert.equal(copy.requestHeaders[0].name, 'X-A');
    assert.equal(copy.filters[0].pattern, '||a.example^');
    copy.requestHeaders[0].value = 'changed';
    assert.equal(s.profiles[0].requestHeaders[0].value, '1', 'deep copy');
    const ids = buildRules(s.profiles[0]).rules.map((r) => r.id);
    assert.deepEqual(ids, [1001, 1501, 1500]);
    assert.deepEqual(buildRules(copy).rules.map((r) => r.id), [3001, 3501, 3500]);
  });

  test('H2 deleting the active profile leaves every other profile inactive', () => {
    const s = base();
    assert.equal(deleteProfile(s, 'a'), false);
    addProfile(s, { name: 'B' });
    applyProfile(s, s.profiles[0]);
    assert.equal(deleteProfile(s, 'a'), true);
    assert.equal(s.activeProfileId, null);
    assert.equal(s.appliedProfile, null);
    assert.equal(deleteProfile(s, 'nope'), false);
  });

  test('moveProfile reorders without changing rule ids', () => {
    const s = base();
    const b = addProfile(s, { name: 'B' });
    b.scopeMode = 'all';
    b.requestHeaders.push({ id: 'rb', enabled: true, name: 'X', value: '', operation: 'set' });
    const before = buildRules(b).rules.map((r) => r.id);
    assert.equal(moveProfile(s, b.id, -1), true);
    assert.deepEqual(s.profiles.map((p) => p.name), ['B', 'A']);
    assert.equal(moveProfile(s, b.id, -1), false);
    assert.deepEqual(buildRules(b).rules.map((r) => r.id), before);
  });

  test('addRow and addFilter create unique ids and respect the limits', () => {
    const s = base();
    const p = s.profiles[0];
    const r = addRow(s, p, 'response', { name: 'X-R', operation: 'remove' });
    assert.equal(p.responseHeaders[0], r);
    assert.equal(r.operation, 'remove');
    const f = addFilter(s, p, { type: 'regexFilter' });
    assert.equal(f.type, 'regexFilter');
    assert.equal(f.enabled, true);
    while (p.filters.length < MODEL_LIMITS.filters) addFilter(s, p);
    assert.equal(addFilter(s, p), null);
    const all = [...p.requestHeaders, ...p.responseHeaders, ...p.filters].map((x) => x.id);
    assert.equal(new Set(all).size, all.length);
  });

  test('addImportedProfiles gives fresh ids and numbers', () => {
    const s = base();
    const imported = [normalizeProfile({ id: 'a', num: 1, name: 'A', requestHeaders: [{ id: 'r1', name: 'X' }] })];
    const [p] = addImportedProfiles(s, imported);
    assert.notEqual(p.id, 'a');
    assert.notEqual(p.requestHeaders[0].id, 'r1');
    assert.equal(p.num, 2);
    assert.equal(s.profiles.length, 2);
  });
});


test('N-025 creating, importing and loading profiles has no fixed count cap', () => {
  const s = normalizeState();
  for (let i = 0; i < 100; i++) addProfile(s, { name: `Profile ${i + 2}` });
  assert.equal(s.profiles.length, 101);
  const added = addImportedProfiles(s, [normalizeProfile({ name: 'Imported profile' })]);
  assert.equal(added.length, 1);
  assert.equal(added[0].num, 102);
  assert.equal(normalizeState(s).profiles.length, 102);
});
