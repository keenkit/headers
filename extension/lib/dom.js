// DOM and i18n helpers for the extension pages. No innerHTML anywhere: text is
// always set with textContent, so profile names and header values stay inert.

export function t(key, subs) {
  return chrome.i18n.getMessage(key, subs?.map(String)) || key;
}

/** Fills [data-i18n] text and [data-i18n-attr="attr:key;attr2:key2"] attributes. */
export function localize(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.dataset.i18nAttr.split(';')) {
      const [attr, key] = pair.split(':').map((s) => s.trim());
      if (attr && key) el.setAttribute(attr, t(key));
    }
  }
}

const PROPS = new Set(['checked', 'disabled', 'hidden', 'selected', 'spellcheck']);

/** h('input', {type: 'text', value: 'x', onInput: fn}, ...children) */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  let value;
  for (const [key, v] of Object.entries(props)) {
    if (v == null) continue;
    if (key === 'class') el.className = v;
    else if (key === 'text') el.textContent = v;
    else if (key === 'value') value = v;
    else if (key.startsWith('on') && typeof v === 'function') el.addEventListener(key.slice(2).toLowerCase(), v);
    else if (PROPS.has(key)) el[key] = Boolean(v);
    else if (v !== false) el.setAttribute(key, v === true ? '' : String(v));
  }
  for (const child of children.flat()) if (child != null && child !== false) el.append(child);
  if (value !== undefined) el.value = value;
  return el;
}

const ICONS = {
  trash: 'M9 3h6m-9 3h12m-1.5 0-.7 12.1a2 2 0 0 1-2 1.9H10.2a2 2 0 0 1-2-1.9L7.5 6m3 4.5v5m3-5v5',
  up: 'M12 19V5m-6 6 6-6 6 6',
  down: 'M12 5v14m6-6-6 6-6-6',
  plus: 'M12 5v14M5 12h14',
};

export function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

export function displayName(profile) {
  return profile.name.trim() || t('untitledProfile');
}

function charLabel(ch) {
  if (ch === ' ') return t('charSpace');
  if (ch === '\t') return t('charTab');
  return `“${ch}”`;
}

const ISSUE_MESSAGES = {
  name_empty: 'issueNameEmpty',
  name_invalid: 'issueNameInvalid',
  name_too_long: 'issueNameTooLong',
  value_invalid: 'issueValueInvalid',
  value_too_long: 'issueValueTooLong',
  operation_invalid: 'issueOperationInvalid',
  append_not_supported: 'issueAppendNotSupported',
  conflict: 'issueConflict',
  filter_type_invalid: 'issueFilterTypeInvalid',
  filter_empty: 'issueFilterEmpty',
  filter_too_long: 'issueFilterTooLong',
  filter_non_ascii: 'issueFilterNonAscii',
  filter_domain_boundary: 'issueFilterBoundary',
  import_scope_lost: 'issueImportScope',
  scope_required: 'issueScopeRequired',
  credential_scope: 'issueCredentialScope',
  public_http_values: 'issuePublicHttpValues',
  filters_required: 'issueFiltersRequired',
  filters_incompatible: 'issueFiltersIncompatible',
  destination_hosts_invalid: 'issueDestinationHosts',
  initiator_hosts_invalid: 'issueInitiatorHosts',
  destination_origin_invalid: 'issueDestinationOrigin',
  filter_domain_wildcard: 'issueFilterDomainWildcard',
  regex_syntax: 'issueRegexSyntax',
  regex_too_complex: 'issueRegexTooComplex',
  invalid_profile: 'issueInvalidProfile',
  resource_types_empty: 'issueResourceTypesEmpty',
  no_valid_filters: 'issueNoValidFilters',
  too_many_filters: 'issueTooManyFilters',
  too_many_rules: 'issueTooManyRules',
  too_many_regex_rules: 'issueTooManyRegexRules',
};

export function issueText(issue) {
  let subs = [];
  if (issue.code === 'name_invalid') subs = [charLabel(issue.char)];
  else if (issue.code === 'conflict' || issue.code === 'append_not_supported') subs = [issue.header];
  else if (issue.code === 'import_scope_lost') subs = [issue.fields.join(', ')];
  else if ('count' in issue) subs = [issue.count, issue.max];
  else if ('max' in issue) subs = [issue.max];
  return t(ISSUE_MESSAGES[issue.code] ?? 'issueUnknown', subs);
}

/** Remembers the focused control (by data-key) across a re-render. */
export function captureFocus() {
  const el = document.activeElement;
  if (!el?.dataset?.key) return null;
  return { key: el.dataset.key, start: el.selectionStart, end: el.selectionEnd };
}

export function restoreFocus(saved) {
  if (!saved) return;
  const el = document.querySelector(`[data-key="${CSS.escape(saved.key)}"]`);
  if (!el) return;
  el.focus();
  if (saved.start != null && typeof el.setSelectionRange === 'function') {
    try {
      el.setSelectionRange(saved.start, saved.end);
    } catch {
      // Not a text control.
    }
  }
}
