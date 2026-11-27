// Service worker: keeps Chrome's dynamic rules equal to the active profile.
// It runs whenever the extension starts, the stored settings change or site
// access changes. It makes no network requests.

import { buildRules, summarizeStatus, DNR_LIMITS, RESOURCE_TYPES, parseRuleId } from './lib/rules.js';
import { STATE_KEY, normalizeState, canonicalJson } from './lib/model.js';
import { STATUS_KEY, readState, writeState, hasSiteAccess } from './lib/storage.js';

const dnr = chrome.declarativeNetRequest;
const t = (key, subs) => chrome.i18n.getMessage(key, subs);

const BADGE_COLORS = {
  active: '#0f766e',
  idle: '#0f766e',
  paused: '#5f6368',
  no_access: '#5f6368',
  blocked: '#b42318',
  error: '#b42318',
  unverified: '#b42318',
  report_error: '#b42318',
  pending: '#5f6368',
};

function liveLimits() {
  return {
    maxRules: dnr.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES ?? DNR_LIMITS.maxRules,
    maxRegexRules: dnr.MAX_NUMBER_OF_REGEX_RULES ?? DNR_LIMITS.maxRegexRules,
  };
}

function supportedResourceTypes() {
  const known = dnr.ResourceType ? Object.values(dnr.ResourceType) : null;
  return known ? RESOURCE_TYPES.filter((type) => known.includes(type)) : RESOURCE_TYPES;
}

// isRegexSupported results, kept while the worker lives.
const regexCache = new Map();

async function checkRegexes(profile) {
  const results = new Map();
  for (const filter of profile.filters) {
    const pattern = filter.pattern.trim();
    if (!filter.enabled || filter.type !== 'regexFilter' || !pattern || results.has(pattern)) continue;
    let result = regexCache.get(pattern);
    if (!result) {
      try {
        result = await dnr.isRegexSupported({ regex: pattern, isCaseSensitive: false });
      } catch {
        result = { isSupported: true }; // Chrome still validates the rule when it is added.
      }
      if (regexCache.size > 500) regexCache.clear();
      regexCache.set(pattern, result);
    }
    results.set(pattern, result);
  }
  return results;
}

function titleFor(summary, profileName) {
  switch (summary.mode) {
    case 'active':
      return t(summary.count === 1 ? 'titleActiveOne' : 'titleActiveMany', [String(summary.count), profileName]);
    case 'paused': return t('titlePaused');
    case 'no_access': return t('titleNoAccess');
    case 'blocked': return t('titleBlocked', [profileName]);
    case 'pending': return t('titlePending');
    case 'unverified': return t('titleUnverified');
    case 'report_error': return t('statusReportFailed');
    case 'error': return t('titleError');
    default: return t('titleIdle', [profileName]);
  }
}

async function showBadge(summary, profileName) {
  await chrome.action.setBadgeText({ text: summary.badgeText });
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS[summary.mode] });
  if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: '#ffffff' });
  await chrome.action.setTitle({ title: titleFor(summary, profileName) });
  if (await chrome.action.getBadgeText({}) !== summary.badgeText) throw new Error('Badge verification failed');
}

async function retryReport(write) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await write();
      return true;
    } catch {
      // A failed report is surfaced to the page if both attempts fail.
    }
  }
  return false;
}

function publishStatus(state, summary, rules, error) {
  return retryReport(() => chrome.storage.session.set({
    [STATUS_KEY]: {
      mode: summary.mode, count: summary.count, profileId: state?.appliedProfile?.id ?? null,
      revision: state?.revision ?? null, rules, error,
    },
  }));
}

async function clearRules() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const rules = await dnr.getDynamicRules();
      if (!rules.length) return true;
      await dnr.updateDynamicRules({ removeRuleIds: rules.map((rule) => rule.id) });
      if (!(await dnr.getDynamicRules()).length) return true;
    } catch {
      // Chrome's update is atomic. Read back and retry the removal once.
    }
  }
  return false;
}

const reviews = new Set();
const pending = { mode: 'pending', badgeText: '…', count: null };

async function pruneGrants(needed) {
  const { origins = [] } = await chrome.permissions.getAll();
  const obsolete = origins.filter((origin) => !needed.includes(origin));
  if (!obsolete.length) return true;
  if (!await clearRules()) return false;
  await chrome.permissions.remove({ origins: obsolete });
  const remaining = await chrome.permissions.getAll();
  if (remaining.origins?.some((origin) => !needed.includes(origin))) throw new Error('Site access removal was not verified');
  return true;
}

async function applyOnce() {
  let state;
  let build = { status: 'empty' };
  let hasAccess = false;
  let wanted = [];
  let error = null;
  let verified = false;
  try {
    ({ state } = await readState());
    const name = state.appliedProfile?.name.trim() || t('untitledProfile');
    const [pendingBadge] = await Promise.all([
      retryReport(() => showBadge(pending, name)),
      publishStatus(state, pending, null, null),
    ]);
    if (reviews.size) {
      const cleared = await clearRules();
      if (cleared) return { ok: false, cleared };
    } else {
      const profile = state.appliedProfile;
      if (profile) {
        const regexSupport = await checkRegexes(profile);
        build = buildRules(profile, { regexSupport, limits: liveLimits(), resourceTypes: supportedResourceTypes() });
        if ((build.plaintext || build.credentialBreadth) && !state.reviewAcknowledged) build.status = 'blocked';
      }
      const needed = build.status === 'ok' ? build.origins : [];
      if (await pruneGrants(needed)) {
        if (!state.paused && build.status === 'ok') hasAccess = await hasSiteAccess(needed);
        if (hasAccess) {
          if (!pendingBadge) throw new Error('Pending badge unavailable');
          wanted = build.rules;
        }

        if (!wanted.length) {
          verified = await clearRules();
        } else {
          const existing = await dnr.getDynamicRules();
          await dnr.updateDynamicRules({ removeRuleIds: existing.map((rule) => rule.id), addRules: wanted });
          const installed = await dnr.getDynamicRules();
          const ids = new Set(installed.map((rule) => rule.id));
          if (ids.size !== wanted.length || wanted.some((rule) => !ids.has(rule.id))) throw new Error('Rule verification failed');
          verified = true;
        }
      }
    }
  } catch (failure) {
    const match = /Rule with id (\d+)/.exec(failure.message);
    error = { slot: match ? parseRuleId(Number(match[1])).slot : null };
    wanted = [];
    verified = await clearRules();
  }

  let summary = summarizeStatus({ paused: state?.paused, hasAccess, build, applyError: error, unverified: !verified });
  const name = state?.appliedProfile?.name.trim() || t('untitledProfile');
  const badgeOk = await retryReport(() => showBadge(summary, name));
  if (!badgeOk && verified) {
    summary = { mode: 'report_error', badgeText: '!', count: null };
    await retryReport(() => showBadge(summary, name));
  }
  const statusOk = await publishStatus(state, summary, verified ? wanted.length : null, error);
  return {
    ok: verified && !error && badgeOk && statusOk,
    cleared: verified && !wanted.length,
    mode: summary.mode,
    revision: state?.revision,
  };
}

let running = null;
let again = false;

/** Runs applyOnce, coalescing calls that arrive while one is in progress. */
function scheduleApply() {
  again = true;
  running ??= (async () => {
    let result;
    while (again) {
      again = false;
      try {
        result = await applyOnce();
      } catch (error) {
        console.error('KeenKit Headers: could not apply the rules.', error);
        result = { ok: false, cleared: false };
      }
    }
    running = null;
    return result;
  })();
  return running;
}

// Serialize updates from the popup and editor to reject stale writes.
let stateWrites = Promise.resolve();

function queueWrite(fn) {
  const next = stateWrites.then(fn);
  stateWrites = next.catch(() => {});
  return next;
}

chrome.runtime.onInstalled.addListener(() => {
  queueWrite(async () => {
    const { raw, state } = await readState();
    if (canonicalJson(raw) !== canonicalJson(state)) await writeState(state);
  }).catch((error) => console.error('KeenKit Headers: could not prepare the settings.', error)).finally(scheduleApply);
});
chrome.runtime.onStartup.addListener(scheduleApply);
chrome.storage.onChanged.addListener((changes, area) => {
  const change = changes[STATE_KEY];
  if (area === 'local' && change && (
    change.newValue?.revision !== change.oldValue?.revision
    || change.newValue?.schemaVersion !== change.oldValue?.schemaVersion
  )) scheduleApply();
});
chrome.permissions.onAdded.addListener(scheduleApply);
chrome.permissions.onRemoved.addListener(scheduleApply);
// Suspend rules before a permission request can widen the active grants.
// A disconnected editor releases the hold, even if it closes during review.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'site-review' || port.sender?.id !== chrome.runtime.id) return;
  port.onMessage.addListener((message) => {
    if (message === 'prepare' && !reviews.has(port)) {
      reviews.add(port);
      scheduleApply().then(({ cleared }) => port.postMessage({ type: 'prepared', ok: cleared })).catch(() => {});
    } else if (message === 'finish' && reviews.delete(port)) {
      scheduleApply().then(({ mode, revision }) => port.postMessage({ type: 'finished', mode, revision })).catch(() => {});
    }
  });
  port.onDisconnect.addListener(() => {
    if (reviews.delete(port)) scheduleApply();
  });
});
chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (request.type === 'retryRules') {
    scheduleApply().then(({ ok }) => respond({ ok }));
    return true;
  }
  if (request.type !== 'saveState') return false;
  queueWrite(async () => {
    const { raw, state } = await readState();
    const current = raw ? canonicalJson(state) : null;
    if (current !== request.expected) return { ok: false, conflict: true };
    await writeState(normalizeState(request.state));
    return { ok: true };
  }).then(respond, () => respond({ ok: false }));
  return true;
});

// Dynamic rules can persist between browser and worker restarts.
scheduleApply();
