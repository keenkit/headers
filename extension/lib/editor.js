// Editors for one header row and one URL filter, shared by the popup and the
// options page. Each editor writes into the object it was given and calls back.

import { h, icon, issueText, t } from './dom.js';
import { OPERATIONS, FILTER_TYPES } from './rules.js';

const OP_LABELS = { set: 'opSet', append: 'opAppend', remove: 'opRemove' };
const FILTER_LABELS = { urlFilter: 'filterTypeUrl', regexFilter: 'filterTypeRegex' };
const NAME_ISSUES = new Set(['name_empty', 'name_invalid', 'name_too_long', 'append_not_supported', 'conflict', 'operation_invalid']);

function messageArea(id) {
  return h('p', { class: 'item-msg', id, hidden: true });
}

function showIssue(msg, issue, { neutral = false } = {}) {
  msg.hidden = !issue;
  msg.textContent = issue ? issueText(issue) : '';
  msg.classList.toggle('is-hint', Boolean(issue) && neutral);
  msg.classList.toggle('is-error', Boolean(issue) && !neutral);
}

export function rowEditor(row, { direction, onChange, onDelete }) {
  const msgId = `msg-${row.id}`;
  const enabled = h('input', {
    type: 'checkbox', class: 'item-enabled', checked: row.enabled,
    'aria-label': t(direction === 'request' ? 'rowEnabledRequestLabel' : 'rowEnabledResponseLabel'),
    'data-key': `${row.id}:enabled`,
  });
  const name = h('input', {
    type: 'text', class: 'row-name', value: row.name, placeholder: t('headerNamePlaceholder'),
    'aria-label': t('headerNameLabel'), 'aria-describedby': msgId, autocomplete: 'off',
    spellcheck: false, maxlength: 256, 'data-key': `${row.id}:name`,
  });
  const value = h('input', {
    type: 'text', class: 'row-value', value: row.value,
    'aria-label': t('headerValueLabel'), 'aria-describedby': msgId, autocomplete: 'off',
    spellcheck: false, 'data-key': `${row.id}:value`,
  });
  const op = h('select', { class: 'row-op', 'aria-label': t('operationLabel'), 'data-key': `${row.id}:op` },
    OPERATIONS.map((o) => h('option', { value: o, text: t(OP_LABELS[o]) })));
  op.value = row.operation;
  const del = h('button', {
    type: 'button', class: 'icon-button item-delete', 'aria-label': t('deleteRowLabel'), title: t('deleteRowLabel'),
    'data-key': `${row.id}:delete`,
  }, icon('trash'));
  const msg = messageArea(msgId);
  const el = h('li', { class: 'item row-item', 'data-id': row.id }, enabled, name, value, op, del, msg);

  const sync = () => {
    const removing = row.operation === 'remove';
    value.disabled = removing;
    value.placeholder = t(removing ? 'valueNotUsed' : 'headerValuePlaceholder');
    el.classList.toggle('is-off', !row.enabled);
  };
  enabled.addEventListener('change', () => { row.enabled = enabled.checked; sync(); onChange(row); });
  name.addEventListener('input', () => { row.name = name.value; onChange(row); });
  value.addEventListener('input', () => { row.value = value.value; onChange(row); });
  op.addEventListener('change', () => { row.operation = op.value; sync(); onChange(row); });
  del.addEventListener('click', () => onDelete(row));
  sync();

  return {
    el,
    item: row,
    focus: () => name.focus(),
    setIssue(issue) {
      showIssue(msg, issue, { neutral: issue?.code === 'name_empty' });
      const onName = Boolean(issue) && NAME_ISSUES.has(issue.code) && issue.code !== 'name_empty';
      name.setAttribute('aria-invalid', String(onName));
      value.setAttribute('aria-invalid', String(Boolean(issue) && !NAME_ISSUES.has(issue.code)));
    },
  };
}

export function filterEditor(filter, { onChange, onDelete }) {
  const msgId = `msg-${filter.id}`;
  const enabled = h('input', {
    type: 'checkbox', class: 'item-enabled', checked: filter.enabled,
    'aria-label': t('filterEnabledLabel'), 'data-key': `${filter.id}:enabled`,
  });
  const type = h('select', { class: 'filter-type', 'aria-label': t('filterTypeLabel'), 'data-key': `${filter.id}:type` },
    FILTER_TYPES.map((ft) => h('option', { value: ft, text: t(FILTER_LABELS[ft]) })));
  type.value = filter.type;
  const pattern = h('input', {
    type: 'text', class: 'filter-pattern', value: filter.pattern, 'aria-label': t('filterPatternLabel'),
    'aria-describedby': msgId, autocomplete: 'off', spellcheck: false, 'data-key': `${filter.id}:pattern`,
  });
  const del = h('button', {
    type: 'button', class: 'icon-button item-delete', 'aria-label': t('deleteFilterLabel'), title: t('deleteFilterLabel'),
    'data-key': `${filter.id}:delete`,
  }, icon('trash'));
  const msg = messageArea(msgId);
  const el = h('li', { class: 'item filter-item', 'data-id': filter.id }, enabled, type, pattern, del, msg);

  const sync = () => {
    pattern.placeholder = t(filter.type === 'regexFilter' ? 'filterRegexPlaceholder' : 'filterUrlPlaceholder');
    el.classList.toggle('is-off', !filter.enabled);
  };
  enabled.addEventListener('change', () => { filter.enabled = enabled.checked; sync(); onChange(filter); });
  type.addEventListener('change', () => { filter.type = type.value; sync(); onChange(filter); });
  pattern.addEventListener('input', () => { filter.pattern = pattern.value; onChange(filter); });
  del.addEventListener('click', () => onDelete(filter));
  sync();

  return {
    el,
    item: filter,
    focus: () => pattern.focus(),
    setIssue(issue) {
      showIssue(msg, issue, { neutral: issue?.code === 'filter_empty' });
      pattern.setAttribute('aria-invalid', String(Boolean(issue) && issue.code !== 'filter_empty'));
    },
  };
}
