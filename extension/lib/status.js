// Only a report for the requested revision can confirm a change or a pause.
import { t } from './dom.js';

export function describeStatus({ state, status, saveError, reportFailed }) {
  const view = { text: t('statusWorking'), tone: 'muted', mode: 'pending' };
  if (status?.mode === 'unverified') {
    return { text: t('statusUnverified'), tone: 'error', mode: 'unverified' };
  }
  if (saveError) return { text: t(saveError === 'conflict' ? 'statusConflict' : 'statusSaveError'), tone: 'error', mode: saveError };
  const confirmedError = status?.mode === 'error' && (status.revision === state.revision || status.revision === null);
  if (reportFailed && !confirmedError || status?.mode === 'report_error' && status.revision === state.revision) {
    return { text: t('statusReportFailed'), tone: 'error', mode: 'report_error' };
  }
  if (!status || status.revision !== state.revision && !confirmedError) return view;

  const { mode, count } = status;
  switch (mode) {
    case 'paused': return { text: t('statusPaused'), tone: 'muted', mode };
    case 'no_access': return { text: t('statusNoAccess'), tone: 'warn', mode };
    case 'error': return { text: t('statusError'), tone: 'error', mode };
    case 'blocked': return { text: t('statusBlocked'), tone: 'error', mode };
    case 'active': return { text: t(count === 1 ? 'statusActiveOne' : 'statusActiveMany', [count]), tone: 'active', mode };
    case 'idle': return { text: t(state.appliedProfile ? 'statusIdle' : 'statusGetStarted'), tone: 'muted', mode };
    default: return view;
  }
}

export function renderRuleStatus(store, els) {
  const view = describeStatus(store);
  els.status.textContent = view.text;
  els.status.dataset.tone = view.tone;
  els.access.hidden = view.mode !== 'no_access';
  els.paused.hidden = view.mode !== 'paused';
  els.error.hidden = !['error', 'unverified', 'pending', 'report_error'].includes(view.mode);
  els.ruleWarning.hidden = view.mode !== 'unverified';
  els.ruleError.hidden = view.mode !== 'error';
  els.disableHelp.hidden = !['unverified', 'report_error'].includes(view.mode);
  els.retrySave.hidden = store.saveError !== 'write';
  els.reload.hidden = store.saveError !== 'conflict';
  els.pause.checked = view.mode === 'paused';
  els.pause.disabled = store.saving || ['pending', 'unverified', 'report_error'].includes(view.mode) || Boolean(store.saveError);
}

export function wireStatus(store, els, render) {
  els.retrySave.addEventListener('click', store.flush);
  els.disableHelp.addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/' }));
  els.reload.addEventListener('click', () => location.reload());
  els.retryRules.addEventListener('click', async () => {
    els.retryRules.disabled = true;
    try {
      if (!store.saveError || await store.flush()) await store.refreshStatus();
    } finally {
      els.retryRules.disabled = false;
      render();
    }
  });
  if (!store.status || store.status.revision !== store.state.revision || store.status.mode === 'pending') {
    store.refreshStatus();
  }
}
