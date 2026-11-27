import { h, t, localize, displayName, icon, issueText, captureFocus, restoreFocus } from './lib/dom.js';
import { openStore } from './lib/store.js';
import {
  activeProfile, getProfile, addRow, addFilter, addProfile, duplicateProfile, deleteProfile,
  moveProfile, addImportedProfiles, MODEL_LIMITS, applyProfile, setPaused, canonicalJson, normalizeProfile,
} from './lib/model.js';
import { buildRules, RESOURCE_TYPES, APPEND_REQUEST_HEADERS, DIRECTIONS, SUPPORTED_RESOURCE_TYPES, validateFilter } from './lib/rules.js';
import { exportData, exportFileName, parseImport, MAX_IMPORT_BYTES, disableImportedRows } from './lib/io.js';
import { readState, requestSiteAccess, holdRulesForSiteRequest } from './lib/storage.js';
import { renderRuleStatus, wireStatus } from './lib/status.js';
import { exactWebOrigin } from './lib/scope.js';
import { rowEditor, filterEditor } from './lib/editor.js';

const $ = (id) => document.getElementById(id);
const els = {
  status: $('status'),
  pause: $('pause'),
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
  profileList: $('profile-list'),
  newProfile: $('new-profile'),
  duplicate: $('duplicate-profile'),
  moveUp: $('move-up'),
  moveDown: $('move-down'),
  deleteProfile: $('delete-profile'),
  importFile: $('import-file'),
  importInput: $('import-input'),
  importText: $('import-text'),
  importPaste: $('import-paste'),
  exportOne: $('export-one'),
  exportAll: $('export-all'),
  report: $('import-report'),
  profileName: $('profile-name'),
  activeTag: $('active-tag'),
  activate: $('activate'),
  inactiveNote: $('inactive-note'),
  profileIssues: $('profile-issues'),
  rows: { request: $('request-rows'), response: $('response-rows') },
  empty: { request: $('request-empty'), response: $('response-empty') },
  add: { request: $('add-request'), response: $('add-response') },
  addFilter: $('add-filter'),
  filterRows: $('filter-rows'),
  filtersScope: $('filters-scope'),
  filtersAppendNote: $('filters-append-note'),
  typesAll: $('types-all'),
  typesSome: $('types-some'),
  typesGrid: $('types-grid'),
  scopeMode: $('scope-mode'),
  destinationHosts: $('destination-hosts'),
  initiatorHosts: $('initiator-hosts'),
  destinationOrigin: $('destination-origin'),
  discardScope: $('discard-scope'),
  review: $('review-dialog'),
  reviewCancel: $('review-cancel'),
  reviewAcknowledge: $('review-acknowledge'),
  reviewProgress: $('review-progress'),
  applyReviewed: $('apply-reviewed'),
  reviewError: $('review-error'),
  exportDialog: $('export-dialog'),
};

const TYPE_LABELS = {
  main_frame: 'typeMainFrame', sub_frame: 'typeSubFrame', stylesheet: 'typeStylesheet', script: 'typeScript',
  image: 'typeImage', font: 'typeFont', object: 'typeObject', xmlhttprequest: 'typeXhr', ping: 'typePing',
  csp_report: 'typeCspReport', media: 'typeMedia', websocket: 'typeWebsocket', webtransport: 'typeWebtransport',
  webbundle: 'typeWebbundle', other: 'typeOther',
};

const IMPORT_ERRORS = {
  import_not_json: 'importErrorNotJson',
  import_unrecognized: 'importErrorUnrecognized',
  import_newer_version: 'importErrorNewer',
  import_empty: 'importErrorEmpty',
  import_too_large: 'importErrorTooLarge',
};

let store;
let selectedId = null;
let review = null;
let savingReview = null;
let exportProfiles = [];
const editors = { request: [], response: [], filters: [] };
const regexResults = new Map();
const regexPending = new Map();

const selected = () => getProfile(store.state, selectedId) ?? activeProfile(store.state);
const listFor = (p, dir) => (dir === 'request' ? p.requestHeaders : p.responseHeaders);

// ---------- rendering ----------

function render() {
  const focus = captureFocus();
  if (!getProfile(store.state, selectedId)) selectedId = activeProfile(store.state).id;
  renderProfiles();
  renderEditor();
  restoreFocus(focus);
}

function renderProfiles() {
  const { profiles, activeProfileId } = store.state;
  els.profileList.replaceChildren(...profiles.map((p) => h('li', {},
    h('button', {
      type: 'button',
      class: 'profile-item',
      'aria-current': p.id === selectedId ? 'true' : null,
      'data-key': `profile:${p.id}`,
      onClick: () => selectProfile(p.id),
    },
    h('span', { class: 'profile-name', text: displayName(p) }),
    p.id === activeProfileId ? h('span', { class: 'tag', text: t('activeTag') }) : null))));
  const index = profiles.findIndex((p) => p.id === selectedId);
  els.moveUp.disabled = index <= 0;
  els.moveDown.disabled = index >= profiles.length - 1;
  els.deleteProfile.disabled = profiles.length <= 1;
}

function renderEditor() {
  const p = selected();
  els.profileName.value = p.name;
  els.profileName.placeholder = t('untitledProfile');
  const isActive = p.id === store.state.activeProfileId;
  els.activeTag.hidden = !isActive;
  els.scopeMode.value = p.scopeMode;
  $('credential-values').checked = p.credentialValues === true;
  for (const field of ['destinationHosts', 'initiatorHosts', 'destinationOrigin']) els[field].value = p[field];
  renderScope();
  for (const dir of DIRECTIONS) renderRowList(dir);
  renderFilters();
  renderTypes();
  checkRegexes(p);
  refresh();
}

function renderScope() {
  const mode = selected().scopeMode;
  $('hosts-fields').hidden = !['hosts', 'filtered'].includes(mode);
  $('origin-fields').hidden = !['http', 'https'].includes(mode);
  els.destinationOrigin.placeholder = mode === 'http' ? 'http://localhost:3000' : 'https://api.example.com';
  $('initiator-fields').hidden = !mode || mode === 'all';
  els.discardScope.hidden = !selected().scopeErrors.length;
}

function renderRowList(dir, focusId) {
  const p = selected();
  const list = listFor(p, dir);
  editors[dir] = list.map((row) => rowEditor(row, {
    direction: dir,
    onChange: changed,
    onDelete: (r) => removeItem(list, r, (nextId) => renderRowList(dir, nextId), els.add[dir]),
  }));
  els.rows[dir].replaceChildren(...editors[dir].map((e) => e.el));
  els.empty[dir].hidden = list.length > 0;
  els.add[dir].disabled = list.length >= MODEL_LIMITS.rowsPerList;
  if (focusId) editors[dir].find((e) => e.item.id === focusId)?.focus();
}

function renderFilters(focusId) {
  const p = selected();
  editors.filters = p.filters.map((filter) => filterEditor(filter, {
    onChange: (f) => {
      if (f.type === 'regexFilter') scheduleRegexCheck();
      changed();
    },
    onDelete: (f) => removeItem(p.filters, f, (nextId) => renderFilters(nextId), els.addFilter),
  }));
  els.filterRows.replaceChildren(...editors.filters.map((e) => e.el));
  els.addFilter.disabled = p.filters.length >= MODEL_LIMITS.filters;
  if (focusId) editors.filters.find((e) => e.item.id === focusId)?.focus();
}

function renderTypes() {
  const p = selected();
  const some = Array.isArray(p.resourceTypes);
  els.typesAll.checked = !some;
  els.typesSome.checked = some;
  els.typesGrid.classList.toggle('is-disabled', !some);
  els.typesGrid.replaceChildren(...SUPPORTED_RESOURCE_TYPES.map((type) => {
    const box = h('input', {
      type: 'checkbox',
      checked: some ? p.resourceTypes.includes(type) : true,
      disabled: !some,
      'data-key': `type:${type}`,
      onChange: () => {
        p.resourceTypes = RESOURCE_TYPES.filter((rt) => els.typesGrid.querySelector(`[data-key="type:${rt}"]`)?.checked);
        store.flush();
        refresh();
      },
    });
    return h('label', {}, box, h('span', { text: t(TYPE_LABELS[type]) }), h('code', { text: type }));
  }));
}

/** Updates messages and notes without rebuilding the lists (keeps focus while typing). */
function refresh() {
  const p = selected();
  const build = buildRules(p, { regexSupport: regexResults });
  for (const e of [...editors.request, ...editors.response]) e.setIssue(build.rowIssues[e.item.id] ?? null);
  for (const e of editors.filters) e.setIssue(build.filterIssues[e.item.id] ?? null);
  els.profileIssues.hidden = !build.profileIssues.length;
  els.profileIssues.replaceChildren(...build.profileIssues.map((issue) => h('p', { text: issueText(issue) })));

  const enabledFilters = p.filters.filter((f) => f.enabled).length;
  els.filtersScope.textContent = t(p.scopeMode === 'filtered' ? 'filtersScopeSome' : 'filtersScopeNone');
  els.activate.disabled = build.status === 'blocked';
  els.inactiveNote.textContent = t(canonicalJson(store.state.appliedProfile) === canonicalJson(p)
    ? 'draftApplied' : 'inactiveNote');
  const appends = [...p.requestHeaders, ...p.responseHeaders].some((r) => r.enabled && r.operation === 'append');
  els.filtersAppendNote.hidden = !(enabledFilters > 1 && appends);

  const item = els.profileList.querySelector(`[data-key="profile:${CSS.escape(p.id)}"] .profile-name`);
  if (item) item.textContent = displayName(p);
  renderStatus();
}

const renderStatus = () => renderRuleStatus(store, els);

// ---------- editing ----------

function changed() {
  store.save();
  refresh();
}

function neighbourId(list, item) {
  const index = list.indexOf(item);
  return (list[index + 1] ?? list[index - 1])?.id;
}

function removeItem(list, item, rerender, fallbackFocus) {
  const nextId = neighbourId(list, item);
  const index = list.indexOf(item);
  if (index < 0) return;
  list.splice(index, 1);
  store.flush();
  rerender(nextId);
  if (!nextId) fallbackFocus.focus();
  refresh();
}

function selectProfile(id) {
  const focus = captureFocus();
  selectedId = id;
  renderProfiles();
  renderEditor();
  restoreFocus(focus);
}

function freeProfileName() {
  const names = new Set(store.state.profiles.map((p) => p.name));
  let n = store.state.profiles.length + 1;
  while (names.has(t('defaultProfileName', [n]))) n += 1;
  return t('defaultProfileName', [n]);
}

function afterProfileChange(focusName) {
  store.flush();
  renderProfiles();
  renderEditor();
  if (focusName) {
    els.profileName.focus();
    els.profileName.select();
  }
}

// ---------- regular expressions ----------

function checkRegex(pattern) {
  if (!pattern || regexResults.has(pattern) || /[^\x00-\x7F]/.test(pattern)) return Promise.resolve();
  if (!regexPending.has(pattern)) {
    regexPending.set(pattern, chrome.declarativeNetRequest.isRegexSupported({ regex: pattern, isCaseSensitive: false })
      .then((result) => regexResults.set(pattern, result))
      .catch(() => {})
      .finally(() => regexPending.delete(pattern)));
  }
  return regexPending.get(pattern);
}

function checkRegexes(profile) {
  const patterns = profile.filters.filter((f) => f.type === 'regexFilter').map((f) => f.pattern.trim());
  const missing = patterns.filter((pattern) => pattern && !regexResults.has(pattern));
  if (missing.length) Promise.all(missing.map(checkRegex)).then(refresh);
}

let regexTimer = null;
function scheduleRegexCheck() {
  clearTimeout(regexTimer);
  regexTimer = setTimeout(() => checkRegexes(selected()), 250);
}

// ---------- import and export ----------

function download(data, fileName) {
  const blob = new Blob([`${JSON.stringify(data)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: fileName, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function noteText(note) {
  switch (note.code) {
    case 'skipped_unnamed_rows': return t('noteUnnamedRows', [note.profile, note.count]);
    case 'empty_values': return t('noteEmptyValues', [note.profile, note.count]);
    case 'skipped_feature': return t('noteFeature', [note.profile, note.key, note.count]);
    case 'rows_switched_off': return t('noteRowsOff', [note.profile]);
    case 'truncated_rows': return t('noteTruncatedRows', [note.profile, note.max]);
    case 'truncated_profiles': return t('noteTruncatedProfiles', [note.count, note.max]);
    case 'skipped_entries': return t('noteSkippedEntries', [note.count]);
    default: return note.code;
  }
}

function showReport({ error, added = [], notes = [], attention = [] }) {
  els.report.hidden = false;
  els.report.classList.toggle('is-error', Boolean(error));
  if (error) {
    els.report.replaceChildren(h('p', { text: t(IMPORT_ERRORS[error] ?? 'importErrorUnrecognized') }));
    return;
  }
  els.report.replaceChildren(
    h('p', { class: 'report-title', text: t(added.length === 1 ? 'importDoneOne' : 'importDoneMany', [added.length]) }),
    h('ul', {}, added.map((p, i) => h('li', {},
      h('strong', { text: displayName(p) }),
      ` ${t('importCounts', [p.requestHeaders.length, p.responseHeaders.length, p.filters.length])}`,
      attention[i] ? ` ${t('importAttention', [attention[i]])}` : ''))),
    notes.length ? h('p', { class: 'report-title', text: t('importNotesTitle') }) : null,
    notes.length ? h('ul', {}, notes.map((n) => h('li', { text: noteText(n) }))) : null,
  );
}

async function runImport(text) {
  const result = parseImport(text, { defaultName: (n) => t('importedProfileName', [n]) });
  if (!result.ok) return showReport({ error: result.error.code });
  const patterns = result.profiles.flatMap((p) => p.filters)
    .filter((f) => f.enabled && f.type === 'regexFilter').map((f) => f.pattern.trim());
  await Promise.all([...new Set(patterns)].map(checkRegex));
  for (const p of result.profiles) {
    if (p.filters.some((filter) => filter.enabled && validateFilter(filter, regexResults)) && !p.scopeErrors.includes('filters')) {
      p.scopeErrors.push('filters');
      disableImportedRows(p);
      result.notes.push({ code: 'rows_switched_off', profile: p.name });
    }
  }
  const { profiles, appliedProfile } = store.state;
  const [first] = profiles;
  if (result.nativeBackup && !appliedProfile && profiles.length === 1
    && canonicalJson(first) === canonicalJson(normalizeProfile({
      id: first.id, num: first.num, name: t('defaultProfileName', [1]),
    }))) {
    // Restore into an empty installation without charging the starter draft
    // against the Chrome storage quota of the incoming backup.
    store.state.profiles = [];
  }
  const added = addImportedProfiles(store.state, result.profiles);
  const attention = added.map((p) => {
    const build = buildRules(p, { regexSupport: regexResults });
    return Object.keys(build.rowIssues).length + Object.keys(build.filterIssues).length + build.profileIssues.length;
  });
  selectedId = added[0].id;
  const saved = await store.flush();
  render();
  if (!saved) return;
  showReport({ added, notes: result.notes, attention });
  return added;
}

async function openReview() {
  if (els.review.open) return;
  const p = selected();
  const draft = canonicalJson(p);
  await Promise.all(p.filters.filter((f) => f.enabled && f.type === 'regexFilter')
    .map((f) => checkRegex(f.pattern.trim())));
  if (els.review.open || draft !== canonicalJson(selected())) return;
  const build = buildRules(p, { regexSupport: regexResults });
  if (build.status === 'blocked') return refresh();

  const scopedSites = build.rules[0]?.condition.requestDomains;
  const destinations = ['http', 'https'].includes(p.scopeMode) ? exactWebOrigin(p.scopeMode, p.destinationOrigin)?.origin
    : p.scopeMode === 'all' ? t('scopeAll') : scopedSites?.join(', ');
  const filters = p.filters.filter((f) => f.enabled).map((f) => f.pattern.trim());
  const types = RESOURCE_TYPES.filter((type) => build.rules.some((rule) => rule.condition.resourceTypes.includes(type)));
  const rows = [
    ['reviewProfile', displayName(p)],
    ['reviewDestinations', build.status === 'empty' ? t('reviewNoTraffic') : destinations],
    ['reviewTypes', types.map((type) => t(TYPE_LABELS[type])).join(', ') || t('reviewNoTraffic')],
  ];
  const hasRequesters = types.some((type) => type !== 'main_frame');
  if (hasRequesters) rows.push(['reviewInitiators', build.initiatorDomains.length
    ? build.initiatorDomains.join(', ') : t('reviewAnyInitiators')]);
  if (filters.length) rows.push(['reviewFilters', filters.join(' · ')]);
  if (build.origins.length && build.status === 'ok') rows.push(['reviewOrigins', build.origins.join(' · ')]);
  $('review-schemes').hidden = !scopedSites?.length;
  $('review-https-only').hidden = !build.httpsOnly;
  $('navigation-note').hidden = !types.includes('main_frame') || p.scopeMode === 'all';
  $('review-initiator-scope').hidden = !build.initiatorDomains?.length;
  $('review-credential-breadth').hidden = !build.credentialBreadth;
  $('review-plaintext').hidden = !build.plaintext;
  $('review-details').replaceChildren(...rows.flatMap(([label, value]) => [
    h('dt', { text: t(label) }), h('dd', { text: value }),
  ]));
  const needsAcknowledgment = Boolean(build.credentialBreadth || build.plaintext);
  review = Object.freeze({ draft, origins: Object.freeze(build.origins), needsAcknowledgment });
  els.reviewAcknowledge.checked = false;
  els.reviewAcknowledge.disabled = false;
  $('review-acknowledge-label').hidden = !needsAcknowledgment;
  els.applyReviewed.disabled = needsAcknowledgment;
  els.reviewError.hidden = true;
  els.review.showModal();
}

function reviewMessage(key) {
  els.reviewError.textContent = t(key);
  els.reviewError.hidden = false;
}

async function commitReview() {
  const captured = review;
  if (!captured || els.applyReviewed.disabled) return;
  if (canonicalJson(selected()) !== captured.draft) return reviewMessage('reviewChanged');
  els.applyReviewed.disabled = true;
  els.reviewAcknowledge.disabled = true;
  let hold;
  try {
    if (captured.origins.length) {
      hold = holdRulesForSiteRequest();
      const ready = await hold.ready;
      if (review !== captured) return;
      if (!ready) return reviewMessage('reviewPrepareFailed');
      const granted = await requestSiteAccess(captured.origins);
      if (review !== captured) return;
      if (!granted) return reviewMessage('permissionDeclined');
      if (!hold.connected) return reviewMessage('reviewPrepareFailed');
    }
    if (canonicalJson(selected()) !== captured.draft) return reviewMessage('reviewChanged');
    const { appliedProfile, activeProfileId, revision, reviewAcknowledged } = store.state;
    savingReview = captured;
    els.reviewCancel.disabled = true;
    els.reviewAcknowledge.disabled = true;
    els.reviewProgress.hidden = false;
    els.reviewError.hidden = true;
    applyProfile(store.state, JSON.parse(captured.draft), { acknowledged: captured.needsAcknowledgment });
    const appliedRevision = store.state.revision;
    const saved = await store.flush();
    savingReview = null;
    els.reviewCancel.disabled = false;
    els.reviewProgress.hidden = true;
    if (!saved) {
      // Keep a failed activation from becoming a live change on a later draft save.
      Object.assign(store.state, { appliedProfile, activeProfileId, revision });
      if (reviewAcknowledged) store.state.reviewAcknowledged = true;
      else delete store.state.reviewAcknowledged;
      return reviewMessage('reviewSaveFailed');
    }
    review = null;
    els.review.close();
    render();
    const result = await hold?.finish();
    // Removing a broader Chrome grant may also remove a narrower grant. If the
    // click is still active, restore the reviewed grant after the cleanup.
    if (!review && result?.mode === 'no_access' && result.revision === appliedRevision && navigator.userActivation.isActive) {
      const { state } = await readState();
      if (!review && state.revision === appliedRevision && navigator.userActivation.isActive) {
        await requestSiteAccess(captured.origins);
      }
    }
  } catch {
    if (review === captured) reviewMessage('permissionFailed');
  } finally {
    hold?.release();
    if (savingReview === captured) {
      savingReview = null;
      els.reviewCancel.disabled = false;
      els.reviewAcknowledge.disabled = false;
      els.reviewProgress.hidden = true;
    }
    if (review === captured) {
      els.reviewAcknowledge.disabled = false;
      els.applyReviewed.disabled = captured.needsAcknowledgment && !els.reviewAcknowledge.checked;
    }
  }
}

function cancelReview() {
  if (savingReview) return;
  review = null;
  els.review.close();
}

function openExport(profiles) {
  exportProfiles = profiles;
  els.exportDialog.showModal();
}

function finishExport(redact) {
  download(exportData(exportProfiles, { redact }), exportFileName());
  els.exportDialog.close();
  exportProfiles = [];
}

// ---------- wiring ----------

function wire() {
  els.pause.addEventListener('change', () => {
    setPaused(store.state, els.pause.checked);
    store.flush();
    renderStatus();
  });
  wireStatus(store, els, renderStatus);
  els.accessButton.addEventListener('click', () => {
    const origins = buildRules(store.state.appliedProfile).origins;
    requestSiteAccess(origins).catch(() => false);
  });
  els.scopeMode.addEventListener('change', () => {
    selected().scopeMode = els.scopeMode.value;
    renderScope();
    changed();
  });
  $('credential-values').addEventListener('change', (event) => {
    if (event.currentTarget.checked) selected().credentialValues = true;
    else delete selected().credentialValues;
    changed();
  });
  for (const field of ['destinationHosts', 'initiatorHosts', 'destinationOrigin']) {
    els[field].addEventListener('input', () => {
      selected()[field] = els[field].value;
      changed();
    });
  }
  els.discardScope.addEventListener('click', () => {
    if (!window.confirm(t('confirmDiscardScope'))) return;
    selected().scopeErrors = [];
    renderScope();
    changed();
  });

  els.newProfile.addEventListener('click', () => {
    const p = addProfile(store.state, { name: freeProfileName() });
    selectedId = p.id;
    afterProfileChange(true);
  });
  els.duplicate.addEventListener('click', () => {
    const source = selected();
    const copy = duplicateProfile(store.state, source.id, { name: t('copyName', [displayName(source)]) });
    if (!copy) return;
    selectedId = copy.id;
    afterProfileChange(true);
  });
  for (const [button, delta, other] of [[els.moveUp, -1, els.moveDown], [els.moveDown, 1, els.moveUp]]) {
    button.append(icon(delta < 0 ? 'up' : 'down'));
    button.addEventListener('click', () => {
      if (!moveProfile(store.state, selectedId, delta)) return;
      store.flush();
      renderProfiles();
      if (button.disabled) other.focus();
    });
  }
  els.deleteProfile.addEventListener('click', () => {
    const p = selected();
    if (!window.confirm(t('confirmDelete', [displayName(p)]))) return;
    if (!deleteProfile(store.state, p.id)) return;
    selectedId = activeProfile(store.state).id;
    afterProfileChange(false);
    if (els.deleteProfile.disabled) els.newProfile.focus();
    else els.deleteProfile.focus();
  });

  els.profileName.addEventListener('input', () => {
    selected().name = els.profileName.value;
    changed();
  });
  els.activate.addEventListener('click', openReview);
  els.reviewCancel.addEventListener('click', cancelReview);
  els.review.addEventListener('cancel', (event) => {
    event.preventDefault();
    cancelReview();
  });
  els.reviewAcknowledge.addEventListener('change', () => {
    els.applyReviewed.disabled = !els.reviewAcknowledge.checked;
  });
  els.applyReviewed.addEventListener('click', commitReview);

  for (const dir of DIRECTIONS) {
    els.add[dir].addEventListener('click', () => {
      const row = addRow(store.state, selected(), dir);
      if (!row) return;
      store.flush();
      renderRowList(dir, row.id);
      refresh();
    });
  }
  els.addFilter.addEventListener('click', () => {
    const filter = addFilter(store.state, selected(), { type: 'urlFilter' });
    if (!filter) return;
    store.flush();
    renderFilters(filter.id);
    refresh();
  });

  const setMode = (some) => {
    const p = selected();
    if (some && !Array.isArray(p.resourceTypes)) p.resourceTypes = [...SUPPORTED_RESOURCE_TYPES];
    if (!some) p.resourceTypes = null;
    store.flush();
    renderTypes();
    refresh();
  };
  els.typesAll.addEventListener('change', () => setMode(false));
  els.typesSome.addEventListener('change', () => setMode(true));

  els.exportAll.addEventListener('click', () => openExport(store.state.profiles));
  els.exportOne.addEventListener('click', () => openExport([selected()]));
  $('export-cancel').addEventListener('click', () => els.exportDialog.close());
  $('export-full').addEventListener('click', () => finishExport(false));
  $('export-redacted').addEventListener('click', () => finishExport(true));
  els.importFile.addEventListener('click', () => els.importInput.click());
  els.importInput.addEventListener('change', async () => {
    const [file] = els.importInput.files;
    els.importInput.value = '';
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) return showReport({ error: 'import_too_large' });
    await runImport(await file.text());
  });
  els.importPaste.addEventListener('click', async () => {
    const added = await runImport(els.importText.value);
    if (added) els.importText.value = '';
  });
}

function staticText() {
  els.add.request.prepend(icon('plus'));
  els.add.response.prepend(icon('plus'));
  els.addFilter.prepend(icon('plus'));
  document.getElementById('append-list').textContent = APPEND_REQUEST_HEADERS.join(', ');
  const syntax = [
    ['||example.com^', 'syntaxDomain'],
    ['|https://example.com/', 'syntaxStart'],
    ['/api/', 'syntaxContains'],
    ['*', 'syntaxWildcard'],
    ['^', 'syntaxSeparator'],
    ['^https://[a-z]+\\.example\\.com/', 'syntaxRegex'],
  ];
  document.getElementById('syntax-list').replaceChildren(
    ...syntax.map(([code, key]) => h('li', {}, h('code', { text: code }), ` ${t(key)}`)),
  );
  document.getElementById('version').textContent = t('versionLabel', [chrome.runtime.getManifest().version]);
}

async function main() {
  localize();
  staticText();
  store = await openStore({ onExternalChange: render, onStatus: renderStatus });
  selectedId = new URLSearchParams(location.search).get('profile') ?? activeProfile(store.state).id;
  wire();
  render();
}

main();
