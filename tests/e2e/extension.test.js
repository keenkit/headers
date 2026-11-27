// One headless Chrome instance with loopback-only HTTP(S) echoes.
import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  EXTENSION_DIR, useLocalTmp, cleanTmp, startEchoServer, launchWithExtension, waitFor, fetchEcho, watchErrors,
} from '../support/harness.js';
import { normalizeState } from '../../extension/lib/model.js';
import { APPEND_REQUEST_HEADERS } from '../../extension/lib/rules.js';
import { openToolbarPopup } from '../support/toolbar.js';

const DEST = 'api.headers.test';
const APP = 'app.headers.test';
const OUTSIDE = 'outside.headers.test';
const LOCAL = '127.0.0.1';
const INERT = 'x-keenkit-test';
const WEB_ORIGINS = ['http://*/*', 'https://*/*'];
const DEST_ORIGINS = [`https://*.${DEST}/*`];
const APP_ORIGINS = [`http://*.${APP}/*`, `https://*.${APP}/*`];
const args = ['--host-resolver-rules=MAP *.test 127.0.0.1', '--ignore-certificate-errors',
  '--no-proxy-server', '--hide-scrollbars'];

describe('Headless Chrome with KeenKit Headers', { timeout: 150_000 }, () => {
  let http;
  let tls;
  let altTls;
  let browser;
  let options;
  let popup;
  let web;
  let probe;
  let extensionSettings;
  let denyNextRequest = false;
  const permissionRequests = [];
  const errors = [];

  function origin(host, server = http) {
    return new URL(server.origin).protocol + '//' + host + ':' + server.port;
  }
  const requestRow = (i) => options.locator('#request-rows li').nth(i);
  const responseRow = (i) => options.locator('#response-rows li').nth(i);
  const filterRow = (i) => options.locator('#filter-rows li').nth(i);
  const dynamicRules = () => probe.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  const status = () => probe.evaluate(async () => (await chrome.storage.session.get('status')).status);
  const badge = () => probe.evaluate(() => chrome.action.getBadgeText({}));
  const savedState = () => probe.evaluate(async () => (await chrome.storage.local.get('state')).state);
  const grants = () => probe.evaluate(async () => (await chrome.permissions.getAll()).origins.sort());
  const waitMode = (mode) => waitFor(status, (s) => s?.mode === mode, { message: `worker status ${mode}` });
  const waitBadge = (value) => waitFor(badge, (b) => b === value, { message: `badge ${value}` });

  async function addHeader(name, value, operation = 'set', direction = 'request') {
    await options.click(`#add-${direction}`);
    const row = options.locator(`#${direction}-rows li`).last();
    assert.equal(await row.locator('.row-name').evaluate((el) => el === document.activeElement), true);
    await row.locator('.row-name').fill(name);
    await row.locator('.row-op').selectOption(operation);
    if (operation !== 'remove') await row.locator('.row-value').fill(value);
    return row;
  }

  async function addFilter(pattern, type = 'urlFilter') {
    await options.click('#add-filter');
    const filter = options.locator('#filter-rows li').last();
    await filter.locator('.filter-type').selectOption(type);
    await filter.locator('.filter-pattern').fill(pattern);
  }

  // chrome://extensions uses these Chrome APIs to change real runtime host access.
  function changeHostAccess(method, ...args) {
    return extensionSettings.evaluate(({ method, args }) => new Promise((resolve, reject) => {
      chrome.developerPrivate[method](...args, () => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      });
    }), { method, args });
  }

  async function revokeAll() {
    for (const origin of await grants()) {
      if ((await grants()).includes(origin)) await changeHostAccess('removeHostPermission', browser.extensionId, origin);
    }
  }

  function expectPermissionRequest(origins) {
    assert.deepEqual(permissionRequests.splice(0), [{ origins }]);
  }

  async function review() {
    await options.bringToFront();
    await options.click('#activate');
    await options.locator('#review-dialog[open]').waitFor();
  }

  async function apply({ acknowledge = false } = {}) {
    await review();
    if (acknowledge) await options.check('#review-acknowledge');
    await options.click('#apply-reviewed');
    await options.locator('#review-dialog[open]').waitFor({ state: 'hidden', timeout: 5000 });
    const revision = (await savedState()).revision;
    await waitFor(status, (s) => s?.revision === revision && s.mode === 'active', { message: `active revision ${revision}` });
  }

  async function selectRequestTypes(...types) {
    await options.check('#types-some');
    for (const box of await options.locator('#types-grid input').all()) {
      const type = (await box.getAttribute('data-key')).slice(5);
      await box.setChecked(types.includes(type));
    }
  }

  async function navigate(host, pathname, server = tls) {
    const result = await web.goto(origin(host, server) + pathname);
    return (await result.json()).headers;
  }

  async function echo(from, target, pathname = '/echo', server = tls, headers = {}) {
    await web.goto(origin(from, server) + '/page');
    return fetchEcho(web, origin(target, server) + pathname, headers);
  }

  async function importText(value) {
    if (!await options.locator('.paste').evaluate((el) => el.open)) await options.click('.paste summary');
    await options.fill('#import-text', JSON.stringify(value));
    await options.click('#import-paste');
    await waitFor(() => options.locator('#import-text').inputValue(), (text) => !text, { message: 'import saved' });
  }

  before(async () => {
    useLocalTmp();
    http = await startEchoServer();
    tls = await startEchoServer({ tls: true });
    altTls = await startEchoServer({ tls: true });
    browser = await launchWithExtension(EXTENSION_DIR, 'optional-site-access', { args });
    browser.context.setDefaultTimeout(7500);
    probe = await browser.context.newPage();
    popup = await browser.context.newPage();
    options = await browser.context.newPage();
    web = await browser.context.newPage();
    extensionSettings = await browser.context.newPage();
    await extensionSettings.goto('chrome://extensions/');
    await options.exposeFunction('requestTestSiteAccess', async (request) => {
      permissionRequests.push(request);
      if (denyNextRequest) {
        denyNextRequest = false;
        return false;
      }
      // Pre-approve via Chrome's extension settings. The native API still
      // creates real optional grants, with its modal suppressed by approval.
      for (const origin of request.origins) {
        await changeHostAccess('addHostPermission', browser.extensionId, origin);
      }
      return true;
    });
    await options.addInitScript(() => {
      if (location.protocol === 'chrome-extension:') {
        const request = chrome.permissions.request.bind(chrome.permissions);
        chrome.permissions.request = async (permissions) => await globalThis.requestTestSiteAccess(permissions)
          && request(permissions);
      }
    });
    watchErrors(popup, errors);
    watchErrors(options, errors);
    await probe.goto(browser.url('popup.html'));
    await popup.goto(browser.url('popup.html'));
    await options.goto(browser.url('options.html'));
    await waitFor(savedState, (s) => s?.profiles.length === 1, { message: 'initialized state' });
  });

  beforeEach(() => {
    permissionRequests.length = 0;
    denyNextRequest = false;
  });

  after(async () => {
    await browser?.context.close();
    await Promise.all([http?.close(), tls?.close(), altTls?.close()]);
    cleanTmp();
  });

  test('H4 denied and allowed scoped requests, cross-origin initiators and revocation', async () => {
    assert.deepEqual(await grants(), []);
    assert.deepEqual(await dynamicRules(), []);

    await addHeader('X-KeenKit-Test', 'scoped');
    await options.selectOption('#scope-mode', 'hosts');
    await options.fill('#destination-hosts', DEST);
    await review();
    assert.match(await options.locator('#review-details').innerText(), /api\.headers\.test/);
    assert.deepEqual(permissionRequests, []);
    denyNextRequest = true;
    await options.click('#apply-reviewed');
    await options.waitForSelector('#review-error:not([hidden])');
    expectPermissionRequest(DEST_ORIGINS);
    assert.match(await options.locator('#review-error').innerText(), /declined/);
    assert.equal((await savedState()).appliedProfile, null);
    assert.deepEqual(await dynamicRules(), []);
    assert.deepEqual(await grants(), []);
    assert.equal((await echo(DEST, DEST)).request[INERT], undefined);
    await options.click('#review-cancel');

    await apply();
    expectPermissionRequest(DEST_ORIGINS);
    assert.deepEqual(await grants(), DEST_ORIGINS);
    assert.equal((await echo(DEST, DEST)).request[INERT], 'scoped');
    assert.equal((await echo(APP, DEST)).request[INERT], undefined);
    assert.equal((await echo(DEST, OUTSIDE)).request[INERT], undefined);
    assert.equal((await navigate(DEST, '/main/echo'))[INERT], 'scoped');

    await options.fill('#initiator-hosts', APP);
    await apply();
    const combined = [...DEST_ORIGINS, ...APP_ORIGINS];
    expectPermissionRequest(combined);
    assert.deepEqual(await grants(), [...combined].sort());
    assert.equal((await echo(APP, DEST)).request[INERT], 'scoped');
    assert.equal((await echo(OUTSIDE, DEST)).request[INERT], undefined);
    assert.equal((await echo(DEST, APP)).request[INERT], undefined);

    const [pattern] = APP_ORIGINS;
    await changeHostAccess('removeHostPermission', browser.extensionId, pattern);
    assert.deepEqual(await grants(), combined.filter((origin) => origin !== pattern).sort());
    await waitMode('no_access');
    await waitBadge('OFF');
    assert.deepEqual(await dynamicRules(), []);
    assert.equal((await echo(APP, DEST)).request[INERT], undefined);
    await options.bringToFront();
    await options.click('#access-button');
    await waitMode('active');
    expectPermissionRequest(combined);
    assert.equal((await echo(APP, DEST)).request[INERT], 'scoped');
  });

  test('H1 Chrome enforces the domain boundary and exact HTTPS credential destination', async () => {
    await options.selectOption('#scope-mode', 'filtered');
    await options.fill('#destination-hosts', `${DEST} ${DEST}.outside.test`);
    await addFilter(`||${DEST}`);
    assert.match(await filterRow(0).locator('.item-msg').innerText(), /hostname boundary/);
    assert.equal(await options.locator('#activate').isDisabled(), true);
    await filterRow(0).locator('.filter-pattern').fill(`||${DEST}^`);
    await apply();
    expectPermissionRequest([
      ...DEST_ORIGINS, `https://*.${DEST}.outside.test/*`, ...APP_ORIGINS,
    ]);
    assert.equal((await echo(DEST, DEST)).request[INERT], 'scoped');
    assert.equal((await echo(`sub.${DEST}`, `sub.${DEST}`)).request[INERT], 'scoped');
    assert.equal((await echo(DEST, `${DEST}.outside.test`)).request[INERT], undefined);

    await options.click('#new-profile');
    await options.fill('#profile-name', 'HTTPS credentials');
    await addHeader('Authorization', 'Bearer fixture');
    await addHeader('Cookie', 'fixture=only-test');
    await addHeader('X-API-Key', 'fixture-key');
    await options.selectOption('#scope-mode', 'all');
    assert.match(await options.locator('#profile-issues').innerText(), /exact HTTPS destination/);
    assert.equal(await options.locator('#activate').isDisabled(), true);
    await options.selectOption('#scope-mode', 'https');
    await options.fill('#destination-origin', origin(DEST, tls));
    await apply();
    const exact = [`${origin(DEST, tls)}/*`];
    assert.deepEqual(permissionRequests.splice(0), [{ origins: exact }, { origins: exact }]);
    assert.deepEqual(await grants(), exact);
    const check = (headers, isTarget) => {
      assert.equal(headers.authorization, isTarget ? 'Bearer fixture' : undefined);
      assert.equal(headers.cookie, isTarget ? 'fixture=only-test' : undefined);
      assert.equal(headers['x-api-key'], isTarget ? 'fixture-key' : undefined);
    };
    check((await echo(DEST, DEST, '/echo', tls)).request, true);
    check(await navigate(DEST, '/main/echo', tls), true);
    check((await echo(DEST, `sub.${DEST}`, '/echo', tls)).request, false);
    check((await echo(DEST, `${DEST}.outside.test`, '/echo', tls)).request, false);
    check((await echo(DEST, DEST, '/echo', altTls)).request, false);
    check((await echo(DEST, DEST, '/echo', http)).request, false);
    for (const other of [origin(OUTSIDE, tls), origin(DEST, altTls), origin(DEST)]) {
      const next = encodeURIComponent(other + '/echo');
      if (other.startsWith('https://')) {
        check((await echo(DEST, DEST, '/redirect?to=' + next, tls)).request, false);
      }
      check(await navigate(DEST, '/redirect?to=' + next, tls), false);
    }
  });

  test('H3 edits and final filter removal stay drafts until explicit review and Apply', async () => {
    await options.locator('#profile-list button').first().click();
    await options.fill('#destination-hosts', DEST);
    await filterRow(0).locator('.filter-pattern').fill('/selected/');
    await options.fill('#initiator-hosts', '');
    await selectRequestTypes('xmlhttprequest');
    assert.deepEqual(permissionRequests, []);
    await apply();
    expectPermissionRequest(DEST_ORIGINS);
    assert.equal((await echo(DEST, DEST, '/selected/echo')).request[INERT], 'scoped');
    assert.equal((await navigate(DEST, '/selected/echo'))[INERT], undefined);

    const revision = (await savedState()).revision;
    await requestRow(0).locator('.row-value').fill('partial');
    await filterRow(0).locator('.filter-pattern').fill('/sel');
    await waitFor(savedState, (s) => s.profiles[0].requestHeaders[0].value === 'partial', { message: 'saved draft' });
    assert.equal((await savedState()).revision, revision);
    assert.equal((await echo(DEST, DEST, '/selected/echo')).request[INERT], 'scoped');
    assert.equal((await echo(DEST, DEST, '/selectively/echo')).request[INERT], undefined);

    await filterRow(0).locator('.item-enabled').uncheck();
    assert.equal(await options.locator('#activate').isDisabled(), true);
    await filterRow(0).locator('.item-delete').click();
    assert.equal(await options.locator('#activate').isDisabled(), true);
    assert.deepEqual(permissionRequests, []);
    assert.equal((await echo(DEST, DEST, '/other/echo')).request[INERT], undefined);

    await addFilter('^https://api\\.headers\\.test:[0-9]+/new/', 'regexFilter');
    await requestRow(0).locator('.row-value').fill('finished');
    const remove = await addHeader('X-From-Page', '', 'remove');
    assert.equal(await remove.locator('.row-value').isDisabled(), true);
    await addHeader('X-Response-Test', 'yes', 'set', 'response');
    await addHeader('X-Remove-Me', '', 'remove', 'response');
    await review();
    const scope = await options.locator('#review-details').innerText();
    assert.match(scope, /Fetch and XHR/i);
    assert.doesNotMatch(scope, /top-level/i);
    await options.click('#review-cancel');
    assert.deepEqual(permissionRequests, []);
    assert.equal((await echo(DEST, DEST, '/new/echo')).request[INERT], undefined);
    await apply();
    expectPermissionRequest(DEST_ORIGINS);
    const res = await echo(DEST, DEST, '/new/echo', tls, { 'X-From-Page': 'original' });
    assert.equal(res.request[INERT], 'finished');
    assert.equal(res.request['x-from-page'], undefined);
    assert.equal(res.response['x-response-test'], 'yes');
    assert.equal(res.response['x-remove-me'], undefined);
    assert.equal((await echo(DEST, DEST, '/selected/echo')).request[INERT], undefined);
    await filterRow(0).locator('.filter-pattern').fill('(?=x)');
    await waitFor(() => filterRow(0).locator('.item-msg').innerText(), (message) => message.includes('RE2'));
    assert.equal(await options.locator('#activate').isDisabled(), true);
    await filterRow(0).locator('.filter-pattern').fill('^https://api\\.headers\\.test:[0-9]+/new/');
    await waitFor(savedState, (state) => state.profiles[0].filters[0].pattern === state.appliedProfile.filters[0].pattern);
  });

  test('H5 rejected storage writes can be retried without falsely confirming pause', async () => {
    await browser.worker.evaluate(() => {
      const original = chrome.storage.local.set.bind(chrome.storage.local);
      chrome.storage.local.set = (values) => {
        if (!values.state?.paused) return original(values);
        chrome.storage.local.set = original;
        return Promise.reject(new Error('fixture: rejected storage write'));
      };
    });
    await popup.click('#pause');
    await popup.locator('#retry-save:not([hidden])').waitFor();
    assert.match(await popup.locator('#status').innerText(), /could not be saved/);
    assert.equal(await popup.locator('#paused').isHidden(), true);
    assert.equal(await popup.locator('#pause').isChecked(), false);
    assert.notEqual(await badge(), 'OFF');
    assert.equal((await echo(DEST, DEST, '/new/echo')).request[INERT], 'finished');

    await popup.click('#retry-save');
    await waitMode('paused');
    await waitBadge('OFF');
    await popup.locator('#paused:not([hidden])').waitFor();
    assert.deepEqual(await dynamicRules(), []);
    assert.equal((await echo(DEST, DEST, '/new/echo')).request[INERT], undefined);
    await popup.click('#pause');
    await waitMode('active');
  });

  test('H5 pending and rejected DNR removals report uncertainty until verified retry', async () => {
    await browser.worker.evaluate(() => {
      const dnr = chrome.declarativeNetRequest;
      const original = dnr.updateDynamicRules.bind(dnr);
      globalThis.restoreRuleUpdates = () => { dnr.updateDynamicRules = original; };
      globalThis.removalAttempts = 0;
      dnr.updateDynamicRules = () => {
        globalThis.removalAttempts++;
        if (globalThis.removalAttempts === 1) {
          return new Promise((resolve, reject) => { globalThis.failRuleUpdate = () => reject(new Error('fixture')); });
        }
        return Promise.reject(new Error('fixture'));
      };
    });
    await popup.click('#pause');
    await waitMode('pending');
    assert.match(await popup.locator('#status').innerText(), /waiting/i);
    assert.equal(await popup.locator('#paused').isHidden(), true);
    assert.equal(await popup.locator('#pause').isChecked(), false);
    assert.notEqual(await badge(), 'OFF');
    await browser.worker.evaluate(() => globalThis.failRuleUpdate());
    const report = await waitMode('unverified');
    assert.equal(report.rules, null);
    assert.equal(report.count, null);
    await waitBadge('!');
    assert.ok((await dynamicRules()).length);
    assert.equal(await browser.worker.evaluate(() => globalThis.removalAttempts), 2);
    await popup.locator('#rule-warning:not([hidden])').waitFor();
    assert.match(await popup.locator('#rule-warning').innerText(), /disable KeenKit Headers/i);
    assert.equal(await popup.locator('#paused').isHidden(), true);
    assert.equal(await popup.locator('#pause').isChecked(), false);
    assert.equal((await echo(DEST, DEST, '/new/echo')).request[INERT], 'finished');

    await browser.worker.evaluate(() => globalThis.restoreRuleUpdates());
    await popup.click('#retry-rules');
    await waitMode('paused');
    await waitBadge('OFF');
    await popup.locator('#paused:not([hidden])').waitFor();
    assert.deepEqual(await dynamicRules(), []);
    assert.equal((await echo(DEST, DEST, '/new/echo')).request[INERT], undefined);
    assert.equal((await echo(DEST, DEST, '/new/echo')).response['x-response-test'], undefined);
    await popup.click('#pause');
    await waitMode('active');
  });

  test('Status failures can strand Pause: a failed session status write leaves a working Retry', async () => {
    await browser.worker.evaluate(() => {
      const original = chrome.storage.session.set.bind(chrome.storage.session);
      globalThis.restoreSessionReport = () => { chrome.storage.session.set = original; };
      chrome.storage.session.set = (entry) => entry.status?.mode === 'paused'
        ? Promise.reject(new Error('fixture: cannot write paused status')) : original(entry);
    });
    await popup.click('#pause');
    await waitBadge('OFF');
    assert.deepEqual(await dynamicRules(), []);
    await popup.locator('#retry-rules').waitFor();
    assert.equal(await popup.locator('#paused').isHidden(), true);
    await popup.click('#retry-rules');
    await waitFor(() => popup.locator('#status').innerText(), (message) => message.includes('could not confirm'));
    await browser.worker.evaluate(() => globalThis.restoreSessionReport());
    await popup.click('#retry-rules');
    await popup.locator('#paused:not([hidden])').waitFor();
    await popup.click('#pause');
    await waitMode('active');
  });

  test('H2 imports stay inactive, malformed scope blocks activation, and deleting the applied profile leaves rules off', async () => {
    await options.reload();
    await importText({
      title: 'Malformed import',
      headers: [{ name: 'Authorization', value: 'fixture' }],
      urlFilters: [{ enabled: true }],
      excludeUrlFilters: { site: DEST },
    });
    assert.match(await options.locator('#import-report').innerText(), /rows were switched off/);
    await options.locator('#import-report').scrollIntoViewIfNeeded();
    assert.equal(await requestRow(0).locator('.item-enabled').isChecked(), false);
    assert.equal(await options.locator('#activate').isDisabled(), true);
    assert.equal((await echo(DEST, DEST, '/new/echo')).request[INERT], 'finished');

    await importText({ title: 'Unsupported regex', headers: [{ name: 'X-Test', value: 'x' }],
      urlFilters: [{ urlRegex: '(?=x)' }] });
    assert.equal(await requestRow(0).locator('.item-enabled').isChecked(), false);
    assert.equal(await options.locator('#activate').isDisabled(), true);

    await importText({ name: 'Valid imported profile', scopeMode: 'hosts', destinationHosts: DEST,
      requestHeaders: [{ name: 'X-Imported', value: 'reviewed' }], resourceTypes: ['xmlhttprequest'] });
    await popup.locator('#profile option').filter({ hasText: 'Valid imported profile' }).waitFor({ state: 'attached' });
    await popup.selectOption('#profile', { label: 'Valid imported profile' });
    assert.equal((await echo(DEST, DEST)).request['x-imported'], undefined);
    await review();
    const reviewed = await options.locator('#review-details').innerText();
    assert.match(reviewed, /api\.headers\.test/);
    assert.match(reviewed, /Fetch and XHR/i);
    await options.click('#review-cancel');

    await options.locator('#profile-list button').first().click();
    options.once('dialog', (dialog) => dialog.accept());
    await options.click('#delete-profile');
    await waitMode('idle');
    assert.deepEqual(await dynamicRules(), []);
    assert.equal((await savedState()).activeProfileId, null);
    assert.equal((await echo(DEST, DEST)).request['x-imported'], undefined);
    await options.locator('#profile-list button').filter({ hasText: 'Valid imported profile' }).click();
    await apply();
    assert.equal((await echo(DEST, DEST)).request['x-imported'], 'reviewed');
  });

  test('H6 full export warns about plaintext and redacted download contains no header values', async () => {
    const getExport = async (button) => {
      await options.click('#export-all');
      assert.match(await options.locator('#export-dialog').innerText(), /plaintext/);
      const [download] = await Promise.all([options.waitForEvent('download'), options.click(button)]);
      assert.match(download.suggestedFilename(), /^keenkit-headers-\d{4}-\d{2}-\d{2}\.json$/);
      return JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    };
    const full = await getExport('#export-full');
    assert.equal(full.format, 'keenkit-headers');
    assert.equal(full.version, 2);
    assert.match(JSON.stringify(full), /Bearer fixture/);
    const redacted = await getExport('#export-redacted');
    for (const p of redacted.profiles) {
      for (const row of [...p.requestHeaders, ...p.responseHeaders]) {
        assert.equal(row.value, '');
        if (row.operation !== 'remove') assert.equal(row.enabled, false);
      }
    }
  });

  test('H7 mixed-case request Append and H8 enabled count across overlapping filters', async () => {
    await options.click('#new-profile');
    await options.fill('#profile-name', 'Append test');
    await options.selectOption('#scope-mode', 'filtered');
    await options.fill('#destination-hosts', DEST);
    await addFilter('/overlap/');
    await addFilter(`||${DEST}^`);
    const row = await addHeader('X-Forwarded-For', '192.0.2.1', 'append');
    await apply();
    await waitBadge('1');
    assert.match(await options.locator('#status').innerText(), /^1 enabled modification$/);
    const rules = await dynamicRules();
    assert.equal(rules.filter((rule) => rule.action.type === 'modifyHeaders' && rule.condition.resourceTypes.includes('xmlhttprequest')).length, 2);
    assert.ok(rules.filter((rule) => rule.action.type === 'modifyHeaders').every((rule) => rule.action.requestHeaders[0].header === 'x-forwarded-for'));
    const { request } = await echo(DEST, DEST, '/overlap/echo', tls, { 'X-Forwarded-For': '192.0.2.2' });
    assert.match(request['x-forwarded-for'], /^192\.0\.2\.2,\s*192\.0\.2\.1,\s*192\.0\.2\.1$/);
    await row.locator('.row-name').fill('X-Custom-Append');
    assert.match(await row.locator('.item-msg').innerText(), /Chrome can append only/);
    assert.equal(await row.locator('.row-name').getAttribute('aria-invalid'), 'true');
    const draftContainsInvalidAppend = (s) => s.profiles.some((p) => p.requestHeaders.some((r) => r.name === 'X-Custom-Append'));
    await waitFor(savedState, draftContainsInvalidAppend);
    await popup.reload();
    await popup.selectOption('#profile', { label: 'Append test' });
    await popup.locator('.item-msg:not([hidden])').waitFor();

    const names = await probe.evaluate(async (headers) => {
      const accepted = [];
      for (const header of [...headers, 'x-custom', 'authorization']) {
        const rule = { id: 900001, priority: 1,
          action: { type: 'modifyHeaders', requestHeaders: [{ header, operation: 'append', value: 'v' }] },
          condition: { urlFilter: '|http://append-check.invalid/', resourceTypes: ['xmlhttprequest'] } };
        try {
          await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
          await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [rule.id] });
          accepted.push(header);
        } catch {
          // Chrome rejects unsupported request Append names.
        }
      }
      return accepted;
    }, [...APPEND_REQUEST_HEADERS]);
    assert.deepEqual(names, [...APPEND_REQUEST_HEADERS]);
  });

  test('H3 and H4 broad HTTP(S) permission follows explicit all-sites review', async () => {
    await options.click('#new-profile');
    await addHeader('X-All-Sites-Fixture', '', 'remove');
    assert.equal(await options.locator('#activate').isDisabled(), true);
    await options.selectOption('#scope-mode', 'all');
    const allSiteHeader = { 'X-All-Sites-Fixture': 'explicit' };
    assert.equal((await echo(OUTSIDE, OUTSIDE, '/echo', http, allSiteHeader)).request['x-all-sites-fixture'], 'explicit');
    await review();
    assert.deepEqual(permissionRequests, []);
    await options.click('#review-cancel');
    assert.deepEqual(permissionRequests, []);
    await apply();
    expectPermissionRequest(WEB_ORIGINS);
    for (const server of [http, tls]) {
      assert.equal((await echo(OUTSIDE, APP, '/echo', server, allSiteHeader)).request['x-all-sites-fixture'], undefined);
    }
    await revokeAll();
    await waitMode('no_access');
    await waitBadge('OFF');
    assert.deepEqual(await grants(), []);
    assert.deepEqual(await dynamicRules(), []);
    assert.equal((await echo(OUTSIDE, APP, '/echo', http, allSiteHeader)).request['x-all-sites-fixture'], 'explicit');
  });

  test('Site grants outlive the reviewed scope: all-sites to exact releases broad grants and excludes HTTP and subdomain initiators', async () => {
    await options.click('#new-profile');
    await addHeader('X-Broad-Fixture', '', 'remove');
    await options.selectOption('#scope-mode', 'all');
    await apply();
    expectPermissionRequest(WEB_ORIGINS);
    assert.deepEqual(await grants(), WEB_ORIGINS);

    await options.click('#new-profile');
    await addHeader('X-Custom-Token', 'exact-fixture');
    await options.selectOption('#scope-mode', 'https');
    await options.fill('#destination-origin', origin(DEST, tls));
    await options.check('#credential-values');
    await review();
    const details = await options.locator('#review-details').innerText();
    assert.match(details, /Requesting domains for other request types/);
    await options.click('#review-cancel');
    await apply();
    const exact = [`${origin(DEST, tls)}/*`];
    assert.deepEqual(permissionRequests.splice(0), [{ origins: exact }, { origins: exact }]);
    assert.deepEqual(await grants(), exact);

    const check = async (from, server, expected) => {
      await web.goto(origin(from, server) + '/page');
      const { request } = await fetchEcho(web, origin(DEST, tls) + '/echo');
      assert.equal(request['x-custom-token'], expected, origin(from, server));
    };
    await check(DEST, tls, 'exact-fixture');
    await check(DEST, http, undefined);
    await check(`sub.${DEST}`, tls, undefined);
    await check(DEST, altTls, undefined);

    // Explicit additional domains widen initiating access and require a
    // separate acknowledgment for profiles that send credentials.
    await options.fill('#initiator-hosts', APP);
    await review();
    assert.equal(await options.locator('#apply-reviewed').isDisabled(), true);
    assert.match(await options.locator('#review-credential-breadth').innerText(), /subdomains, either scheme and any port/);
    await options.click('#review-cancel');
    await selectRequestTypes('main_frame');
    await apply();
    expectPermissionRequest(exact);
    assert.deepEqual(await grants(), exact);

    options.once('dialog', (dialog) => dialog.accept());
    await options.click('#delete-profile');
    await waitMode('idle');
    assert.deepEqual(await grants(), []);
  });

  test('Plaintext public traffic still accepts user-entered authentication data: broad and filtered settings stay HTTPS-only', async () => {
    await options.click('#new-profile');
    await addHeader('X-Unknown-Token', 'fixture');
    await options.selectOption('#scope-mode', 'http');
    await options.fill('#destination-origin', origin(DEST, http));
    assert.equal(await options.locator('#activate').isDisabled(), true);
    await options.selectOption('#scope-mode', 'all');
    await apply();
    expectPermissionRequest(['https://*/*']);
    assert.equal((await echo(DEST, DEST, '/echo', tls)).request['x-unknown-token'], 'fixture');
    assert.equal((await echo(DEST, DEST, '/echo', http)).request['x-unknown-token'], undefined);

    await options.selectOption('#scope-mode', 'filtered');
    await options.fill('#destination-hosts', DEST);
    // Explicit requesting access grants both schemes for the same domain.
    // DNR must still suppress the HTTP URL filter match.
    await options.fill('#initiator-hosts', DEST);
    await addFilter('/echo');
    await apply();
    const scoped = [...DEST_ORIGINS, `http://*.${DEST}/*`];
    assert.deepEqual(permissionRequests.splice(0), [{ origins: scoped }, { origins: scoped }]);
    assert.deepEqual(await grants(), [...scoped].sort());
    assert.equal((await echo(DEST, DEST, '/echo', tls)).request['x-unknown-token'], 'fixture');
    assert.equal((await echo(DEST, DEST, '/echo', http)).request['x-unknown-token'], undefined);
    assert.equal((await navigate(DEST, '/echo', http))['x-unknown-token'], undefined);
  });

  test('H4 exact HTTP development profile asks Chrome for only that HTTP host', async () => {
    await options.click('#new-profile');
    await addHeader('X-Local-Fixture', 'local');
    await options.selectOption('#scope-mode', 'http');
    await options.fill('#destination-origin', origin(LOCAL));
    await review();
    assert.match(await options.locator('#review-details').innerText(), /http:\/\/127\.0\.0\.1:[0-9]+\/\*/);
    assert.equal(await options.locator('#apply-reviewed').isDisabled(), true);
    assert.match(await options.locator('#review-plaintext').innerText(), /unencrypted HTTP/);
    await options.click('#review-cancel');
    assert.deepEqual(permissionRequests, []);
    const origins = [`${origin(LOCAL)}/*`];
    await apply({ acknowledge: true });
    expectPermissionRequest(origins);
    assert.deepEqual(await grants(), origins);
    assert.equal((await echo(LOCAL, LOCAL, '/echo', http)).request['x-local-fixture'], 'local');
    assert.equal((await echo(LOCAL, LOCAL, '/echo', tls)).request['x-local-fixture'], undefined);
  });

  test('the browser toolbar opens the actual extension popup', async () => {
    const origins = ['https://staging.example.com:443/*'];
    await openToolbarPopup({ options, popup, probe, browser });
    expectPermissionRequest(origins);
  });

  test('Cancel can dismiss a review while its activation proceeds: Cancel, Escape, replacement and pending save', async () => {
    const original = (await savedState()).appliedProfile;
    const originalGrants = await grants();
    await options.click('#new-profile');
    await options.fill('#profile-name', 'Cancelled review');
    await addHeader('X-Cancel-Fixture', 'fixture');
    await options.selectOption('#scope-mode', 'https');
    await options.fill('#destination-origin', origin(DEST, tls));
    await options.evaluate(() => {
      const request = chrome.permissions.request.bind(chrome.permissions);
      globalThis.requestsAwaitingDecision = [];
      chrome.permissions.request = (permissions) => new Promise((resolve) => {
        globalThis.requestsAwaitingDecision.push(async () => {
          const granted = await request(permissions);
          const { origins } = await chrome.permissions.getAll();
          resolve(granted);
          return { granted, origins };
        });
      });
    });
    const waitForRequest = () => waitFor(() => options.evaluate(() => globalThis.requestsAwaitingDecision.length), Boolean);
    const allow = () => options.evaluate(() => globalThis.requestsAwaitingDecision.shift()());

    await review();
    await options.click('#apply-reviewed');
    await waitForRequest();
    await options.click('#review-cancel');
    const granted = await allow();
    assert.equal(granted.granted, true);
    assert.ok(granted.origins.includes(`${origin(DEST, tls)}/*`));
    await waitFor(grants, (origins) => JSON.stringify(origins) === JSON.stringify(originalGrants));
    assert.deepEqual((await savedState()).appliedProfile, original);

    await review();
    await options.click('#apply-reviewed');
    await waitForRequest();
    await options.keyboard.press('Escape');
    await options.locator('#review-dialog').waitFor({ state: 'hidden' });
    await options.click('#new-profile');
    await options.fill('#profile-name', 'Replacement review');
    await addHeader('X-Replacement-Fixture', 'fixture');
    await options.selectOption('#scope-mode', 'https');
    await options.fill('#destination-origin', origin(APP, tls));
    await review();
    assert.equal((await allow()).granted, true);
    await waitFor(grants, (origins) => JSON.stringify(origins) === JSON.stringify(originalGrants));
    assert.equal(await options.locator('#review-dialog').isVisible(), true);
    assert.deepEqual((await savedState()).appliedProfile, original);

    await options.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (request) => {
        if (request.type !== 'saveState' || request.state.appliedProfile?.name !== 'Replacement review') return send(request);
        return new Promise((resolve) => { globalThis.finishReviewSave = () => resolve(send(request)); });
      };
    });
    await options.click('#apply-reviewed');
    await waitForRequest();
    await allow();
    await waitFor(() => options.evaluate(() => typeof globalThis.finishReviewSave), (type) => type === 'function');
    assert.equal(await options.locator('#review-cancel').isDisabled(), true);
    await options.keyboard.press('Escape');
    assert.equal(await options.locator('#review-dialog').isVisible(), true);
    assert.deepEqual((await savedState()).appliedProfile, original);
    await options.evaluate(() => { globalThis.finishReviewSave(); });
    await options.locator('#review-dialog').waitFor({ state: 'hidden' });
    assert.equal((await savedState()).appliedProfile.name, 'Replacement review');
  });

  test('Export All can produce a backup the importer rejects: a multimegabyte download restores from file', async () => {
    const source = normalizeState({ profiles: ['a', 'b', 'é'].map((char, i) => ({
      name: `Backup profile ${i}`, scopeMode: 'https', destinationOrigin: 'https://example.com',
      credentialValues: i === 2,
      requestHeaders: Array.from({ length: 100 }, (_, j) => ({ name: `X-Backup-${j}`, value: char.repeat(8192) })),
    })) });
    await probe.evaluate((state) => chrome.storage.local.set({ state }), source);
    await options.reload();
    await options.click('#export-all');
    const [download] = await Promise.all([options.waitForEvent('download'), options.click('#export-full')]);
    const file = await download.path();
    assert.ok(fs.statSync(file).size > 2 * 1024 * 1024);

    await probe.evaluate((state) => chrome.storage.local.set({ state }), normalizeState({}));
    await options.reload();
    await options.locator('#import-input').setInputFiles(file);
    await options.locator('#import-report:not([hidden])').waitFor();
    const restored = await savedState();
    assert.equal(restored.profiles.length, source.profiles.length);
    assert.equal(restored.appliedProfile, null);
    for (let i = 0; i < source.profiles.length; i += 1) {
      assert.equal(restored.profiles[i].name, source.profiles[i].name);
      assert.equal(restored.profiles[i].credentialValues, source.profiles[i].credentialValues);
      assert.deepEqual(restored.profiles[i].requestHeaders.map((row) => row.value),
        source.profiles[i].requestHeaders.map((row) => row.value));
    }
  });

  test('extension pages report no JavaScript or CSP errors', () => {
    assert.deepEqual(errors, []);
  });
});
