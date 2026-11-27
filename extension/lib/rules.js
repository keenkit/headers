import { getScope } from './scope.js';

// Rule engine. Pure module: no chrome.* calls and no DOM, so it runs unchanged in
// the service worker, in the extension pages and under `node --test`.
//
// buildRules() turns one profile into chrome.declarativeNetRequest dynamic rules
// with "modifyHeaders" actions, and reports every row or filter it could not use.

/** Every DNR resource type. Rules list them explicitly, because a rule without
 * resourceTypes would skip main_frame (top-level page loads). */
export const RESOURCE_TYPES = Object.freeze([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport',
  'webbundle', 'other',
]);

export const SUPPORTED_RESOURCE_TYPES = Object.freeze(RESOURCE_TYPES.filter((type) => type !== 'websocket'));

/** Request headers that Chrome accepts for the "append" operation (checked
 * against Chrome 159). Response headers accept "append" for any name. */
export const APPEND_REQUEST_HEADERS = Object.freeze([
  'accept', 'accept-encoding', 'accept-language', 'access-control-request-headers',
  'cache-control', 'connection', 'content-language', 'cookie', 'forwarded',
  'if-match', 'if-none-match', 'keep-alive', 'range', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'user-agent', 'via', 'want-digest',
  'x-forwarded-for',
]);

export const OPERATIONS = Object.freeze(['set', 'append', 'remove']);
export const FILTER_TYPES = Object.freeze(['urlFilter', 'regexFilter']);
export const DIRECTIONS = Object.freeze(['request', 'response']);

/** Chrome's limits for this kind of rule (MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES and
 * MAX_NUMBER_OF_REGEX_RULES). The service worker passes the live values. */
export const DNR_LIMITS = Object.freeze({ maxRules: 5000, maxRegexRules: 1000 });

/** Length limits of our own, so a pasted blob cannot produce a broken rule. */
export const FIELD_LIMITS = Object.freeze({ headerName: 256, headerValue: 8192, pattern: 2048 });

// Rule ids: profile.num * RULE_ID_STRIDE + slot. Slot 0 is the "all URLs" rule,
// slot i + 1 belongs to the filter at index i. A profile keeps its ids when other
// profiles are added, removed or reordered, or when its headers change.
export const RULE_ID_STRIDE = 1000;
const NAVIGATION_SLOT_OFFSET = RULE_ID_STRIDE / 2;
export const MAX_FILTER_SLOTS = NAVIGATION_SLOT_OFFSET - 1;
export const MAX_PROFILE_NUM = Math.floor((2 ** 31 - 1) / RULE_ID_STRIDE) - 1;

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/; // RFC 7230 token
const TOKEN_CHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;
const NON_ASCII = /[^\x00-\x7F]/;
const LINE_BREAK_OR_NUL = /[\r\n\0]/;

export function ruleIdFor(profileNum, slot) {
  return profileNum * RULE_ID_STRIDE + slot;
}

export function parseRuleId(id) {
  return { profileNum: Math.floor(id / RULE_ID_STRIDE), slot: id % RULE_ID_STRIDE };
}

const str = (v) => (typeof v === 'string' ? v : '');

/** @returns {null | {code: string}} null when the name is a valid HTTP token. */
export function validateHeaderName(name) {
  const n = str(name).trim();
  if (!n) return { code: 'name_empty' };
  if (n.length > FIELD_LIMITS.headerName) return { code: 'name_too_long', max: FIELD_LIMITS.headerName };
  if (!TOKEN.test(n)) {
    const char = Array.from(n).find((ch) => !TOKEN_CHAR.test(ch));
    return { code: 'name_invalid', char };
  }
  return null;
}

/** Values may contain anything except CR, LF and NUL (Chrome rejects those). */
export function validateHeaderValue(value) {
  const v = str(value);
  if (v.length > FIELD_LIMITS.headerValue) return { code: 'value_too_long', max: FIELD_LIMITS.headerValue };
  if (LINE_BREAK_OR_NUL.test(v)) return { code: 'value_invalid' };
  return null;
}

export function canAppend(direction, name) {
  return direction === 'response' || APPEND_REQUEST_HEADERS.includes(str(name).trim().toLowerCase());
}

/** Validates one header row on its own (conflicts between rows are found by buildRules). */
export function validateRow(row, direction) {
  const nameIssue = validateHeaderName(row.name);
  if (nameIssue) return nameIssue;
  if (!OPERATIONS.includes(row.operation)) return { code: 'operation_invalid' };
  if (row.operation === 'append' && !canAppend(direction, row.name)) {
    return { code: 'append_not_supported', header: row.name.trim() };
  }
  if (row.operation !== 'remove') return validateHeaderValue(row.value);
  return null;
}

function lookupRegex(regexSupport, pattern) {
  if (!regexSupport) return undefined;
  return typeof regexSupport === 'function' ? regexSupport(pattern) : regexSupport.get(pattern);
}

/**
 * Validates one URL filter. `regexSupport` (optional) maps a pattern to the result
 * of chrome.declarativeNetRequest.isRegexSupported(); unknown patterns pass here and
 * Chrome stays the final judge when the rules are installed.
 */
export function validateFilter(filter, regexSupport) {
  if (!FILTER_TYPES.includes(filter.type)) return { code: 'filter_type_invalid' };
  const p = str(filter.pattern).trim();
  if (!p) return { code: 'filter_empty' };
  if (p.length > FIELD_LIMITS.pattern) return { code: 'filter_too_long', max: FIELD_LIMITS.pattern };
  if (NON_ASCII.test(p)) return { code: 'filter_non_ascii' };
  if (filter.type === 'urlFilter' && p.startsWith('||*')) return { code: 'filter_domain_wildcard' };
  if (filter.type === 'urlFilter' && p.startsWith('||')
    && !/^\|\|[a-z0-9.-]+(?:[\^/]|:[0-9]+[\^/])/i.test(p)) {
    return { code: 'filter_domain_boundary' };
  }
  if (filter.type === 'regexFilter') {
    const support = lookupRegex(regexSupport, p);
    if (support && support.isSupported === false) {
      return { code: support.reason === 'memoryLimitExceeded' ? 'regex_too_complex' : 'regex_syntax' };
    }
  }
  return null;
}

function collectHeaders(rows, direction, rowIssues, appliedRowIds) {
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row.enabled) continue;
    const issue = validateRow(row, direction);
    if (issue) {
      rowIssues[row.id] = issue;
      continue;
    }
    const name = row.name.trim();
    const key = name.toLowerCase();
    const header = row.operation === 'append' && direction === 'request' ? key : name;
    if (seen.has(key)) {
      rowIssues[row.id] = { code: 'conflict', header };
      continue;
    }
    seen.add(key);
    out.push(row.operation === 'remove'
      ? { header, operation: 'remove' }
      : { header, operation: row.operation, value: row.value });
    appliedRowIds.push(row.id);
  }
  return out;
}

function ruleTargets(targets, resourceTypes) {
  return targets.flatMap((target) => {
    const { initiatorDomains, ...navigation } = target.condition;
    if (!initiatorDomains || !resourceTypes.includes('main_frame')) {
      return [{ ...target, condition: { ...target.condition, resourceTypes } }];
    }

    // A top-level load entered directly in Chrome has no initiator. Its
    // destination remains scoped, and Chrome still enforces host permissions.
    const otherTypes = resourceTypes.filter((type) => type !== 'main_frame');
    const out = [{
      ...target,
      slot: target.slot + NAVIGATION_SLOT_OFFSET,
      condition: { ...navigation, resourceTypes: ['main_frame'] },
    }];
    if (otherTypes.length) {
      out.unshift({ ...target, condition: { ...target.condition, resourceTypes: otherTypes } });
    }
    return out;
  });
}

/**
 * Turns a (normalized) profile into DNR rules.
 *
 * @param {object} profile  {num, requestHeaders, responseHeaders, filters, resourceTypes}
 * @param {object} [options]
 * @param {{maxRules?: number, maxRegexRules?: number}} [options.limits]
 * @param {Map|Function} [options.regexSupport] pattern -> {isSupported, reason}
 * @param {string[]} [options.resourceTypes] resource types this browser supports
 * @returns {{
 *   status: 'ok'|'empty'|'blocked', rules: object[], modifications: number,
 *   appliedRowIds: string[], rowIssues: object, filterIssues: object,
 *   profileIssues: object[], ruleSources: object, regexRules: number
 * }}
 *   status "empty": nothing enabled to change; "blocked": rows are ready but a
 *   profile-level problem (filters, request types, limits) stops every rule.
 */
export function buildRules(profile, options = {}) {
  const limits = { ...DNR_LIMITS, ...options.limits };
  const supportedTypes = options.resourceTypes
    ? SUPPORTED_RESOURCE_TYPES.filter((type) => options.resourceTypes.includes(type)) : SUPPORTED_RESOURCE_TYPES;
  const rowIssues = {};
  const filterIssues = {};
  const profileIssues = [];
  const appliedRowIds = [];

  const requestHeaders = collectHeaders(profile.requestHeaders ?? [], 'request', rowIssues, appliedRowIds);
  const responseHeaders = collectHeaders(profile.responseHeaders ?? [], 'response', rowIssues, appliedRowIds);
  const modifications = requestHeaders.length + responseHeaders.length;

  if (!Number.isInteger(profile.num) || profile.num < 1 || profile.num > MAX_PROFILE_NUM) {
    profileIssues.push({ code: 'invalid_profile' });
  }

  let resourceTypes;
  if (profile.resourceTypes == null) {
    resourceTypes = RESOURCE_TYPES.filter((t) => supportedTypes.includes(t));
  } else {
    resourceTypes = RESOURCE_TYPES.filter((t) => profile.resourceTypes.includes(t) && supportedTypes.includes(t));
    if (!resourceTypes.length) profileIssues.push({ code: 'resource_types_empty' });
  }

  const filters = profile.filters ?? [];
  if (filters.length > MAX_FILTER_SLOTS) profileIssues.push({ code: 'too_many_filters', max: MAX_FILTER_SLOTS });
  const enabled = filters.map((filter, index) => ({ filter, index })).filter((f) => f.filter.enabled);
  const targets = [];
  const scope = getScope(profile, resourceTypes.some((type) => type !== 'main_frame'));
  if (profile.scopeErrors?.length) profileIssues.push({ code: 'import_scope_lost', fields: profile.scopeErrors });
  if (scope.issue && (modifications || enabled.length)) profileIssues.push({ code: scope.issue });
  if (!enabled.length && !scope.issue) {
    targets.push({ slot: 0, condition: scope.condition, filterId: null });
  }
  for (const { filter, index } of enabled) {
    const issue = validateFilter(filter, options.regexSupport);
    if (issue) {
      filterIssues[filter.id] = issue;
      continue;
    }
    if (!scope.issue) {
      targets.push({
        slot: index + 1,
        condition: { ...scope.condition, [filter.type]: filter.pattern.trim() },
        filterId: filter.id,
      });
    }
  }
  if (Object.keys(filterIssues).length) profileIssues.push({ code: 'no_valid_filters' });

  const compiledTargets = ruleTargets(targets, resourceTypes);
  const guardHttp = scope.guardHttp && modifications > 0;
  const regexRules = compiledTargets.filter((t) => 'regexFilter' in t.condition).length + Number(Boolean(guardHttp));
  if (compiledTargets.length > limits.maxRules) {
    profileIssues.push({ code: 'too_many_rules', count: compiledTargets.length, max: limits.maxRules });
  }
  if (regexRules > limits.maxRegexRules) {
    profileIssues.push({ code: 'too_many_regex_rules', count: regexRules, max: limits.maxRegexRules });
  }

  const result = {
    status: 'empty', rules: [], modifications: 0, appliedRowIds: [],
    rowIssues, filterIssues, profileIssues, ruleSources: {}, regexRules, origins: [],
  };
  if (profileIssues.length) {
    result.status = 'blocked';
    return result;
  }

  if (!modifications) return result;

  for (const target of compiledTargets) {
    const id = ruleIdFor(profile.num, target.slot);
    const action = { type: 'modifyHeaders' };
    if (requestHeaders.length) action.requestHeaders = requestHeaders.map((h) => ({ ...h }));
    if (responseHeaders.length) action.responseHeaders = responseHeaders.map((h) => ({ ...h }));
    result.rules.push({
      id,
      priority: 1,
      action,
      condition: target.condition,
    });
    result.ruleSources[id] = target.filterId;
  }
  if (guardHttp) {
    // A DNR condition accepts one URL or regex filter. An allow rule suppresses
    // this extension's lower-priority modifications on HTTP, even if an
    // HTTP requesting-site grant also happens to cover the destination.
    result.rules.push({
      id: ruleIdFor(profile.num, NAVIGATION_SLOT_OFFSET),
      priority: 2,
      action: { type: 'allow' },
      condition: { regexFilter: '^http://', requestDomains: scope.condition.requestDomains, resourceTypes },
    });
  }
  const hasRequesters = compiledTargets.some(({ condition }) => condition.initiatorDomains);
  result.origins = [...new Set([
    ...scope.destinationOrigins, ...(hasRequesters ? scope.requestingOrigins ?? [] : []),
  ])];
  result.initiatorDomains = hasRequesters ? scope.condition.initiatorDomains : [];
  result.httpsOnly = Boolean(scope.httpsOnly);
  result.plaintext = Boolean(scope.plaintext);
  result.credentialBreadth = hasRequesters && Boolean(scope.credentialBreadth);
  result.status = 'ok';
  result.modifications = modifications;
  result.appliedRowIds = appliedRowIds;
  return result;
}

/** Text for the toolbar badge: a count, or "999+" when it does not fit. */
export function badgeCount(n) {
  return n > 999 ? '999+' : String(n);
}

/**
 * An unverifiable or failed Chrome update takes precedence over the requested state.
 */
export function summarizeStatus({ paused, hasAccess, build, applyError, unverified }) {
  if (unverified) return { mode: 'unverified', badgeText: '!', count: null };
  if (applyError) return { mode: 'error', badgeText: '!', count: 0 };
  if (paused) return { mode: 'paused', badgeText: 'OFF', count: 0 };
  if (build.status === 'blocked') return { mode: 'blocked', badgeText: '!', count: 0 };
  if (!hasAccess && build.status === 'ok') return { mode: 'no_access', badgeText: 'OFF', count: 0 };
  if (build.status === 'ok' && build.modifications > 0) {
    return { mode: 'active', badgeText: badgeCount(build.modifications), count: build.modifications };
  }
  return { mode: 'idle', badgeText: '', count: 0 };
}
