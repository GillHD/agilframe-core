// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import {
  changedTenantConfigParts,
  publicPaths,
  restoreTenantConfigParts,
  tenantConfigSchema,
  type TenantConfig,
  type TenantConfigSection,
  type TenantConfigVersion,
} from '@agil/protocol';
import { editorRequestAuth, normalizeServerUrl, type ServerSettings } from './api';
import { button, el, humanizeKey } from './dom';
import { card } from './fields';
import { currentLocale, tr } from './i18n';
import { FEATURE_LABELS } from './sections/feature-metadata';

const sectionLabels: Record<TenantConfigSection, string> = {
  brand: 'Бренд', theme: 'Тема', palettes: 'Пользовательские палитры', layout: 'Расположение', features: 'Функции', audio: 'Звук', video: 'Видео',
  room: 'Комната', limits: 'Лимиты', fallback: 'Резервный режим', access: 'Безопасность и доступ', session: 'Сессия',
  integrations: 'Интеграции', providers: 'Внешние сервисы', scale: 'Масштабирование',
  media: 'Обработка медиа', billing: 'Использование и лимиты',
};

const fieldLabels: Partial<Record<TenantConfigSection, Readonly<Record<string, string>>>> = {
  features: FEATURE_LABELS,
  theme: { scheme: 'Схема', colors: 'Цвета', typography: 'Типографика', shape: 'Форма', spacing: 'Интервалы', background: 'Фон' },
};

interface VersionPanelOptions {
  settings(): ServerSettings;
  isCurrent(settings: ServerSettings): boolean;
  getConfig(): TenantConfig;
  applyImported(config: TenantConfig): void;
}

async function fetchBackup<T>(settings: ServerSettings, path: string): Promise<T> {
  if (!settings.apiKey.trim() && !settings.browserSession) throw new Error(tr('Укажите API-ключ организации.'));
  const response = await fetch(`${normalizeServerUrl(settings.serverUrl)}${path}`, {
    ...editorRequestAuth(settings),
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(tr('Не удалось загрузить конфигурацию ({status}).', { status: response.status }));
  return await response.json() as T;
}

export function configRestorePreview(previous: TenantConfig, options: Pick<VersionPanelOptions, 'getConfig' | 'applyImported'>): HTMLElement {
  const wrapper = el('div', 'config-restore-preview');
  const current = options.getConfig();
  if (current.tenantId !== previous.tenantId) {
    wrapper.append(el('p', 'field-hint', tr('Версия относится к другой организации.')));
    return wrapper;
  }
  const changed = changedTenantConfigParts(current, previous);
  if (changed.length === 0) {
    wrapper.append(el('p', 'field-hint', tr('В этой конфигурации нет изменений относительно черновика.')));
    return wrapper;
  }
  const group = el('fieldset', 'config-restore-fields');
  group.append(el('legend', 'field-label', tr('Выберите разделы для загрузки в черновик')));
  const selected = new Set(changed);
  const apply = button(tr('Загрузить выбранное'), 'btn btn-small', 'download');
  apply.dataset.testid = 'apply-config-sections';
  const status = el('p', 'field-hint');
  status.setAttribute('role', 'status');
  for (const part of changed) {
    const choice = el('input');
    choice.type = 'checkbox';
    choice.checked = true;
    choice.dataset.configSection = part.section;
    if (part.field) choice.dataset.configField = part.field;
    choice.addEventListener('change', () => {
      if (choice.checked) selected.add(part);
      else selected.delete(part);
      apply.disabled = selected.size === 0;
    });
    const label = el('label', 'config-restore-field');
    const section = tr(sectionLabels[part.section]);
    const field = part.field && tr(fieldLabels[part.section]?.[part.field] ?? humanizeKey(part.field));
    label.append(choice, el('span', '', field ? `${section} · ${field}` : section));
    group.append(label);
  }
  apply.addEventListener('click', () => {
    try {
      const next = restoreTenantConfigParts(options.getConfig(), previous, [...selected]);
      options.applyImported(next);
      group.remove();
      apply.remove();
      status.textContent = tr('Разделы загружены в черновик. Сохраните изменения, чтобы опубликовать их.');
    } catch {
      status.textContent = tr('Не удалось объединить выбранные разделы с текущим черновиком.');
    }
  });
  wrapper.append(group, apply, status);
  return wrapper;
}

export function mountConfigVersions(options: VersionPanelOptions): HTMLElement {
  const panel = card(tr('Версии конфигурации'), {
    hint: tr('При сохранении сервер сохраняет предыдущую конфигурацию организации. Выбранные разделы загружаются в черновик.'),
  });
  const load = button(tr('Показать версии'), 'btn btn-small', 'download');
  load.dataset.testid = 'config-versions';
  const status = el('p', 'field-hint');
  status.setAttribute('role', 'status');
  const list = el('div', 'config-version-list');
  const preview = el('div');
  let request = 0;
  load.addEventListener('click', () => {
    const settings = options.settings();
    const fetchId = ++request;
    const tenant = encodeURIComponent(settings.tenantId);
    list.replaceChildren();
    preview.replaceChildren();
    status.textContent = tr('Загружаем версии…');
    load.disabled = true;
    void fetchBackup<{ versions: TenantConfigVersion[] }>(settings, publicPaths.tenantConfigVersions(tenant)).then(({ versions }) => {
      if (!options.isCurrent(settings) || fetchId !== request) return;
      status.textContent = versions.length ? '' : tr('Сохранённых предыдущих версий пока нет.');
      const dates = new Intl.DateTimeFormat(currentLocale(), { dateStyle: 'medium', timeStyle: 'medium' });
      for (const version of versions) {
        if (!Number.isFinite(version.savedAt)) continue;
        const item = button(dates.format(version.savedAt), 'btn btn-small', 'download');
        item.dataset.testid = 'config-version';
        item.addEventListener('click', () => {
          if (!options.isCurrent(settings)) {
            status.textContent = tr('Настройки подключения изменились. Повторите загрузку.');
            return;
          }
          const revisionRequest = ++request;
          preview.replaceChildren();
          status.textContent = tr('Загружаем версию…');
          void fetchBackup<{ config: unknown }>(settings,
            publicPaths.tenantConfigVersion(tenant, encodeURIComponent(version.id))).then(({ config }) => {
            if (!options.isCurrent(settings) || revisionRequest !== request) return;
            status.textContent = '';
            preview.replaceChildren(configRestorePreview(tenantConfigSchema.parse(config), {
              ...options,
              applyImported: next => {
                if (!options.isCurrent(settings)) throw new Error('config_target_changed');
                options.applyImported(next);
              },
            }));
          }).catch(error => {
            if (revisionRequest === request) status.textContent = String(error instanceof Error ? error.message : error);
          });
        });
        list.append(item);
      }
    }).catch(error => {
      if (fetchId === request) status.textContent = String(error instanceof Error ? error.message : error);
    }).finally(() => { load.disabled = false; });
  });
  panel.body.append(load, status, list, preview);
  return panel.root;
}
