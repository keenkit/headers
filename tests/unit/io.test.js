import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { exportData, exportFileName, parseImport, EXPORT_FORMAT, MAX_EXTERNAL_IMPORT_BYTES } from '../../extension/lib/io.js';
import { normalizeState } from '../../extension/lib/model.js';

const state = normalizeState({
  profiles: [{
    id: 'a', num: 1, name: 'Staging',
    requestHeaders: [{ id: 'r1', name: 'Authorization', value: 'Bearer demo' }, { id: 'r2', enabled: false, name: 'X-Off', value: '1' }],
    responseHeaders: [{ id: 'r3', name: 'X-Powered-By', operation: 'remove' }],
    filters: [],
    scopeMode: 'https', destinationOrigin: 'https://staging.example.com:8443',
    resourceTypes: ['main_frame', 'xmlhttprequest'],
  }],
});

describe('export', () => {
  test('uses the versioned format without internal ids', () => {
    const data = exportData(state.profiles, { now: new Date('2026-11-26T10:00:00Z') });
    assert.deepEqual(data, {
      format: 'keenkit-headers',
      version: 2,
      exportedAt: '2026-11-26T10:00:00.000Z',
      profiles: [{
        name: 'Staging',
        requestHeaders: [
          { enabled: true, name: 'Authorization', value: 'Bearer demo', operation: 'set' },
          { enabled: false, name: 'X-Off', value: '1', operation: 'set' },
        ],
        responseHeaders: [{ enabled: true, name: 'X-Powered-By', value: '', operation: 'remove' }],
        filters: [],
        scopeMode: 'https',
        destinationOrigin: 'https://staging.example.com:8443',
        destinationHosts: '',
        initiatorHosts: '',
        scopeErrors: [],
        resourceTypes: ['main_frame', 'xmlhttprequest'],
      }],
    });
    assert.equal(exportFileName(new Date(2026, 10, 6)), 'keenkit-headers-2026-11-06.json');
  });

  test('round-trips through import', () => {
    const text = JSON.stringify(exportData(state.profiles));
    const res = parseImport(text);
    assert.equal(res.ok, true);
    assert.equal(res.source, 'keenkit');
    assert.deepEqual(res.notes, []);
    const strip = (p) => JSON.parse(JSON.stringify(p, (k, v) => (k === 'id' || k === 'num' ? undefined : v)));
    assert.deepEqual(strip(res.profiles[0]), strip(state.profiles[0]));
  });
});

describe('import of other header tools', () => {
  const other = [
    {
      title: 'Local API',
      shortTitle: '1',
      backgroundColor: '#123456',
      headers: [
        { enabled: true, name: 'X-Api-Key', value: 'k1', comment: '' },
        { enabled: false, name: 'X-Debug', value: 1 },
        { enabled: true, name: '', value: 'orphan' },
        { enabled: true, name: 'X-Empty', value: '' },
      ],
      respHeaders: [{ enabled: true, name: 'Access-Control-Allow-Origin', value: '*' }],
      urlFilters: [{ enabled: true, urlRegex: '.*localhost:3000.*' }, { enabled: true, urlRegex: '' }],
    },
    { title: 'Second', headers: [{ name: 'X-B', value: 'b' }] },
  ];

  test('maps title, headers, respHeaders and urlFilters', () => {
    const res = parseImport(JSON.stringify(other), { idGen: (() => { let n = 0; return () => `i${++n}`; })() });
    assert.equal(res.ok, true);
    assert.equal(res.source, 'other');
    assert.equal(res.profiles.length, 2);
    const [p, q] = res.profiles;
    assert.equal(p.name, 'Local API');
    assert.deepEqual(p.requestHeaders.map(({ enabled, name, value, operation }) => [enabled, name, value, operation]), [
      [false, 'X-Api-Key', 'k1', 'set'], [false, 'X-Debug', '1', 'set'], [false, 'X-Empty', '', 'set'],
    ]);
    assert.deepEqual(p.responseHeaders.map((r) => [r.name, r.value]), [['Access-Control-Allow-Origin', '*']]);
    assert.deepEqual(p.filters.map(({ enabled, type, pattern }) => [enabled, type, pattern]), [[true, 'regexFilter', '.*localhost:3000.*'], [true, 'regexFilter', '']]);
    assert.equal(p.resourceTypes, null);
    assert.equal(q.name, 'Second');
    assert.equal(q.requestHeaders[0].enabled, false);
    const ids = res.profiles.flatMap((x) => [x.id, ...x.requestHeaders.map((r) => r.id), ...x.filters.map((f) => f.id)]);
    assert.equal(new Set(ids).size, ids.length);
  });

  test('reports what was skipped', () => {
    const res = parseImport(other);
    assert.deepEqual(res.notes, [
      { code: 'skipped_unnamed_rows', profile: 'Local API', count: 1, kind: 'request' },
      { code: 'empty_values', profile: 'Local API', count: 1 },
      { code: 'rows_switched_off', profile: 'Local API' },
      { code: 'rows_switched_off', profile: 'Second' },
    ]);
  });

  test('unsupported filters switch the rows off instead of widening the profile', () => {
    const res = parseImport([{
      title: 'Narrow',
      headers: [{ enabled: true, name: 'Authorization', value: 'secret' }],
      urlFilters: [],
      excludeUrlFilters: [{ enabled: true, urlRegex: '.*bank.*' }, { enabled: false, urlRegex: 'x' }],
      tabFilters: [],
    }]);
    assert.equal(res.ok, true);
    assert.equal(res.profiles[0].requestHeaders[0].enabled, false);
    assert.deepEqual(res.notes, [
      { code: 'skipped_feature', profile: 'Narrow', key: 'excludeUrlFilters', count: 1 },
      { code: 'rows_switched_off', profile: 'Narrow' },
    ]);
  });

  test('unrecognized active features are preserved as unresolved scope', () => {
    const res = parseImport({ title: 'Single', headers: [{ name: 'X', value: '1' }], redirects: [{ enabled: true, from: 'a', to: 'b' }] });
    assert.equal(res.profiles.length, 1);
    assert.equal(res.profiles[0].requestHeaders[0].enabled, false);
    assert.deepEqual(res.profiles[0].scopeErrors, ['redirects']);
  });

  test('a wrapper object with a profiles array and unnamed profiles', () => {
    const res = parseImport({ profiles: [{ headers: [{ name: 'X', value: '1' }] }, 'junk'] }, { defaultName: (n) => `Imported ${n}` });
    assert.equal(res.ok, true);
    assert.equal(res.profiles[0].name, 'Imported 1');
    assert.equal(res.notes[0].code, 'skipped_entries');
  });
});

describe('import errors and limits', () => {
  test('not JSON, unknown shapes, newer versions, empty lists and huge files', () => {
    assert.equal(parseImport('{nope').error.code, 'import_not_json');
    assert.equal(parseImport('"text"').error.code, 'import_unrecognized');
    assert.equal(parseImport({ hello: 1 }).error.code, 'import_unrecognized');
    assert.equal(parseImport({ format: EXPORT_FORMAT, version: 3, profiles: [] }).error.code, 'import_newer_version');
    assert.equal(parseImport({ format: EXPORT_FORMAT, version: 'one', profiles: [] }).error.code, 'import_unrecognized');
    assert.equal(parseImport({ format: EXPORT_FORMAT, version: 1, profiles: [] }).error.code, 'import_empty');
    assert.equal(parseImport([1, 2]).error.code, 'import_empty');
    assert.equal(parseImport('x'.repeat(MAX_EXTERNAL_IMPORT_BYTES + 1)).error.code, 'import_too_large');
  });

  test('a byte-order mark is accepted', () => {
    assert.equal(parseImport('﻿' + JSON.stringify([{ title: 'T', headers: [] }])).ok, true);
  });

  test('only as many profiles as there is room for', () => {
    const list = Array.from({ length: 5 }, (_, i) => ({ title: `P${i}`, headers: [] }));
    const res = parseImport(list, { room: 2 });
    assert.equal(res.profiles.length, 2);
    assert.deepEqual(res.notes, [{ code: 'truncated_profiles', max: 2, count: 3 }]);
  });

  test('own-format unnamed rows are skipped and malformed filters are preserved', () => {
    const res = parseImport({
      format: EXPORT_FORMAT, version: 1,
      profiles: [{ name: 'P', requestHeaders: [{ name: '' }, { name: 'X', value: '1' }], responseHeaders: [], filters: [{ pattern: '' }] }],
    });
    assert.equal(res.profiles[0].requestHeaders.length, 1);
    assert.deepEqual(res.notes, [
      { code: 'skipped_unnamed_rows', profile: 'P', count: 1, kind: 'request' },
      { code: 'rows_switched_off', profile: 'P' },
    ]);
  });
});


test('H2 native round-trip preserves unresolved scope and keeps credential rows off', () => {
  const [original] = state.profiles;
  for (const damage of [
    { filters: [{ enabled: true, type: 'urlFilter', pattern: '' }] },
    { filters: { enabled: true, pattern: '||api.example.com^' } },
    { resourceTypes: 'script' },
    { resourceTypes: ['main_frame', 'unsupported'] },
    { scopeMode: 'all', excludeHosts: { 'api.example.com': true } },
  ]) {
    const file = exportData([original]);
    Object.assign(file.profiles[0], damage);
    const [first] = parseImport(file).profiles;
    assert.ok(first.scopeErrors.length);
    assert.ok([...first.requestHeaders, ...first.responseHeaders].every((row) => !row.enabled));
    const [second] = parseImport(JSON.stringify(exportData([first]))).profiles;
    assert.deepEqual(second.scopeErrors, first.scopeErrors);
    assert.ok(second.requestHeaders.every((row) => !row.enabled));
  }
});

test('H2 third-party malformed scope fields and active omitted patterns block import', () => {
  for (const scope of [
    { urlFilters: { urlRegex: 'safe-host' } },
    { urlFilters: [null] },
    { urlFilters: [{ enabled: true }] },
    { urlFilters: [{ enabled: true, urlRegex: '' }] },
    { excludeUrlFilters: 'api.example.com' },
    { scope: { requestTypes: ['script'] } },
    { includeSubdomains: false },
    { allowedSites: [] },
  ]) {
    const result = parseImport({ title: 'Other', headers: [{ name: 'Authorization', value: 'secret' }], ...scope });
    const [profile] = result.profiles;
    assert.ok(profile.scopeErrors.length);
    assert.equal(profile.requestHeaders[0].enabled, false);
  }
});

test('H6 redacted export omits every header value and leaves value-setting rows disabled on reimport', () => {
  const full = exportData(state.profiles);
  const redacted = exportData(state.profiles, { redact: true });
  assert.match(JSON.stringify(full), /Bearer demo/);
  assert.doesNotMatch(JSON.stringify(redacted), /Bearer demo/);
  const [p] = parseImport(redacted).profiles;
  assert.ok(p.requestHeaders.every((row) => !row.enabled && row.value === ''));
  assert.equal(p.responseHeaders[0].operation, 'remove');
  assert.equal(p.responseHeaders[0].enabled, true);
});


test('H2 scoped exports use a new format version and legacy imports without scope switch rows off', () => {
  assert.equal(exportData(state.profiles).version, 2);
  const legacy = parseImport({ format: EXPORT_FORMAT, version: 1, profiles: [
    { name: 'Legacy', requestHeaders: [{ name: 'Authorization', value: 'fixture' }], filters: [] },
  ] });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.profiles[0].scopeMode, '');
  assert.equal(legacy.profiles[0].requestHeaders[0].enabled, false);
});


test('H2 a native round-trip keeps the full supported header list enabled within its scope', () => {
  const s = normalizeState({ profiles: [{
    scopeMode: 'hosts', destinationHosts: 'api.example.com',
    requestHeaders: Array.from({ length: 100 }, (_, i) => ({ name: `X-Header-${i}`, value: 'fixture' })),
  }] });
  const [p] = parseImport(exportData(s.profiles)).profiles;
  assert.deepEqual(p.scopeErrors, []);
  assert.equal(p.destinationHosts, 'api.example.com');
  assert.equal(p.requestHeaders.length, 100);
  assert.ok(p.requestHeaders.every((row) => row.enabled));
});
