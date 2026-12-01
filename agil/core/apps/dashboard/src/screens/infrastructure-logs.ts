// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import type { OperationsLogLevel, OperationsLogsQuery, OperationsLogsResponse } from '@agil/protocol';
import { ApiError } from '../api.js';
import type { AppContext, ScreenInstance } from '../context.js';
import { h } from '../dom.js';
import { formatDateTime, formatNumber } from '../format.js';
import { currentLocale, t } from '../i18n.js';
import { badge } from '../ui/badge.js';
import { button, field, selectInput, textInput } from '../ui/controls.js';
import { emptyState } from '../ui/empty-state.js';
import './infrastructure-logs.css';

const LOG_LIMIT = 100;
const MINUTE = 60_000;
const WINDOWS = [
  { value: '5', label: 'opsLogs.last5m' },
  { value: '15', label: 'opsLogs.last15m' },
  { value: '60', label: 'opsLogs.lastHour' },
] as const;
const LEVELS = {
  info: { label: 'opsLogs.info', tone: 'info' },
  warn: { label: 'opsLogs.warn', tone: 'warning' },
  error: { label: 'opsLogs.error', tone: 'danger' },
} as const;
const ALL_LEVELS = Object.keys(LEVELS) as OperationsLogLevel[];

const sourceKey = (source: OperationsLogsResponse['sources'][number]): string =>
  JSON.stringify([source.tenantId, source.id]);

export function infrastructureLogsPanel(ctx: AppContext): ScreenInstance {
  const api = ctx.api;
  const source = selectInput([{ value: 'core', label: t('opsLogs.core') }], { value: 'core' });
  const level = selectInput([
    { value: '', label: t('opsLogs.allLevels') },
    ...ALL_LEVELS.map((value) => ({ value, label: t(LEVELS[value].label) })),
  ], { value: '' });
  const range = selectInput(WINDOWS.map(({ value, label }) => ({ value, label: t(label) })), { value: '60' });
  const text = textInput({ placeholder: t('opsLogs.searchPlaceholder') });
  text.type = 'search';
  text.maxLength = 100;
  const apply = button(t('opsLogs.apply'), { variant: 'primary' });
  apply.type = 'submit';
  const reset = button(t('opsLogs.reset'), { variant: 'ghost', onClick: () => resetFilters() });
  const refresh = button(t('opsLogs.refresh'), { variant: 'ghost', icon: 'refresh', onClick: () => void load() });
  const result = h('div', { class: 'ops-logs-results', attrs: { 'data-testid': 'operations-log-results' } });
  const status = h('p', { class: 'muted ops-logs-status', attrs: { role: 'status', 'aria-live': 'polite' } });
  const catalogNotice = h('p', { class: 'muted ops-logs-catalog' });
  catalogNotice.hidden = true;
  const form = h('form', {
    class: 'ops-logs-filters',
    on: {
      submit: (event) => {
        event.preventDefault();
        applyFilters();
      },
    },
  },
  field(t('opsLogs.source'), source),
  field(t('opsLogs.level'), level),
  field(t('opsLogs.period'), range),
  field(t('opsLogs.search'), text),
  h('div', { class: 'ops-logs-actions' }, apply, reset));
  const root = h('details', {
    class: 'card ops-logs-page',
    on: { toggle: () => { if (root.open && !rows) void load(); } },
  },
    h('summary', { class: 'ops-logs-summary', text: t('opsLogs.title') }),
    h('div', { class: 'card-body stack' },
      h('p', { class: 'muted', text: t('opsLogs.subtitle') }),
      form, catalogNotice, refresh, status, result,
    ),
  );

  let destroyed = false;
  let busy = false;
  let generation = 0;
  let sources = new Map<string, OperationsLogsResponse['sources'][number]>();
  let selected: Omit<OperationsLogsQuery, 'since' | 'limit'> = { source: 'core' };
  let minutes = 60;
  let rows: OperationsLogsResponse | null = null;
  let updatedAt = 0;

  function applyFilters(): void {
    const entry = sources.get(source.value);
    const next = {
      source: entry?.id ?? 'core',
      tenantId: entry?.tenantId,
      level: level.value ? level.value as OperationsLogLevel : undefined,
      q: text.value.trim() || undefined,
    };
    const period = Number(range.value);
    if (busy && period === minutes && JSON.stringify(next) === JSON.stringify(selected)) return;
    if (period !== minutes || JSON.stringify(next) !== JSON.stringify(selected)) {
      rows = null;
      result.replaceChildren();
    }
    minutes = period;
    selected = next;
    void load(true);
  }

  function resetFilters(): void {
    source.value = 'core';
    level.value = '';
    range.value = '60';
    text.value = '';
    applyFilters();
    source.focus();
  }

  function updateSources(response: OperationsLogsResponse): void {
    const current = source.value;
    const prev = sources.get(current);
    sources = new Map(response.sources.map((entry) => [sourceKey(entry), entry]));
    if (prev && !sources.has(current)) sources.set(current, prev);
    source.replaceChildren(
      h('option', { attrs: { value: 'core', disabled: !response.canReadCore },
        text: t(response.canReadCore ? 'opsLogs.core' : 'opsLogs.pickNode') }),
      ...[...sources].map(([key, entry]) => h('option', {
        attrs: { value: key },
        text: ctx.platform ? `${entry.id} · ${entry.tenantId}` : entry.id,
      })),
    );
    source.value = current;
    catalogNotice.hidden = !response.sourcesTruncated;
    catalogNotice.textContent = t('opsLogs.sourcesTruncated');
  }

  function render(response: OperationsLogsResponse): void {
    const list = h('ul', { class: 'card ops-logs-list', attrs: { 'aria-label': t('opsLogs.entries') } });
    for (const entry of response.entries) {
      const { tone, label } = LEVELS[entry.level];
      list.appendChild(h('li', { class: 'ops-log-entry' },
        h('div', { class: 'ops-log-meta' },
          h('time', { attrs: { datetime: new Date(entry.ts).toISOString() }, text: formatDateTime(entry.ts) }),
          badge(t(label), tone),
        ),
        h('div', { class: 'ops-log-detail' },
          h('p', { class: 'ops-log-message', text: entry.message }),
          h('p', { class: 'muted ops-log-code', text: entry.component ? `${entry.component} · ${entry.code}` : entry.code }),
        ),
      ));
    }
    const unavailable = response.reason === 'restricted' ? 'restricted' : response.status === 'unavailable' ? 'noReport' : 'empty';
    result.replaceChildren(response.entries.length ? list : emptyState({
      title: t(`opsLogs.${unavailable}`),
      message: t(`opsLogs.${unavailable}Hint`),
      iconName: 'file',
    }));
    const count = formatNumber(response.entries.length);
    const time = formatDateTime(updatedAt);
    const recent = response.lastSeenAt ? t('opsLogs.lastSeen', { time: formatDateTime(response.lastSeenAt) }) : '';
    const parts = [
      t(response.entries.length >= LOG_LIMIT ? 'opsLogs.limited' : 'opsLogs.count', { count }),
      t('opsLogs.updated', { time }),
      recent,
    ];
    status.textContent = parts.filter(Boolean).join(' · ');
  }

  async function load(replaceBusy = false): Promise<void> {
    if (destroyed || (busy && !replaceBusy)) return;
    const request = ++generation;
    busy = true;
    refresh.disabled = true;
    result.setAttribute('aria-busy', 'true');
    status.textContent = t('opsLogs.loading');
    try {
      const query = { ...selected, lang: currentLocale(), since: Date.now() - minutes * MINUTE, limit: LOG_LIMIT };
      const response = await api.operationsLogs(query);
      if (destroyed || request !== generation || api !== ctx.api) return;
      rows = response;
      updatedAt = Date.now();
      updateSources(response);
      render(response);
    } catch (error) {
      if (destroyed || request !== generation || api !== ctx.api) return;
      const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
      if (denied) {
        rows = null;
        sources.clear();
        source.replaceChildren(h('option', { attrs: { value: 'core' }, text: t('opsLogs.core') }));
        text.value = '';
        form.hidden = true;
        catalogNotice.hidden = true;
        status.textContent = '';
        result.replaceChildren(emptyState({ title: t('opsLogs.forbidden'), iconName: 'lock' }));
      } else if (rows) {
        status.textContent = t('opsLogs.stale', { time: formatDateTime(updatedAt) });
      } else {
        status.textContent = '';
        result.replaceChildren(emptyState({
          title: t(error instanceof ApiError && error.status === 404 ? 'opsLogs.unsupported' : 'opsLogs.failed'),
          iconName: 'file',
          action: button(t('opsLogs.refresh'), { variant: 'ghost', onClick: () => void load() }),
        }));
      }
    } finally {
      if (!destroyed && request === generation) {
        busy = false;
        refresh.disabled = form.hidden;
        refresh.hidden = form.hidden;
        result.setAttribute('aria-busy', 'false');
      }
    }
  }

  return { el: root, destroy: () => { destroyed = true; } };
}
