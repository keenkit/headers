import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeState, applyProfile, setPaused, STATE_KEY } from '../../extension/lib/model.js';
import { buildRules } from '../../extension/lib/rules.js';
import { exportData, parseImport } from '../../extension/lib/io.js';
import { openStore } from '../../extension/lib/store.js';

const event = () => {
  const handlers = [];
  return { addListener: (fn) => handlers.push(fn), emit: (...args) => handlers.map((fn) => fn(...args)) };
};
const profile = (fields) => normalizeState({ profiles: [{
  id: 'a', num: 1, scopeMode: 'https', destinationOrigin: 'https://example.com:8443',
  requestHeaders: [{ id: 'r', name: 'X-Custom-Token', value: 'fixture' }],
  ...fields,
}] }).profiles[0];

test('Site grants outlive the reviewed scope: navigation never requests unused requesting sites', () => {
  const build = buildRules(profile({ resourceTypes: ['main_frame'], initiatorHosts: 'app.example.com' }));
  assert.deepEqual(build.origins, ['https://example.com:8443/*']);
  assert.equal(build.rules[0].condition.initiatorDomains, undefined);
});

test('Plaintext public traffic still accepts user-entered authentication data: public HTTP is blocked for arbitrary setter names', () => {
  for (const destinationOrigin of ['http://example.com', 'http://localhost.example.com', 'http://100.64.0.1']) {
    assert.equal(buildRules(profile({ scopeMode: 'http', destinationOrigin })).status, 'blocked');
  }
  for (const destinationOrigin of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://10.1.2.3:3000']) {
    const build = buildRules(profile({ scopeMode: 'http', destinationOrigin }));
    assert.equal(build.status, 'ok');
    assert.equal(build.plaintext, true);
  }
  const marked = profile({ scopeMode: 'hosts', destinationHosts: 'example.com', credentialValues: true });
  assert.equal(buildRules(marked).status, 'blocked');
  const broad = buildRules(profile({ scopeMode: 'all' }));
  assert.equal(broad.rules[0].condition.regexFilter, '^https://');
});

test('Export All can produce a backup the importer rejects: large ASCII and multibyte exports round-trip by byte size', () => {
  for (const char of ['a', 'é']) {
    const src = Array.from({ length: 3 }, (_, i) => profile({
      name: `Profile ${i}`,
      requestHeaders: Array.from({ length: 100 }, (_, j) => ({ name: `X-Token-${j}`, value: char.repeat(8192) })),
    }));
    const backup = exportData(src);
    const bytes = JSON.stringify(backup);
    assert.ok(Buffer.byteLength(bytes) > 2 * 1024 * 1024);
    const result = parseImport(bytes);
    assert.equal(result.ok, true);
    assert.deepEqual(exportData(result.profiles, { now: new Date(backup.exportedAt) }), backup);
  }
  const external = JSON.stringify([{ title: 'Legacy', headers: [{ name: 'X-Token', value: 'é'.repeat(1_100_000) }] }]);
  assert.equal(parseImport(external).error.code, 'import_too_large');
});

test('The export warning omits sensitive text outside header values: both export choices share the warning', () => {
  const dir = new URL('../../extension/', import.meta.url);
  const html = readFileSync(new URL('options.html', dir), 'utf8');
  const messages = JSON.parse(readFileSync(new URL('_locales/en/messages.json', dir), 'utf8'));
  assert.match(html, /data-i18n="exportWarning"[\s\S]+id="export-full"[\s\S]+id="export-redacted"/);
  assert.match(messages.exportWarning.message, /both.*profile names.*destinations.*filters/i);
  assert.match(messages.exportWarning.message, /check.*secrets.*sharing/i);
});

test('Status failures can strand Pause: subscription catches a revision change during the initial reads', async () => {
  const onChanged = event();
  const initial = normalizeState({ profiles: [profile({})], revision: 'old' });
  const paused = structuredClone(initial);
  setPaused(paused, true);
  const originalAdd = globalThis.addEventListener;
  globalThis.addEventListener = () => {};
  globalThis.chrome = {
    i18n: { getMessage: () => '' },
    storage: {
      onChanged,
      local: { get: async () => ({ state: initial }) },
      session: { get: async () => {
        onChanged.emit({ [STATE_KEY]: { newValue: paused } }, 'local');
        return { status: { mode: 'paused', revision: paused.revision } };
      } },
    },
  };
  try {
    const store = await openStore({});
    assert.equal(store.state.revision, paused.revision);
    assert.equal(store.status.revision, paused.revision);
  } finally {
    globalThis.addEventListener = originalAdd;
    delete globalThis.chrome;
  }
});

async function workerFixture({ paused = false, origins = ['https://example.com:8443/*'], profileFields = {} } = {}) {
  const state = normalizeState({ profiles: [profile(profileFields)] });
  applyProfile(state, state.profiles[0]);
  setPaused(state, paused);
  const onMessage = event();
  let granted = [...origins];
  let badge = paused ? '1' : 'OFF';
  let rules = paused ? [{ id: 1000 }] : [];
  let status;
  const fixture = { failStatus: false, failBadge: 0, installs: [], removed: [] };
  globalThis.chrome = {
    runtime: { id: 'fixture', onInstalled: event(), onStartup: event(), onMessage, onConnect: event() },
    storage: {
      onChanged: event(),
      local: { get: async () => ({ state }), set: async () => {} },
      session: { set: async (entry) => {
        if (fixture.failStatus) throw new Error('session write fixture');
        status = entry.status;
      } },
    },
    action: {
      getBadgeText: async () => badge,
      setBadgeText: async ({ text }) => {
        if (fixture.failBadge > 0) {
          fixture.failBadge -= 1;
          throw new Error('badge write fixture');
        }
        badge = text;
      },
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
      setTitle: async () => {},
    },
    permissions: {
      onAdded: event(), onRemoved: event(),
      getAll: async () => ({ origins: [...granted] }),
      remove: async ({ origins }) => {
        fixture.removed.push(...origins);
        granted = granted.filter((origin) => !origins.includes(origin));
        return true;
      },
      contains: async () => true,
    },
    declarativeNetRequest: {
      getDynamicRules: async () => structuredClone(rules),
      updateDynamicRules: async ({ addRules = [] }) => {
        if (addRules.length) fixture.installs.push({ badge, grants: [...granted] });
        rules = structuredClone(addRules);
      },
    },
    i18n: { getMessage: (key) => key },
  };
  fixture.start = () => import(`../../extension/background.js?fixture=${crypto.randomUUID()}`);
  fixture.retry = () => new Promise((resolve) => onMessage.emit({ type: 'retryRules' }, { id: 'fixture' }, resolve));
  fixture.status = () => status;
  fixture.badge = () => badge;
  fixture.rules = () => rules;
  return fixture;
}

test('Site grants outlive the reviewed scope: an all-sites grant is removed before exact rules install', async () => {
  const exact = 'https://example.com:8443/*';
  const obsolete = ['http://*/*', 'https://*/*', 'https://*.example.com/*'];
  const fixture = await workerFixture({ origins: [...obsolete, exact] });
  try {
    await fixture.start();
    await fixture.retry();
    assert.deepEqual(fixture.removed.sort(), obsolete.sort());
    assert.ok(fixture.installs.length);
    assert.ok(fixture.installs.every((install) => install.grants.length === 1 && install.grants[0] === exact));
  } finally {
    delete globalThis.chrome;
  }
});

test('Status failures can strand Pause: a failed session report reaches the retry caller independently of the badge', async () => {
  const fixture = await workerFixture({ paused: true });
  fixture.failStatus = true;
  try {
    await fixture.start();
    assert.equal((await fixture.retry()).ok, false);
    assert.equal(fixture.badge(), 'OFF');
    assert.deepEqual(fixture.rules(), []);
    fixture.failStatus = false;
    assert.equal((await fixture.retry()).ok, true);
    assert.equal(fixture.status().mode, 'paused');
  } finally {
    delete globalThis.chrome;
  }
});

test('Status failures can leave a false OFF badge: failed pending writes prevent Resume installation', async () => {
  const fixture = await workerFixture();
  fixture.failBadge = Infinity;
  try {
    await fixture.start();
    assert.equal((await fixture.retry()).ok, false);
    assert.deepEqual(fixture.installs, []);
    fixture.failBadge = 1;
    assert.equal((await fixture.retry()).ok, true);
    assert.ok(fixture.installs.length);
    assert.ok(fixture.installs.every((install) => install.badge === '…'));
    assert.equal(fixture.badge(), '1');
  } finally {
    delete globalThis.chrome;
  }
});
