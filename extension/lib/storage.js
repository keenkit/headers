// chrome.storage holds local settings and the worker's most recent verified report.
import { STATE_KEY, normalizeState, defaultProfileName } from './model.js';

export const STATUS_KEY = 'status';

export function localizedProfileName(n) {
  return chrome.i18n.getMessage('defaultProfileName', [String(n)]) || defaultProfileName(n);
}

export async function readState() {
  const stored = await chrome.storage.local.get(STATE_KEY);
  const raw = stored[STATE_KEY];
  return { raw, state: normalizeState(raw, { defaultName: localizedProfileName }) };
}

export function writeState(state) {
  return chrome.storage.local.set({ [STATE_KEY]: state });
}

export async function readStatus() {
  const stored = await chrome.storage.session.get(STATUS_KEY);
  return stored[STATUS_KEY] ?? null;
}

export function hasSiteAccess(origins) {
  return origins.length ? chrome.permissions.contains({ origins }) : Promise.resolve(false);
}

// Call from an extension page while the click's user activation is live.
export function requestSiteAccess(origins) {
  return origins.length ? chrome.permissions.request({ origins }) : Promise.resolve(true);
}

export function holdRulesForSiteRequest() {
  const port = chrome.runtime.connect({ name: 'site-review' });
  let connected = true;
  let reply;
  port.onMessage.addListener((message) => reply?.(message));
  port.onDisconnect.addListener(() => {
    connected = false;
    reply?.();
  });
  function send(command, response) {
    if (!connected) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => reply?.(), 3000);
      reply = (message) => {
        if (message && message.type !== response) return;
        clearTimeout(timeout);
        reply = null;
        resolve(message ?? null);
      };
      port.postMessage(command);
    });
  }
  // Keep preparation within Chrome's transient click activation. Port traffic
  // keeps the hold alive if the native permission prompt stays open.
  const ready = send('prepare', 'prepared').then((result) => result?.ok === true);
  const keepAlive = setInterval(() => {
    if (connected) port.postMessage('waiting');
  }, 15_000);
  return {
    ready,
    finish: () => send('finish', 'finished'),
    get connected() { return connected; },
    release() {
      reply?.();
      clearInterval(keepAlive);
      if (connected) {
        connected = false;
        port.disconnect();
      }
    },
  };
}

export function retryRules() {
  return chrome.runtime.sendMessage({ type: 'retryRules' });
}
