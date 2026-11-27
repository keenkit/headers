import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  RESOURCE_TYPES, APPEND_REQUEST_HEADERS, DNR_LIMITS, RULE_ID_STRIDE, MAX_PROFILE_NUM,
  validateHeaderName, validateHeaderValue, validateRow, validateFilter, canAppend,
  buildRules, summarizeStatus, ruleIdFor, parseRuleId, badgeCount,
} from '../../extension/lib/rules.js';

const WEB_TYPES = RESOURCE_TYPES.filter((type) => type !== 'websocket');
let seq = 0;
const row = (name, value = 'v', operation = 'set', enabled = true) => ({ id: `r${++seq}`, enabled, name, value, operation });
const filter = (pattern, type = 'urlFilter', enabled = true) => ({ id: `f${++seq}`, enabled, type, pattern });
const profile = (over = {}) => ({
  id: 'p1', num: 3, name: 'Test', requestHeaders: [], responseHeaders: [], filters: [], resourceTypes: over.filters?.some((f) => f.enabled) ? WEB_TYPES.filter((type) => type !== 'main_frame') : null,
  scopeMode: over.filters?.some((f) => f.enabled) ? 'filtered' : 'all',
  destinationHosts: 'example.com', initiatorHosts: '', ...over,
});

describe('header name validation (RFC 7230 token)', () => {
  test('accepts token characters', () => {
    for (const n of ['X-Test', 'authorization', "a!#$%&'*+-.^_`|~9", 'X_Under', ' X-Trimmed ']) {
      assert.equal(validateHeaderName(n), null, n);
    }
  });
  test('rejects empty names', () => {
    assert.deepEqual(validateHeaderName(''), { code: 'name_empty' });
    assert.deepEqual(validateHeaderName('   '), { code: 'name_empty' });
    assert.deepEqual(validateHeaderName(undefined), { code: 'name_empty' });
  });
  test('reports the first character that is not allowed', () => {
    assert.deepEqual(validateHeaderName('X Test'), { code: 'name_invalid', char: ' ' });
    assert.deepEqual(validateHeaderName('X-Test:'), { code: 'name_invalid', char: ':' });
    assert.deepEqual(validateHeaderName('x-ä'), { code: 'name_invalid', char: 'ä' });
    assert.deepEqual(validateHeaderName('a"b'), { code: 'name_invalid', char: '"' });
    assert.deepEqual(validateHeaderName('a(b)'), { code: 'name_invalid', char: '(' });
  });
  test('limits the length', () => {
    assert.equal(validateHeaderName('x'.repeat(256)), null);
    assert.equal(validateHeaderName('x'.repeat(257)).code, 'name_too_long');
  });
});

describe('header value validation', () => {
  test('rejects CR, LF and NUL', () => {
    for (const v of ['a\nb', 'a\rb', 'a\r\nb', 'a\0b']) assert.deepEqual(validateHeaderValue(v), { code: 'value_invalid' });
  });
  test('accepts empty, tab, unicode and long-but-allowed values', () => {
    for (const v of ['', 'a\tb', 'ä€', 'Bearer abc.def', 'x'.repeat(8192)]) assert.equal(validateHeaderValue(v), null);
    assert.equal(validateHeaderValue('x'.repeat(8193)).code, 'value_too_long');
  });
  test('remove rows ignore the value', () => {
    assert.equal(validateRow(row('X-A', 'bad\nvalue', 'remove'), 'request'), null);
    assert.equal(validateRow(row('X-A', 'bad\nvalue', 'set'), 'request').code, 'value_invalid');
  });
  test('unknown operations are rejected', () => {
    assert.equal(validateRow(row('X-A', 'v', 'replace'), 'request').code, 'operation_invalid');
  });
});

describe('append restrictions', () => {
  test('request append is allowed only for the headers Chrome supports', () => {
    assert.equal(APPEND_REQUEST_HEADERS.length, 21);
    for (const h of APPEND_REQUEST_HEADERS) assert.equal(validateRow(row(h, 'v', 'append'), 'request'), null, h);
    assert.equal(validateRow(row('Accept-Language', 'de', 'append'), 'request'), null, 'case-insensitive');
    assert.equal(validateRow(row(' X-Forwarded-For ', '1.2.3.4', 'append'), 'request'), null, 'trimmed');
    for (const h of ['X-Custom', 'Authorization', 'Referer', 'Origin', 'Content-Type']) {
      assert.deepEqual(validateRow(row(h, 'v', 'append'), 'request'), { code: 'append_not_supported', header: h });
    }
  });
  test('response append is allowed for any header', () => {
    assert.equal(canAppend('response', 'X-Custom'), true);
    assert.equal(validateRow(row('Set-Cookie', 'a=b', 'append'), 'response'), null);
  });
  test('an unsupported append row is skipped, the others still apply', () => {
    const p = profile({ requestHeaders: [row('X-Custom', 'v', 'append'), row('X-Ok', '1')] });
    const out = buildRules(p);
    assert.equal(out.status, 'ok');
    assert.equal(out.modifications, 1);
    assert.deepEqual(out.rules[0].action.requestHeaders, [{ header: 'X-Ok', operation: 'set', value: '1' }]);
    assert.equal(out.rowIssues[p.requestHeaders[0].id].code, 'append_not_supported');
  });
});

describe('filter validation', () => {
  test('url filters', () => {
    assert.equal(validateFilter(filter('||example.com^')), null);
    assert.equal(validateFilter(filter('|https://*.example.com/api/')), null);
    assert.equal(validateFilter(filter('')).code, 'filter_empty');
    assert.equal(validateFilter(filter('  ')).code, 'filter_empty');
    assert.equal(validateFilter(filter('||*.example.com')).code, 'filter_domain_wildcard');
    assert.equal(validateFilter(filter('||bücher.de')).code, 'filter_non_ascii');
    assert.equal(validateFilter(filter('x'.repeat(2049))).code, 'filter_too_long');
  });
  test('regex filters use the isRegexSupported results', () => {
    const support = new Map([
      ['(?=x)', { isSupported: false, reason: 'syntaxError' }],
      ['(\\w+){50}', { isSupported: false, reason: 'memoryLimitExceeded' }],
      ['^https://a\\.com/', { isSupported: true }],
    ]);
    assert.equal(validateFilter(filter('(?=x)', 'regexFilter'), support).code, 'regex_syntax');
    assert.equal(validateFilter(filter('(\\w+){50}', 'regexFilter'), support).code, 'regex_too_complex');
    assert.equal(validateFilter(filter('^https://a\\.com/', 'regexFilter'), support), null);
    assert.equal(validateFilter(filter('not-checked-yet', 'regexFilter'), support), null);
    assert.equal(validateFilter(filter('(?=x)', 'regexFilter'), (p) => support.get(p)).code, 'regex_syntax');
    assert.equal(validateFilter(filter('ä', 'regexFilter'), support).code, 'filter_non_ascii');
  });
  test('unknown filter types are rejected', () => {
    assert.equal(validateFilter(filter('x', 'glob')).code, 'filter_type_invalid');
  });
});

describe('buildRules', () => {
  test('a profile without filters gives one HTTPS rule for all sites and every resource type', () => {
    const p = profile({
      requestHeaders: [row('X-Test', 'hello'), row('X-Gone', '', 'remove'), row('Accept-Language', 'de', 'append')],
      responseHeaders: [row('X-Added', 'yes'), row('Server', 'ignored', 'remove')],
    });
    const out = buildRules(p);
    assert.equal(out.status, 'ok');
    assert.equal(out.modifications, 5);
    assert.deepEqual(out.rules, [{
      id: 3000,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'X-Test', operation: 'set', value: 'hello' },
          { header: 'X-Gone', operation: 'remove' },
          { header: 'accept-language', operation: 'append', value: 'de' },
        ],
        responseHeaders: [
          { header: 'X-Added', operation: 'set', value: 'yes' },
          { header: 'Server', operation: 'remove' },
        ],
      },
      condition: { regexFilter: '^https://', resourceTypes: [...WEB_TYPES] },
    }]);
  });

  test('the default resource types include main_frame and all 14 supported DNR types, listed explicitly', () => {
    const out = buildRules(profile({ requestHeaders: [row('X-A')] }));
    const types = out.rules[0].condition.resourceTypes;
    assert.ok(types.includes('main_frame'));
    assert.equal(types.length, 14);
    assert.deepEqual([...types].sort(), [
      'csp_report', 'font', 'image', 'main_frame', 'media', 'object', 'other', 'ping', 'script',
      'stylesheet', 'sub_frame', 'webbundle', 'webtransport', 'xmlhttprequest',
    ]);
  });

  test('types this browser does not know are left out', () => {
    const out = buildRules(profile({ requestHeaders: [row('X-A')] }), { resourceTypes: ['main_frame', 'script'] });
    assert.deepEqual(out.rules[0].condition.resourceTypes, ['main_frame', 'script']);
  });

  test('a resource-type limit is applied in canonical order', () => {
    const p = profile({ requestHeaders: [row('X-A')], resourceTypes: ['xmlhttprequest', 'main_frame'] });
    assert.deepEqual(buildRules(p).rules[0].condition.resourceTypes, ['main_frame', 'xmlhttprequest']);
  });

  test('an empty resource-type limit blocks the profile instead of widening it', () => {
    const out = buildRules(profile({ requestHeaders: [row('X-A')], resourceTypes: [] }));
    assert.equal(out.status, 'blocked');
    assert.deepEqual(out.rules, []);
    assert.deepEqual(out.profileIssues, [{ code: 'resource_types_empty' }]);
  });

  test('disabled and incomplete rows are not applied', () => {
    const p = profile({ requestHeaders: [row('X-Off', 'v', 'set', false), row('', '')] });
    const out = buildRules(p);
    assert.equal(out.status, 'empty');
    assert.deepEqual(out.rules, []);
    assert.equal(out.modifications, 0);
    assert.equal(out.rowIssues[p.requestHeaders[1].id].code, 'name_empty');
    assert.equal(out.rowIssues[p.requestHeaders[0].id], undefined);
  });

  test('only request or only response lists are emitted (Chrome rejects empty lists)', () => {
    const reqOnly = buildRules(profile({ requestHeaders: [row('X-A')] })).rules[0].action;
    assert.ok(!('responseHeaders' in reqOnly));
    const resOnly = buildRules(profile({ responseHeaders: [row('X-A')] })).rules[0].action;
    assert.ok(!('requestHeaders' in resOnly));
  });

  test('names and filter patterns are trimmed, values are kept as typed', () => {
    const p = profile({ requestHeaders: [row('  X-A ', ' spaced ')], filters: [filter('  ||example.com^  ')] });
    const rule = buildRules(p).rules[0];
    assert.deepEqual(rule.action.requestHeaders[0], { header: 'X-A', operation: 'set', value: ' spaced ' });
    assert.equal(rule.condition.urlFilter, '||example.com^');
  });

  test('N-026 the first row wins, including duplicate Append rows', () => {
    const p = profile({
      requestHeaders: [row('X-A', '1'), row('x-a', '2'), row('X-A', '3', 'remove')],
      responseHeaders: [row('Set-Cookie', 'a=1', 'append'), row('set-cookie', 'b=2', 'append'), row('Set-Cookie', 'c', 'set')],
    });
    const out = buildRules(p);
    assert.deepEqual(out.rules[0].action.requestHeaders, [{ header: 'X-A', operation: 'set', value: '1' }]);
    assert.deepEqual(out.rules[0].action.responseHeaders.map((h) => h.value), ['a=1']);
    assert.equal(out.rowIssues[p.responseHeaders[1].id].code, 'conflict');
    assert.equal(out.rowIssues[p.requestHeaders[1].id].code, 'conflict');
    assert.equal(out.rowIssues[p.requestHeaders[2].id].code, 'conflict');
    assert.equal(out.rowIssues[p.responseHeaders[2].id].code, 'conflict');
    assert.equal(out.modifications, 2);
  });

  test('a set after an append of the same header conflicts; the same name in the other direction does not', () => {
    const p = profile({
      scopeMode: 'https', destinationOrigin: 'https://example.com',
      requestHeaders: [row('Cookie', 'a=1', 'append'), row('Cookie', 'b=2', 'set')],
      responseHeaders: [row('Cookie', 'x')],
    });
    const out = buildRules(p);
    assert.equal(out.rowIssues[p.requestHeaders[1].id].code, 'conflict');
    assert.equal(out.modifications, 2);
  });
});

describe('URL filters', () => {
  test('each enabled filter becomes its own rule; disabled filters are ignored', () => {
    const p = profile({
      requestHeaders: [row('X-A')],
      filters: [filter('||a.example^'), filter('||off.example^', 'urlFilter', false), filter('^https://b\\.example/', 'regexFilter')],
    });
    const out = buildRules(p);
    assert.equal(out.status, 'ok');
    assert.deepEqual(out.rules.map((r) => r.id), [3001, 3003, 3500]);
    assert.deepEqual(out.rules[0].condition, { urlFilter: '||a.example^', requestDomains: ['example.com'], initiatorDomains: ['example.com'], resourceTypes: WEB_TYPES.filter((type) => type !== 'main_frame') });
    assert.deepEqual(out.rules[1].condition, { regexFilter: '^https://b\\.example/', requestDomains: ['example.com'], initiatorDomains: ['example.com'], resourceTypes: WEB_TYPES.filter((type) => type !== 'main_frame') });
    assert.equal(out.regexRules, 2);
    assert.equal(out.rules[2].action.type, 'allow');
    assert.equal(out.rules[2].condition.regexFilter, '^http://');
    assert.equal(out.modifications, 1, 'the badge counts header changes, not rules');
    assert.deepEqual(out.ruleSources, { 3001: p.filters[0].id, 3003: p.filters[2].id });
  });

  test('H3 disabling the last filter blocks filtered scope', () => {
    const out = buildRules(profile({ scopeMode: 'filtered', requestHeaders: [row('X-A')], filters: [filter('||a.example^', 'urlFilter', false)] }));
    assert.equal(out.status, 'blocked');
    assert.deepEqual(out.rules, []);
    assert.deepEqual(out.profileIssues, [{ code: 'filters_required' }]);
  });

  test('an invalid filter blocks the profile even with valid filters', () => {
    const p = profile({ requestHeaders: [row('X-A')], filters: [filter('||*bad'), filter('||good.example^')] });
    const out = buildRules(p);
    assert.deepEqual(out.rules, []);
    assert.equal(out.status, 'blocked');
    assert.equal(out.filterIssues[p.filters[0].id].code, 'filter_domain_wildcard');
  });

  test('if no enabled filter is usable, nothing applies (never widened to all URLs)', () => {
    const support = new Map([['(?=x)', { isSupported: false, reason: 'syntaxError' }]]);
    const p = profile({ requestHeaders: [row('X-A')], filters: [filter('(?=x)', 'regexFilter'), filter('')] });
    const out = buildRules(p, { regexSupport: support });
    assert.equal(out.status, 'blocked');
    assert.deepEqual(out.rules, []);
    assert.deepEqual(out.profileIssues, [{ code: 'no_valid_filters' }]);
    assert.equal(summarizeStatus({ paused: false, hasAccess: true, build: out }).badgeText, '!');
  });

  test('filter problems are reported even when there is nothing to change', () => {
    const p = profile({ filters: [filter('||*x')] });
    const out = buildRules(p);
    assert.equal(out.status, 'blocked');
    assert.equal(out.filterIssues[p.filters[0].id].code, 'filter_domain_wildcard');
  });
});

describe('rule ids', () => {
  const make = () => profile({
    num: 7,
    requestHeaders: [row('X-A')],
    filters: [filter('||a.example^'), filter('||b.example^'), filter('||c.example^')],
  });

  test('ids are derived from the profile number and the filter slot', () => {
    assert.deepEqual(buildRules(make()).rules.map((r) => r.id), [7001, 7002, 7003, 7500]);
    assert.equal(ruleIdFor(7, 0), 7000);
    assert.deepEqual(parseRuleId(7002), { profileNum: 7, slot: 2 });
  });

  test('ids are stable across builds and do not change when headers or other filters change', () => {
    const p = make();
    const first = buildRules(p).rules.map((r) => r.id);
    assert.deepEqual(buildRules(p).rules.map((r) => r.id), first);
    p.requestHeaders[0].value = 'changed';
    p.requestHeaders.push(row('X-B'));
    p.responseHeaders.push(row('X-C'));
    assert.deepEqual(buildRules(p).rules.map((r) => r.id), first);
    p.filters[0].enabled = false;
    assert.deepEqual(buildRules(p).rules.map((r) => r.id), [7002, 7003, 7500], 'switching a filter off keeps the others');
  });

  test('profiles with different numbers never share ids', () => {
    const ids = new Set();
    for (const num of [1, 2, 3, 999, MAX_PROFILE_NUM]) {
      const p = profile({ num, requestHeaders: [row('X')], filters: Array.from({ length: 50 }, (_, i) => filter(`||h${i}.example^`)) });
      for (const r of buildRules(p).rules) {
        assert.ok(!ids.has(r.id), `duplicate id ${r.id}`);
        assert.ok(Number.isInteger(r.id) && r.id >= 1 && r.id <= 2 ** 31 - 1);
        ids.add(r.id);
      }
    }
    assert.equal(ids.size, 255);
  });

  test('an invalid profile number blocks the profile', () => {
    for (const num of [0, -1, 1.5, null, MAX_PROFILE_NUM + 1]) {
      const out = buildRules(profile({ num, requestHeaders: [row('X')] }));
      assert.equal(out.status, 'blocked', String(num));
      assert.deepEqual(out.profileIssues, [{ code: 'invalid_profile' }]);
    }
    assert.equal(RULE_ID_STRIDE, 1000);
  });
});

describe('DNR limits', () => {
  test('default limits match Chrome', () => {
    assert.deepEqual(DNR_LIMITS, { maxRules: 5000, maxRegexRules: 1000 });
  });
  test('too many rules blocks the profile with an error', () => {
    const p = profile({ requestHeaders: [row('X')], filters: [filter('||a.x^'), filter('||b.x^'), filter('||c.x^')] });
    const out = buildRules(p, { limits: { maxRules: 2 } });
    assert.equal(out.status, 'blocked');
    assert.deepEqual(out.rules, []);
    assert.deepEqual(out.profileIssues, [{ code: 'too_many_rules', count: 3, max: 2 }]);
  });
  test('too many regex rules blocks the profile with an error', () => {
    const p = profile({ requestHeaders: [row('X')], filters: [filter('a', 'regexFilter'), filter('b', 'regexFilter'), filter('||c.x^')] });
    const out = buildRules(p, { limits: { maxRegexRules: 1 } });
    assert.deepEqual(out.profileIssues, [{ code: 'too_many_regex_rules', count: 3, max: 1 }]);
    assert.deepEqual(buildRules(p, { limits: { maxRegexRules: 3 } }).profileIssues, []);
  });
  test('more filters than rule-id slots blocks the profile', () => {
    const p = profile({ requestHeaders: [row('X')], filters: Array.from({ length: 1000 }, (_, i) => filter(`||h${i}.x^`, 'urlFilter', false)) });
    assert.equal(buildRules(p).profileIssues[0].code, 'too_many_filters');
  });
});

describe('status and badge', () => {
  const ok = buildRules(profile({ requestHeaders: [row('X-A'), row('X-B')] }));
  const empty = buildRules(profile());
  test('paused or missing site access shows OFF', () => {
    assert.deepEqual(summarizeStatus({ paused: true, hasAccess: true, build: ok }), { mode: 'paused', badgeText: 'OFF', count: 0 });
    assert.deepEqual(summarizeStatus({ paused: false, hasAccess: false, build: ok }), { mode: 'no_access', badgeText: 'OFF', count: 0 });
    assert.equal(summarizeStatus({ paused: true, hasAccess: false, build: ok }).mode, 'paused');
  });
  test('active shows the number of changes; nothing to change shows no badge', () => {
    assert.deepEqual(summarizeStatus({ paused: false, hasAccess: true, build: ok }), { mode: 'active', badgeText: '2', count: 2 });
    assert.deepEqual(summarizeStatus({ paused: false, hasAccess: true, build: empty }), { mode: 'idle', badgeText: '', count: 0 });
  });
  test('an error from Chrome shows "!"', () => {
    assert.equal(summarizeStatus({ paused: false, hasAccess: true, build: ok, applyError: { message: 'x' } }).badgeText, '!');
  });
  test('large counts fit in the badge', () => {
    assert.equal(badgeCount(42), '42');
    assert.equal(badgeCount(1000), '999+');
  });
});


test('H1 legacy unterminated domain filters block, and exact credentials reject wider or malformed scope', () => {
  const p = profile({ requestHeaders: [row('X-Test')], filters: [filter('||example.com')] });
  assert.equal(buildRules(p).filterIssues[p.filters[0].id].code, 'filter_domain_boundary');
  assert.deepEqual(buildRules(p).rules, []);
  for (const name of ['Authorization', 'Proxy-Authorization', 'Cookie', 'Cookie2', 'X-API-Key']) {
    const candidate = profile({ requestHeaders: [row(name)] });
    assert.equal(buildRules(candidate).profileIssues[0].code, 'credential_scope');
    for (const destinationOrigin of ['http://api.example.com', 'https://api.example.com.evil.test@api.example.com',
      'https://api.example.com/path', 'https://*.example.com']) {
      assert.deepEqual(buildRules({ ...candidate, scopeMode: 'https', destinationOrigin }).rules, []);
    }
  }
});

test('H7 request Append emits lowercase under mixed-case editor input', () => {
  const p = profile({ requestHeaders: [row('X-Forwarded-For', '192.0.2.1', 'append')] });
  assert.equal(buildRules(p).rules[0].action.requestHeaders[0].header, 'x-forwarded-for');
});

test('H5 uncertain removal takes precedence over pause and never reports a zero count', () => {
  assert.deepEqual(summarizeStatus({ paused: true, build: { status: 'empty' }, unverified: true }),
    { mode: 'unverified', badgeText: '!', count: null });
});


test('H4 scoped page loads keep their destination bound even when Chrome has no initiator', () => {
  const p = profile({ requestHeaders: [row('X-A')], scopeMode: 'filtered', resourceTypes: null,
    filters: [filter('||example.com^')], initiatorHosts: 'app.example.com' });
  const [fetch, main] = buildRules(p).rules;
  assert.deepEqual(fetch.condition.initiatorDomains, ['example.com', 'app.example.com']);
  assert.deepEqual(main.condition.resourceTypes, ['main_frame']);
  assert.deepEqual(main.condition.requestDomains, ['example.com']);
  assert.equal(main.condition.urlFilter, '||example.com^');
  assert.equal(main.condition.initiatorDomains, undefined);
});


test('H4 an exact HTTP profile requests its HTTP host and keeps its port in the rule', () => {
  const p = profile({ scopeMode: 'http', destinationOrigin: 'http://localhost:3000',
    requestHeaders: [row('X-Local-Fixture')] });
  const result = buildRules(p);
  assert.deepEqual(result.origins, ['http://localhost:3000/*']);
  assert.ok(result.rules.every((rule) => rule.condition.regexFilter === '^http://localhost:3000/'));
  const secret = { ...p, requestHeaders: [row('Authorization')] };
  assert.equal(buildRules(secret).plaintext, true);
});
