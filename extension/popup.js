import { h, t, localize, displayName, icon } from './lib/dom.js';
import { openStore } from './lib/store.js';
import { activeProfile, getProfile, addRow, MODEL_LIMITS, setPaused, canonicalJson } from './lib/model.js';
import { buildRules } from './lib/rules.js';
import { renderRuleStatus, wireStatus } from './lib/status.js';
import { requestSiteAccess } from './lib/storage.js';
import { rowEditor } from './lib/editor.js';

const $ = (id) => document.getElementById(id);
const els = {
  pause: $('pause'),
  status: $('status'),
  access: $('access'),
  accessButton: $('access-button'),
  paused: $('paused'),
  error: $('error'),
  ruleWarning: $('rule-warning'),
  ruleError: $('rule-error'),
  retryRules: $('retry-rules'),
  disableHelp: $('disable-help'),
  retrySave: $('retry-save'),
  reload: $('reload'),
  profile: $('profile'),
  scope: $('scope'),
  editScope: $('edit-scope'),
  countRequest: $('count-request'),
  countResponse: $('count-response'),
  rows: $('rows'),
  empty: $('empty'),
  addRow: $('add-row'),
  openEditor: $('open-editor'),
};

let store;
let direction = 'request';
let editors = [];
let selectedId;

const profile = () => getProfile(store.state, selectedId) ?? activeProfile(store.state);
const listFor = (p, dir) => (dir === 'request' ? p.requestHeaders : p.responseHeaders);

function render() {
  const state = store.state;
  els.profile.replaceChildren(...state.profiles.map((p) => h('option', { value: p.id, text: displayName(p) })));
  els.profile.value = profile().id;
  renderRows();
}

function renderRows(focusId) {
  const p = profile();
  const list = listFor(p, direction);
  editors = list.map((row) => rowEditor(row, { direction, onChange: onRowChange, onDelete: onRowDelete }));
  els.rows.replaceChildren(...editors.map((e) => e.el));
  els.empty.hidden = list.length > 0;
  els.addRow.disabled = list.length >= MODEL_LIMITS.rowsPerList;
  els.addRow.replaceChildren(icon('plus'), t(direction === 'request' ? 'addRequestHeader' : 'addResponseHeader'));
  if (focusId) editors.find((e) => e.item.id === focusId)?.focus();
  refresh();
}

/** Updates messages, counts and banners without rebuilding the rows. */
function refresh() {
  const p = profile();
  const build = buildRules(p);
  for (const e of editors) e.setIssue(build.rowIssues[e.item.id] ?? null);
  els.countRequest.textContent = p.requestHeaders.length ? `(${p.requestHeaders.length})` : '';
  els.countResponse.textContent = p.responseHeaders.length ? `(${p.responseHeaders.length})` : '';

  const isApplied = canonicalJson(store.state.appliedProfile) === canonicalJson(p);
  if (!isApplied) els.scope.textContent = t('popupDraft');
  else if (p.scopeMode === 'all') els.scope.textContent = t('scopeAll');
  else if (p.scopeMode === 'hosts' || p.scopeMode === 'filtered') els.scope.textContent = p.destinationHosts;
  else els.scope.textContent = p.destinationOrigin;
  renderStatus();
}

const renderStatus = () => renderRuleStatus(store, els);

function onRowChange() {
  store.save();
  refresh();
}

function onRowDelete(row) {
  const list = listFor(profile(), direction);
  const index = list.indexOf(row);
  if (index < 0) return;
  list.splice(index, 1);
  store.flush();
  const next = list[index] ?? list[index - 1];
  renderRows(next?.id);
  if (!next) els.addRow.focus();
}

async function openEditor() {
  if (!await store.flush()) return;
  const url = new URL(chrome.runtime.getURL('options.html'));
  url.searchParams.set('profile', profile().id);
  await chrome.tabs.create({ url: url.href });
  window.close();
}

async function main() {
  localize();
  store = await openStore({ onExternalChange: render, onStatus: renderStatus });
  wireStatus(store, els, renderStatus);

  els.pause.addEventListener('change', () => {
    setPaused(store.state, els.pause.checked);
    store.flush();
    renderStatus();
  });
  els.profile.addEventListener('change', () => {
    selectedId = els.profile.value;
    renderRows();
  });
  for (const radio of document.querySelectorAll('input[name="direction"]')) {
    radio.addEventListener('change', () => {
      direction = radio.value;
      renderRows();
    });
  }
  els.addRow.addEventListener('click', () => {
    const row = addRow(store.state, profile(), direction);
    if (!row) return;
    store.flush();
    renderRows(row.id);
  });
  els.accessButton.addEventListener('click', () => {
    // Called straight from the click: Chrome shows its own permission prompt.
    const origins = buildRules(store.state.appliedProfile).origins;
    requestSiteAccess(origins).catch(() => false);
  });
  els.openEditor.addEventListener('click', openEditor);
  els.editScope.addEventListener('click', openEditor);
  render();
}

main();
