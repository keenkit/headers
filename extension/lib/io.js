// Import and export. Pure module (no chrome.* calls, no DOM).
//
// Our format:  { format: "keenkit-headers", version: 2, exportedAt, profiles: [...] }
// Also read, best effort: the JSON exported by other header tools, an array of
//   { title, headers: [{enabled, name, value}], respHeaders: [...],
//     urlFilters: [{enabled, urlRegex}] }
// Every import returns a report of what was imported and what was skipped.

import { getScope, SCOPE_MODES } from './scope.js';
import { OPERATIONS, validateFilter } from './rules.js';
import { MODEL_LIMITS, normalizeProfile, newId, defaultProfileName } from './model.js';

export const EXPORT_FORMAT = 'keenkit-headers';
// Older readers would drop the new scope fields. They must reject these exports.
export const EXPORT_VERSION = 2;
export const MAX_EXTERNAL_IMPORT_BYTES = 2 * 1024 * 1024;
// Chrome's local storage quota is 10 MiB. A compact export drops internal IDs
// and the applied copy, leaving room for the small file envelope.
export const MAX_IMPORT_BYTES = 12 * 1024 * 1024;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asString = (v) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

export function exportData(profiles, { now = new Date(), redact = false } = {}) {
  const rowOut = ({ enabled, name, value, operation }) => ({
    enabled: redact && operation !== 'remove' ? false : enabled,
    name,
    value: redact ? '' : value,
    operation,
  });
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: now.toISOString(),
    profiles: profiles.map((p) => ({
      name: p.name,
      requestHeaders: p.requestHeaders.map(rowOut),
      responseHeaders: p.responseHeaders.map(rowOut),
      filters: p.filters.map(({ enabled, type, pattern }) => ({ enabled, type, pattern })),
      resourceTypes: p.resourceTypes ? [...p.resourceTypes] : null,
      scopeMode: p.scopeMode,
      destinationHosts: p.destinationHosts,
      initiatorHosts: p.initiatorHosts,
      destinationOrigin: p.destinationOrigin,
      ...(p.credentialValues ? { credentialValues: true } : {}),
      scopeErrors: p.scopeErrors,
    })),
  };
}

export function exportFileName(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `keenkit-headers-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
}

function fail(code) {
  return { ok: false, error: { code }, profiles: [], notes: [] };
}

function countAndTrim(list, max, notes, profile, code) {
  if (list.length > max) {
    notes.push({ code, profile, max });
    return list.slice(0, max);
  }
  return list;
}

const OWN_KEYS = new Set([
  'id', 'num', 'name', 'requestHeaders', 'responseHeaders', 'filters', 'resourceTypes',
  'scopeMode', 'destinationHosts', 'initiatorHosts', 'destinationOrigin', 'scopeErrors', 'credentialValues',
]);
const OTHER_KEYS = new Set(['title', 'name', 'headers', 'respHeaders', 'urlFilters', 'shortTitle', 'backgroundColor']);
const OTHER_ROW_KEYS = new Set(['id', 'name', 'value', 'enabled', 'comment']);
const ROW_KEYS = new Set([...OTHER_ROW_KEYS, 'operation']);
const FILTER_KEYS = new Set(['id', 'enabled', 'type', 'pattern']);
const OTHER_FILTER_KEYS = new Set(['enabled', 'urlRegex']);
const OPTIONAL_OTHER_FILTERS = new Set(['excludeUrlFilters', 'tabFilters']);
const inactiveField = (key, value) => OPTIONAL_OTHER_FILTERS.has(key) && Array.isArray(value)
  && value.every((entry) => isObject(entry) && entry.enabled === false);

function unsupportedKeys(raw, known) {
  return Object.entries(raw).filter(([key, value]) => !known.has(key) && !inactiveField(key, value))
    .map(([key]) => key);
}

function collectionErrors(entries, known, key, limit) {
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || entries.length > limit) return [key];
  return entries.some((f) => !isObject(f) || (f.enabled !== false
    && (unsupportedKeys(f, known).length || f.enabled !== undefined && f.enabled !== true)))
    ? [key] : [];
}

export function disableImportedRows(profile) {
  for (const row of [...profile.requestHeaders, ...profile.responseHeaders]) row.enabled = false;
}

function finishImport(raw, unsupported, notes, ctx) {
  const profile = normalizeProfile(raw, { idGen: ctx.idGen, ids: ctx.ids });
  const invalidFilter = profile.filters.some((filter) => filter.enabled && validateFilter(filter));
  const invalidTypes = Array.isArray(profile.resourceTypes) && !profile.resourceTypes.length;
  profile.scopeErrors = [...new Set([
    ...profile.scopeErrors, ...unsupported, ...ctx.wrapperErrors,
    ...(invalidFilter ? ['filters'] : []), ...(invalidTypes ? ['resourceTypes'] : []),
  ])].slice(0, 50);
  const hasEnabledRows = [...profile.requestHeaders, ...profile.responseHeaders].some((row) => row.enabled);
  if (profile.scopeErrors.length || hasEnabledRows && getScope(profile).issue) {
    disableImportedRows(profile);
    notes.push({ code: 'rows_switched_off', profile: profile.name });
  }
  return { profile, notes };
}

/** A profile in our own format (inside our file, or a bare list of them). */
function fromOwn(raw, index, ctx) {
  const notes = [];
  const name = ctx.nativeBackup && typeof raw.name === 'string' ? raw.name : asString(raw.name).trim() || ctx.defaultName(index + 1);
  const keepNamed = (rows, kind) => {
    const list = Array.isArray(rows) ? rows.filter(isObject) : [];
    if (ctx.nativeBackup) return countAndTrim(list, MODEL_LIMITS.rowsPerList, notes, name, 'truncated_rows');
    const named = list.filter((r) => asString(r.name).trim());
    if (named.length < list.length) notes.push({ code: 'skipped_unnamed_rows', profile: name, count: list.length - named.length, kind });
    return countAndTrim(named, MODEL_LIMITS.rowsPerList, notes, name, 'truncated_rows');
  };
  const requestHeaders = keepNamed(raw.requestHeaders, 'request');
  const responseHeaders = keepNamed(raw.responseHeaders, 'response');
  const unsupported = [
    ...unsupportedKeys(raw, OWN_KEYS),
    ...['requestHeaders', 'responseHeaders'].flatMap((key) => {
      const rows = raw[key];
      if (Array.isArray(rows) && rows.some((r) => isObject(r) && r.enabled !== false
        && r.operation !== undefined && !OPERATIONS.includes(r.operation))) return [key];
      return collectionErrors(rows, ROW_KEYS, key, MODEL_LIMITS.rowsPerList);
    }),
    ...collectionErrors(raw.filters, FILTER_KEYS, 'filters', MODEL_LIMITS.filters),
    ...['destinationHosts', 'initiatorHosts', 'destinationOrigin']
      .filter((key) => raw[key] !== undefined && typeof raw[key] !== 'string'),
    ...(raw.scopeMode !== undefined && !SCOPE_MODES.includes(raw.scopeMode)
      ? ['scopeMode'] : []),
    ...(raw.credentialValues !== undefined && typeof raw.credentialValues !== 'boolean' ? ['credentialValues'] : []),
    ...(raw.scopeErrors !== undefined && (!Array.isArray(raw.scopeErrors)
      || raw.scopeErrors.some((key) => typeof key !== 'string')) ? ['scopeErrors'] : []),
  ];
  return finishImport({ ...raw, name, requestHeaders, responseHeaders }, unsupported, notes, ctx);
}

/** A profile in the common export format of other header tools. */
function fromOther(raw, index, ctx) {
  const notes = [];
  const name = (asString(raw.title).trim() || asString(raw.name).trim() || ctx.defaultName(index + 1))
    .slice(0, MODEL_LIMITS.profileName);
  const mapRows = (rows, kind) => {
    const list = Array.isArray(rows) ? rows.filter(isObject) : [];
    const out = [];
    let unnamed = 0;
    let emptyValues = 0;
    for (const r of list) {
      const rowName = asString(r.name).trim();
      if (!rowName) { unnamed += 1; continue; }
      const value = asString(r.value);
      if (!value) emptyValues += 1;
      out.push({ enabled: r.enabled !== false, name: rowName, value, operation: 'set' });
    }
    if (unnamed) notes.push({ code: 'skipped_unnamed_rows', profile: name, count: unnamed, kind });
    if (emptyValues) notes.push({ code: 'empty_values', profile: name, count: emptyValues });
    return countAndTrim(out, MODEL_LIMITS.rowsPerList, notes, name, 'truncated_rows');
  };
  const requestHeaders = mapRows(raw.headers, 'request');
  const responseHeaders = mapRows(raw.respHeaders, 'response');

  const filters = Array.isArray(raw.urlFilters) ? raw.urlFilters.filter(isObject).map((f) => ({
    enabled: f.enabled !== false,
    type: 'regexFilter',
    pattern: typeof f.urlRegex === 'string' ? f.urlRegex : '',
  })) : [];
  const unsupported = [
    ...unsupportedKeys(raw, OTHER_KEYS),
    ...['headers', 'respHeaders'].flatMap((key) => collectionErrors(raw[key], OTHER_ROW_KEYS, key, MODEL_LIMITS.rowsPerList)),
    ...collectionErrors(raw.urlFilters, OTHER_FILTER_KEYS, 'urlFilters', MODEL_LIMITS.filters),
  ];
  for (const key of unsupported) notes.push({ code: 'skipped_feature', profile: name, key, count: 1 });
  return finishImport({
    name, requestHeaders, responseHeaders, filters, scopeMode: filters.some((f) => f.enabled) ? 'filtered' : '',
  }, unsupported, notes, ctx);
}

const looksOwn = (p) => 'requestHeaders' in p || 'responseHeaders' in p;
const looksOther = (p) => 'headers' in p || 'respHeaders' in p || 'urlFilters' in p || 'title' in p;

/**
 * Parses an import file (text or already-parsed JSON).
 * @returns {{ok: boolean, error?: {code: string}, source?: 'keenkit'|'other', nativeBackup?: boolean,
 *            profiles: object[], notes: object[]}}
 * The profiles are normalized; give them fresh ids/nums with addImportedProfiles().
 */
export function parseImport(input, { idGen = newId, defaultName = defaultProfileName, room = Infinity } = {}) {
  let data = input;
  let bytes = 0;
  if (typeof input === 'string') {
    if (input.length > MAX_IMPORT_BYTES) return fail('import_too_large');
    bytes = new TextEncoder().encode(input).length;
    if (bytes > MAX_IMPORT_BYTES) return fail('import_too_large');
    try {
      data = JSON.parse(input.replace(/^﻿/, ''));
    } catch {
      return fail(bytes > MAX_EXTERNAL_IMPORT_BYTES ? 'import_too_large' : 'import_not_json');
    }
  }

  const nativeBackup = isObject(data) && data.format === EXPORT_FORMAT && data.version === EXPORT_VERSION;
  if (!nativeBackup && bytes > MAX_EXTERNAL_IMPORT_BYTES) return fail('import_too_large');
  let list;
  let source;
  if (isObject(data) && data.format === EXPORT_FORMAT) {
    if (!Number.isInteger(data.version) || data.version < 1) return fail('import_unrecognized');
    if (data.version > EXPORT_VERSION) return fail('import_newer_version');
    if (!Array.isArray(data.profiles)) return fail('import_unrecognized');
    list = data.profiles;
    source = 'keenkit';
  } else if (Array.isArray(data)) {
    list = data;
  } else if (isObject(data) && Array.isArray(data.profiles)) {
    list = data.profiles;
  } else if (isObject(data) && (looksOwn(data) || looksOther(data))) {
    list = [data];
  } else {
    return fail('import_unrecognized');
  }

  const items = list.filter((p) => isObject(p) && (source === 'keenkit' || looksOwn(p) || looksOther(p)));
  if (!items.length) return fail('import_empty');
  source ??= items.every(looksOwn) ? 'keenkit' : 'other';

  const notes = [];
  if (list.length > items.length) notes.push({ code: 'skipped_entries', count: list.length - items.length });
  const max = Math.max(0, room);
  if (items.length > max) notes.push({ code: 'truncated_profiles', max, count: items.length - max });

  const wrapperErrors = isObject(data) && 'profiles' in data
    ? unsupportedKeys(data, new Set(['format', 'version', 'exportedAt', 'profiles'])) : [];
  const ctx = { idGen, defaultName, ids: new Set(), wrapperErrors, nativeBackup };
  const profiles = [];
  items.slice(0, max).forEach((raw, i) => {
    const ours = source === 'keenkit' || (looksOwn(raw) && !looksOther(raw));
    const { profile, notes: own } = ours ? fromOwn(raw, i, ctx) : fromOther(raw, i, ctx);
    profiles.push(profile);
    notes.push(...own);
  });
  return { ok: true, source, nativeBackup, profiles, notes };
}
