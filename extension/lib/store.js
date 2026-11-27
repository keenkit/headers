// Pages edit drafts. Only the worker writes settings, with a comparison against
// the page's last saved copy to catch edits from another open extension page.
import { STATE_KEY, normalizeState, canonicalJson } from './model.js';
import { STATUS_KEY, readState, readStatus, localizedProfileName, retryRules } from './storage.js';

export async function openStore({ onExternalChange, onStatus }) {
  let observed;
  const initial = new Map();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (observed) observed(changes, area);
    else if (area === 'local' && changes[STATE_KEY]) initial.set(STATE_KEY, changes[STATE_KEY].newValue);
    else if (area === 'session' && changes[STATUS_KEY]) initial.set(STATUS_KEY, changes[STATUS_KEY].newValue ?? null);
  });
  const [{ raw, state: loaded }, loadedStatus] = await Promise.all([readState(), readStatus().catch(() => null)]);
  let state = initial.has(STATE_KEY)
    ? normalizeState(initial.get(STATE_KEY), { defaultName: localizedProfileName }) : loaded;
  let status = initial.has(STATUS_KEY) ? initial.get(STATUS_KEY) : loadedStatus;
  let lastWritten = canonicalJson(state);
  let expected = (initial.has(STATE_KEY) ? initial.get(STATE_KEY) : raw) ? lastWritten : null;
  let pending = null;
  let timer = null;
  let writing = Promise.resolve();
  let saveError = null;
  let saving = false;
  let failedReportRevision = null;

  function flush() {
    clearTimeout(timer);
    timer = null;
    const snapshot = structuredClone(state);
    const json = canonicalJson(snapshot);
    const save = async () => {
      if (json === lastWritten) {
        if (saveError === 'write') {
          saveError = null;
          onStatus?.();
        }
        return saveError !== 'conflict';
      }
      pending = json;
      saving = true;
      saveError = null;
      onStatus?.();
      let ok = false;
      try {
        const result = await chrome.runtime.sendMessage({ type: 'saveState', expected, state: snapshot });
        ok = result?.ok === true;
        if (ok) {
          lastWritten = json;
          expected = json;
        } else {
          saveError = result?.conflict ? 'conflict' : 'write';
        }
      } catch {
        saveError = 'write';
      } finally {
        pending = null;
        saving = false;
        onStatus?.();
      }
      return ok;
    };
    writing = writing.then(save, save);
    return writing;
  }

  observed = (changes, area) => {
    if (area === 'local' && changes[STATE_KEY]) {
      const next = normalizeState(changes[STATE_KEY].newValue, { defaultName: localizedProfileName });
      const json = canonicalJson(next);
      if (json === pending || json === lastWritten) return;
      if (canonicalJson(state) !== lastWritten) {
        saveError = 'conflict';
        onStatus?.();
        return;
      }
      lastWritten = json;
      expected = json;
      state = next;
      onExternalChange?.();
    } else if (area === 'session' && changes[STATUS_KEY]) {
      status = changes[STATUS_KEY].newValue ?? null;
      failedReportRevision = null;
      onStatus?.();
    }
  };
  initial.clear();

  addEventListener('pagehide', () => { if (timer) flush(); });

  return {
    get state() { return state; },
    get status() { return status; },
    get saving() { return saving; },
    get saveError() { return saveError; },
    get reportFailed() { return failedReportRevision === state.revision; },
    async refreshStatus() {
      const { revision } = state;
      let result;
      try {
        result = await retryRules();
      } catch {
        // The page still offers a retry if the worker is unavailable.
      }
      if (state.revision === revision) failedReportRevision = result?.ok === true ? null : revision;
      onStatus?.();
    },
    save(delay = 200) {
      clearTimeout(timer);
      timer = setTimeout(flush, delay);
    },
    flush,
  };
}
