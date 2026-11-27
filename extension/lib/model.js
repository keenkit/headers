// Data model of the stored settings. Pure module (no chrome.* calls).
//
// chrome.storage.local holds one key, "state":
//   { schemaVersion, profiles: Profile[], appliedProfile, activeProfileId, paused, revision }
//   Profile = { id, num, name, requestHeaders: Row[], responseHeaders: Row[],
//               filters: Filter[], resourceTypes: null | string[], scope settings }
//   Row     = { id, enabled, name, value, operation: 'set' | 'append' | 'remove' }
//   Filter  = { id, enabled, type: 'urlFilter' | 'regexFilter', pattern }
// `num` is a small stable integer that the rule engine turns into rule ids.
// resourceTypes null means "every resource type".
//
// Room for later versions (not built): per-profile site lists for automatic
// switching would sit next to `filters`; per-tab rules would use session rules
// and need no stored data; schemaVersion drives migrations in normalizeState().

import { MAX_PROFILE_NUM, OPERATIONS, RESOURCE_TYPES } from './rules.js';

import { SCOPE_MODES } from './scope.js';

export const SCHEMA_VERSION = 2;
export const STATE_KEY = 'state';
export const MODEL_LIMITS = Object.freeze({ rowsPerList: 100, filters: 50, profileName: 80 });

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function newId() {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}

export const defaultProfileName = (n) => `Profile ${n}`;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asString = (v) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

function uniqueId(raw, ids, idGen) {
  if (typeof raw === 'string' && ID_PATTERN.test(raw) && !ids.has(raw)) {
    ids.add(raw);
    return raw;
  }
  let id;
  do id = idGen(); while (ids.has(id));
  ids.add(id);
  return id;
}

export function normalizeRow(raw, { idGen = newId, ids = new Set() } = {}) {
  const src = isObject(raw) ? raw : {};
  return {
    id: uniqueId(src.id, ids, idGen),
    enabled: src.enabled !== false,
    name: asString(src.name),
    value: asString(src.value),
    operation: OPERATIONS.includes(src.operation) ? src.operation : 'set',
  };
}

export function normalizeFilter(raw, { idGen = newId, ids = new Set() } = {}) {
  const src = isObject(raw) ? raw : {};
  return {
    id: uniqueId(src.id, ids, idGen),
    enabled: src.enabled !== false,
    type: typeof src.type === 'string' ? src.type : '',
    pattern: typeof src.pattern === 'string' ? src.pattern : '',
  };
}

export function normalizeProfile(raw, { idGen = newId, ids = new Set(), name } = {}) {
  const src = isObject(raw) ? raw : {};
  const opts = { idGen, ids };
  const list = (v, max, fn) => (Array.isArray(v) ? v.filter(isObject).slice(0, max).map((x) => fn(x, opts)) : []);
  const scopeErrors = Array.isArray(src.scopeErrors) ? src.scopeErrors.filter((key) => typeof key === 'string') : [];
  const badFilters = src.filters !== undefined && (!Array.isArray(src.filters)
    || src.filters.length > MODEL_LIMITS.filters || src.filters.some((entry) => !isObject(entry)));
  const badTypes = src.resourceTypes != null && (!Array.isArray(src.resourceTypes)
    || src.resourceTypes.some((type) => !RESOURCE_TYPES.includes(type)));
  if (badFilters) scopeErrors.push('filters');
  if (badTypes) scopeErrors.push('resourceTypes');
  for (const [key, limit] of [['destinationHosts', 5200], ['initiatorHosts', 5200], ['destinationOrigin', 300]]) {
    if (typeof src[key] === 'string' && src[key].length > limit) scopeErrors.push(key);
  }
  return {
    id: uniqueId(src.id, ids, idGen),
    num: Number.isInteger(src.num) && src.num >= 1 && src.num <= MAX_PROFILE_NUM ? src.num : null,
    name: (typeof src.name === 'string' ? src.name : name ?? '').slice(0, MODEL_LIMITS.profileName),
    requestHeaders: list(src.requestHeaders, MODEL_LIMITS.rowsPerList, normalizeRow),
    responseHeaders: list(src.responseHeaders, MODEL_LIMITS.rowsPerList, normalizeRow),
    filters: list(src.filters, MODEL_LIMITS.filters, normalizeFilter),
    scopeMode: SCOPE_MODES.includes(src.scopeMode) ? src.scopeMode : '',
    destinationHosts: typeof src.destinationHosts === 'string' ? src.destinationHosts.slice(0, 5200) : '',
    initiatorHosts: typeof src.initiatorHosts === 'string' ? src.initiatorHosts.slice(0, 5200) : '',
    destinationOrigin: typeof src.destinationOrigin === 'string' ? src.destinationOrigin.slice(0, 300) : '',
    ...(src.credentialValues === true ? { credentialValues: true } : {}),
    scopeErrors: [...new Set(scopeErrors)].slice(0, 50),
    resourceTypes: Array.isArray(src.resourceTypes)
      ? RESOURCE_TYPES.filter((t) => src.resourceTypes.includes(t))
      : null,
  };
}

/** Gives every profile a unique `num`, keeping valid existing ones. */
function assignNums(profiles) {
  const used = new Set();
  for (const p of profiles) {
    if (p.num != null && !used.has(p.num)) used.add(p.num);
    else p.num = null;
  }
  let next = 1;
  for (const p of profiles) {
    if (p.num != null) continue;
    while (used.has(next)) next += 1;
    p.num = next;
    used.add(next);
  }
}

export function createProfile(state, { name, idGen = newId } = {}) {
  const ids = collectIds(state);
  const profile = normalizeProfile({ name: name ?? '' }, { idGen, ids });
  const used = new Set(state.profiles.map((p) => p.num));
  let num = 1;
  while (used.has(num)) num += 1;
  profile.num = num;
  return profile;
}

/**
 * Repairs anything loaded from storage into a valid state. Never throws, and
 * normalizeState(normalizeState(x)) equals normalizeState(x).
 */
export function normalizeState(raw, { idGen = newId, defaultName = defaultProfileName } = {}) {
  const src = isObject(raw) ? raw : {};
  const ids = new Set();
  const list = Array.isArray(src.profiles) ? src.profiles.filter(isObject) : [];
  const profiles = list.map((p, i) => normalizeProfile(p, { idGen, ids, name: defaultName(i + 1) }));
  if (!profiles.length) profiles.push(normalizeProfile({ name: defaultName(1) }, { idGen, ids }));
  assignNums(profiles);
  // Earlier releases could install rules without a reviewed scope. Keep those
  // profiles as drafts. Only a current-version Apply creates a live snapshot.
  const draft = src.schemaVersion === SCHEMA_VERSION && profiles.find((p) => p.id === src.activeProfileId);
  const appliedProfile = draft && isObject(src.appliedProfile) && src.appliedProfile.id === draft.id
    ? normalizeProfile(src.appliedProfile, { idGen }) : null;
  return {
    schemaVersion: SCHEMA_VERSION,
    profiles,
    activeProfileId: appliedProfile?.id ?? null,
    appliedProfile,
    ...(appliedProfile && src.reviewAcknowledged === true ? { reviewAcknowledged: true } : {}),
    paused: src.paused === true,
    revision: typeof src.revision === 'string' && ID_PATTERN.test(src.revision) ? src.revision : '',
  };
}

function collectIds(state) {
  const ids = new Set();
  for (const p of state.profiles) {
    ids.add(p.id);
    for (const item of [...p.requestHeaders, ...p.responseHeaders, ...p.filters]) ids.add(item.id);
  }
  return ids;
}

/** JSON with object keys sorted. chrome.storage returns objects with sorted keys,
 * so this is how to tell whether two stored values are the same. */
export function canonicalJson(value) {
  return JSON.stringify(value, (key, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
    : v));
}

export function getProfile(state, id) {
  return state.profiles.find((p) => p.id === id) ?? null;
}

export function activeProfile(state) {
  return getProfile(state, state.activeProfileId) ?? state.profiles[0];
}

// The helpers below change `state` in place (callers own a working copy) and
// return the item they created, or a boolean for "something changed".

export function addRow(state, profile, direction, fields = {}, { idGen = newId } = {}) {
  const list = direction === 'response' ? profile.responseHeaders : profile.requestHeaders;
  if (list.length >= MODEL_LIMITS.rowsPerList) return null;
  const row = normalizeRow({ ...fields, id: undefined }, { idGen, ids: collectIds(state) });
  list.push(row);
  return row;
}

export function addFilter(state, profile, fields = {}, { idGen = newId } = {}) {
  if (profile.filters.length >= MODEL_LIMITS.filters) return null;
  const filter = normalizeFilter({ type: 'urlFilter', ...fields, id: undefined }, { idGen, ids: collectIds(state) });
  profile.filters.push(filter);
  return filter;
}

export function addProfile(state, { name, idGen = newId } = {}) {
  const profile = createProfile(state, { name, idGen });
  state.profiles.push(profile);
  return profile;
}

/** Copies a profile (new ids and num) and inserts it right after the original. */
export function duplicateProfile(state, profileId, { name, idGen = newId } = {}) {
  const index = state.profiles.findIndex((p) => p.id === profileId);
  if (index < 0) return null;
  const source = state.profiles[index];
  const copy = createProfile(state, { name: name ?? source.name, idGen });
  const ids = collectIds(state);
  ids.add(copy.id);
  const strip = (item) => ({ ...item, id: undefined });
  copy.requestHeaders = source.requestHeaders.map((r) => normalizeRow(strip(r), { idGen, ids }));
  copy.responseHeaders = source.responseHeaders.map((r) => normalizeRow(strip(r), { idGen, ids }));
  copy.filters = source.filters.map((f) => normalizeFilter(strip(f), { idGen, ids }));
  copy.resourceTypes = source.resourceTypes ? [...source.resourceTypes] : null;
  copy.scopeMode = source.scopeMode;
  copy.destinationHosts = source.destinationHosts;
  copy.initiatorHosts = source.initiatorHosts;
  copy.destinationOrigin = source.destinationOrigin;
  if (source.credentialValues) copy.credentialValues = true;
  copy.scopeErrors = [...source.scopeErrors];
  state.profiles.splice(index + 1, 0, copy);
  return copy;
}

/** Deletes a profile; the last profile cannot be deleted. Clears the applied snapshot when deleting it. */
export function deleteProfile(state, profileId) {
  const index = state.profiles.findIndex((p) => p.id === profileId);
  if (index < 0 || state.profiles.length <= 1) return false;
  state.profiles.splice(index, 1);
  if (state.activeProfileId === profileId) {
    state.activeProfileId = null;
    state.appliedProfile = null;
    delete state.reviewAcknowledged;
    state.revision = newId();
  }
  return true;
}

export function moveProfile(state, profileId, delta) {
  const from = state.profiles.findIndex((p) => p.id === profileId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= state.profiles.length) return false;
  const [profile] = state.profiles.splice(from, 1);
  state.profiles.splice(to, 0, profile);
  return true;
}

/** Adds imported profiles (already normalized, ids may clash) with fresh ids and nums. */
export function addImportedProfiles(state, profiles, { idGen = newId } = {}) {
  const added = [];
  const ids = collectIds(state);
  const used = new Set(state.profiles.map((profile) => profile.num));
  const strip = (item) => ({ ...item, id: undefined });
  let num = 1;
  for (const p of profiles) {
    const fresh = normalizeProfile({
      ...p,
      id: undefined,
      requestHeaders: p.requestHeaders.map(strip),
      responseHeaders: p.responseHeaders.map(strip),
      filters: p.filters.map(strip),
    }, { idGen, ids });
    while (used.has(num)) num += 1;
    fresh.num = num;
    num += 1;
    state.profiles.push(fresh);
    added.push(fresh);
  }
  return added;
}


export function applyProfile(state, profile, { acknowledged = false } = {}) {
  state.appliedProfile = structuredClone(profile);
  state.activeProfileId = profile.id;
  if (acknowledged) state.reviewAcknowledged = true;
  else delete state.reviewAcknowledged;
  state.revision = newId();
}

export function setPaused(state, paused) {
  if (paused === state.paused) return;
  state.paused = paused;
  state.revision = newId();
}
