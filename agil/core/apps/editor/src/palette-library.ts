// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import {
  MAX_TENANT_THEME_PALETTES,
  normalizeTenantThemePaletteName,
  themePresetNames,
  themePresets,
  type ColorTokens,
  type TenantThemePalette,
  type ThemePresetName,
} from '@agil/protocol';
import { button, confirmAction, el } from './dom';
import { card, type FieldCtx, type Sync } from './fields';
import { tr } from './i18n';
import './palette-library.css';

export const PRESET_TITLES: Record<ThemePresetName, string> = {
  light: 'Светлая',
  dark: 'Тёмная',
  corporate: 'Корпоративная',
  night: 'Ночная',
  minimal: 'Минимальная',
};

export function paletteSwatch(colors: ColorTokens): HTMLElement {
  const dots = el('span', 'preset-dots');
  dots.setAttribute('aria-hidden', 'true');
  for (const color of [colors.primary, colors.background, colors.surface]) {
    const dot = el('span', 'preset-dot');
    dot.style.backgroundColor = color;
    dots.append(dot);
  }
  return dots;
}

const currentPalette = 'current';
const presetPrefix = 'preset:';
const maxNameLength = 64;

function option(value: string, title: string): HTMLOptionElement {
  const node = el('option', undefined, title);
  node.value = value;
  return node;
}

export function createPaletteLibrary(ctx: FieldCtx): { root: HTMLElement; sync: Sync } {
  const libraryCard = card(tr('Палитры цветов'), {
    hint: tr('Палитры меняют только цвета. Чтобы сохранить библиотеку и оформление для организации, опубликуйте черновик.'),
  });
  libraryCard.root.classList.add('palette-library');
  libraryCard.root.dataset.testid = 'palette-library';

  const pickLabel = el('label', 'field-label', tr('Палитра'));
  pickLabel.htmlFor = 'theme-palette-choice';
  const picker = el('select', 'input input-select');
  picker.id = pickLabel.htmlFor;
  const swatch = el('div', 'palette-library-swatches');
  const apply = button(tr('Применить цвета'));
  apply.dataset.testid = 'palette-apply';
  const pickerField = el('div', 'field');
  pickerField.append(pickLabel, picker, swatch, apply);

  const titleLabel = el('label', 'field-label', tr('Название палитры'));
  titleLabel.htmlFor = 'theme-palette-name';
  const title = el('input', 'input input-text');
  title.id = titleLabel.htmlFor;
  title.type = 'text';
  title.maxLength = maxNameLength;
  title.autocomplete = 'off';
  const status = el('p', 'field-hint palette-library-status');
  status.id = 'theme-palette-status';
  status.setAttribute('role', 'status');
  title.setAttribute('aria-describedby', status.id);
  const save = button(tr('Сохранить цвета черновика как новую'), 'btn btn-primary');
  save.dataset.testid = 'palette-save';
  const copy = button(tr('Копировать выбранную палитру'));
  copy.dataset.testid = 'palette-copy';
  const limit = el('p', 'field-hint', tr('Достигнут лимит палитр организации ({limit}).', { limit: MAX_TENANT_THEME_PALETTES }));
  const rename = button(tr('Переименовать'));
  rename.dataset.testid = 'palette-rename';
  const update = button(tr('Обновить цветами черновика'));
  update.dataset.testid = 'palette-update';
  const remove = button(tr('Удалить палитру'), 'btn btn-danger');
  remove.dataset.testid = 'palette-remove';
  const actions = el('div', 'palette-library-actions');
  actions.append(save, copy, rename, update, remove);
  const titleField = el('div', 'field');
  titleField.append(titleLabel, title, actions, limit, status);
  libraryCard.body.append(pickerField, titleField);

  const palettes = (): TenantThemePalette[] => ctx.config().themePalettes ?? [];
  let selectedKey = currentPalette;
  let previousOptions = '';
  let previousColors: ColorTokens | undefined;
  const selectedPalette = () => palettes().find((palette) => palette.id === selectedKey);
  const selectedColors = (): ColorTokens => {
    const preset = themePresetNames.find((name) => `${presetPrefix}${name}` === selectedKey);
    return preset ? themePresets[preset].colors : selectedPalette()?.colors ?? ctx.config().theme.colors;
  };
  const setStatus = (message: string, error = false): void => {
    status.textContent = tr(message);
    status.classList.toggle('field-error', error);
  };
  const selectInLibrary = (id: string, name = ''): void => {
    selectedKey = id;
    title.value = name;
    title.removeAttribute('aria-invalid');
    setStatus('');
  };
  const sync = (): void => {
    const saved = selectedPalette();
    const nextOptions = JSON.stringify(palettes().map(({ id, name }) => [id, name]));
    if (nextOptions !== previousOptions) {
      previousOptions = nextOptions;
      const builtIn = el('optgroup');
      builtIn.label = tr('Готовые палитры');
      builtIn.append(...themePresetNames.map((preset) => option(`${presetPrefix}${preset}`, tr(PRESET_TITLES[preset]))));
      const custom = el('optgroup');
      custom.label = tr('Палитры организации');
      custom.append(...palettes().map(({ id, name }) => option(id, name)));
      picker.replaceChildren(option(currentPalette, tr('Текущие цвета черновика')), builtIn);
      if (custom.children.length) picker.append(custom);
    }
    if (selectedKey !== currentPalette && !selectedKey.startsWith(presetPrefix) && !saved) selectInLibrary(currentPalette);
    picker.value = selectedKey;
    const colors = selectedColors();
    if (colors !== previousColors) {
      previousColors = colors;
      swatch.replaceChildren(paletteSwatch(colors));
      swatch.append(el('code', undefined, `${colors.primary} · ${colors.background} · ${colors.surface}`));
    }
    apply.disabled = selectedKey === currentPalette;
    rename.hidden = !saved;
    update.hidden = !saved;
    remove.hidden = !saved;
    save.disabled = palettes().length >= MAX_TENANT_THEME_PALETTES;
    copy.hidden = selectedKey === currentPalette;
    copy.disabled = save.disabled;
    limit.hidden = !save.disabled;
  };

  const candidateName = (except?: string): string | undefined => {
    const next = title.value.trim();
    const error = !next ? 'Введите название палитры.'
      : palettes().some((item) => item.id !== except && normalizeTenantThemePaletteName(item.name) === normalizeTenantThemePaletteName(next))
        ? 'Палитра с таким названием уже есть.' : '';
    if (!error) return next;
    title.setAttribute('aria-invalid', 'true');
    title.focus();
    setStatus(error, true);
    return undefined;
  };
  const write = (items: TenantThemePalette[], message: string): void => {
    ctx.set('themePalettes', items);
    sync();
    setStatus(message);
  };

  picker.addEventListener('change', () => {
    const id = picker.value;
    selectInLibrary(id, palettes().find((item) => item.id === id)?.name);
    sync();
  });
  title.addEventListener('input', () => {
    if (title.hasAttribute('aria-invalid')) {
      title.removeAttribute('aria-invalid');
      setStatus('');
    }
  });
  apply.addEventListener('click', () => {
    ctx.set('theme.colors', structuredClone(selectedColors()));
    setStatus('Цвета применены к черновику.');
  });
  const saveAsNew = (colors: ColorTokens): void => {
    if (palettes().length >= MAX_TENANT_THEME_PALETTES) return;
    const name = candidateName();
    if (!name) return;
    const palette = { id: crypto.randomUUID(), name, colors: structuredClone(colors) };
    selectInLibrary(palette.id, palette.name);
    write([...palettes(), palette], 'Палитра добавлена в черновик.');
  };
  save.addEventListener('click', () => saveAsNew(ctx.config().theme.colors));
  copy.addEventListener('click', () => saveAsNew(selectedColors()));
  rename.addEventListener('click', () => {
    const saved = selectedPalette();
    if (!saved) return;
    const name = candidateName(saved.id);
    if (!name) return;
    title.value = name;
    write(palettes().map((item) => item.id === saved.id ? { ...item, name } : item), 'Название изменено в черновике.');
  });
  update.addEventListener('click', () => {
    const saved = selectedPalette();
    if (!saved) return;
    const colors = structuredClone(ctx.config().theme.colors);
    write(palettes().map((item) => item.id === saved.id ? { ...item, colors } : item), 'Цвета палитры обновлены в черновике.');
  });
  remove.addEventListener('click', () => {
    const saved = selectedPalette();
    if (!saved) return;
    void confirmAction({
      title: tr('Удалить палитру'),
      message: tr('Удалить палитру «{name}» из черновика? Текущие цвета останутся.', { name: saved.name }),
      confirmLabel: tr('Удалить'),
      danger: true,
    }).then((confirmed) => {
      if (!confirmed || !libraryCard.root.isConnected) return;
      selectInLibrary(currentPalette);
      write(palettes().filter((item) => item.id !== saved.id), 'Палитра удалена из черновика.');
      picker.focus();
    });
  });

  sync();
  return { root: libraryCard.root, sync };
}
