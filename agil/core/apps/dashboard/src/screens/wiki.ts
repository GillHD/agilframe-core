import { ApiError } from '../api.js';
import type { ScreenFactory } from '../context.js';
import { h } from '../dom.js';
import { describeError } from '../errors.js';
import { t } from '../i18n.js';
import { docsRoute } from '../links.js';
import { card } from '../ui/card.js';
import { confirmDialog } from '../ui/confirm-dialog.js';
import { button } from '../ui/controls.js';
import { MAX_WIKI_BACKUP_BYTES, parseWikiBackup, serializeWikiBackup, wikiPages } from '../wiki-backup.js';
import { pageHeader } from './common.js';

export const wikiScreen: ScreenFactory = (ctx) => {
  const api = ctx.api;
  const drafts = ctx.documentDrafts;
  const notice = h('p', { attrs: { role: 'status' } });
  const signIn = button(t('wiki.platformSignIn'), { onClick: ctx.openWikiPlatformLogin });
  const retry = button(t('wiki.retry'), { onClick: () => void checkAccess() });
  const backupStatus = h('p', { attrs: { role: 'status' } });
  const backupFile = h('input', { attrs: { type: 'file', accept: '.json,application/json', hidden: true } });
  const exportBackup = button(t('wiki.exportBackup'), { onClick: () => void downloadBackup() });
  const importBackup = button(t('wiki.importBackup'), { onClick: () => backupFile.click() });
  const backupCard = card({
    title: t('wiki.backup'),
    subtitle: t('wiki.backupHint'),
    actions: [exportBackup, importBackup],
    body: [backupFile, backupStatus],
  });
  backupCard.hidden = true;
  let available: (typeof wikiPages[number])[] = [];
  const cards = wikiPages.map((page) => {
    const title = t(page.title);
    const edit = action(t('wiki.edit'), title, docsRoute(page.document, 'edit'), true);
    const history = action(t('wiki.history'), title, docsRoute(page.document, 'history'));
    const editActions = [edit, history];
    editActions.forEach((element) => { element.hidden = true; });
    return {
      document: page.document,
      editActions,
      element: card({ title, actions: [action(t('wiki.open'), title, `${api.baseUrl}${page.url}`), ...editActions] }),
    };
  });
  const root = h('div', { class: 'page' },
    pageHeader({ title: t('nav.wiki'), subtitle: t('wiki.subtitle') }),
    h('div', { class: 'stack' },
      card({ body: h('div', { class: 'stack' }, notice, h('div', { class: 'actions wiki-access-actions' }, signIn, retry)) }),
      ...cards.map(({ element }) => element),
      backupCard,
    ),
  );
  let destroyed = false;
  let checking = false;
  retry.hidden = true;
  const sessionActive = (): boolean => !destroyed && ctx.api === api && ctx.documentDrafts === drafts;

  async function checkAccess(): Promise<void> {
    if (checking) return;
    checking = true;
    notice.textContent = t('wiki.checking');
    signIn.hidden = true;
    retry.setAttribute('aria-disabled', 'true');
    backupCard.hidden = true;
    for (const { editActions } of cards) {
      editActions.forEach((element) => { element.hidden = true; });
    }
    try {
      const result = await api.docs();
      if (!sessionActive()) return;
      const files = new Set(result.docs.map(({ name }) => name));
      available = wikiPages.filter(({ document }) => files.has(document));
      let missing = false;
      for (const entry of cards) {
        const exists = files.has(entry.document);
        missing ||= !exists;
        entry.editActions.forEach((element) => { element.hidden = !result.editable || !exists; });
      }
      backupCard.hidden = !result.editable || available.length === 0;
      notice.textContent = result.editable ? t(missing ? 'wiki.missing' : 'wiki.editHint') : t('wiki.readOnly');
      signIn.hidden = result.editable;
      const hadFocus = retry.ownerDocument.activeElement === retry;
      retry.hidden = !result.editable || !missing;
      if (hadFocus && retry.hidden) {
        const target = result.editable ? cards[0]?.editActions[0] : signIn;
        target?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (!sessionActive()) return;
      const signInRequired = error instanceof ApiError && (error.unauthorized || error.status === 403);
      notice.textContent = t(signInRequired ? 'wiki.signInRequired' : 'wiki.failed');
      signIn.hidden = !signInRequired;
      const hadFocus = retry.ownerDocument.activeElement === retry;
      retry.hidden = signInRequired;
      if (signInRequired && hadFocus) signIn.focus({ preventScroll: true });
    } finally {
      checking = false;
      retry.removeAttribute('aria-disabled');
    }
  }

  function setBackupBusy(busy: boolean): void {
    importBackup.disabled = busy;
    exportBackup.disabled = busy;
    if (busy) backupStatus.textContent = t('wiki.backupWorking');
  }

  async function downloadBackup(): Promise<void> {
    if (backupCard.hidden || exportBackup.disabled || !sessionActive()) return;
    setBackupBusy(true);
    try {
      const pages = await Promise.all(available.map(async ({ document: name }) => ({ name, content: (await api.doc(name)).content })));
      if (!sessionActive()) return;
      const url = URL.createObjectURL(new Blob([serializeWikiBackup(pages)], { type: 'application/json' }));
      h('a', { attrs: { href: url, download: 'agilframe-wiki.json' } }).click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      backupStatus.textContent = t('wiki.backupDownloaded');
    } catch (error) {
      if (sessionActive()) backupStatus.textContent = describeError(error, { platform: ctx.platform }).message;
    } finally {
      setBackupBusy(false);
    }
  }

  backupFile.addEventListener('change', () => {
    const file = backupFile.files?.[0];
    backupFile.value = '';
    if (file && !backupCard.hidden && !importBackup.disabled && sessionActive()) void loadBackup(file);
  });

  async function loadBackup(file: File): Promise<void> {
    setBackupBusy(true);
    try {
      const pages = file.size <= MAX_WIKI_BACKUP_BYTES ? parseWikiBackup(await file.text()) : null;
      if (!sessionActive()) return;
      if (!pages || pages.some(({ name }) => !available.some(({ document }) => document === name))) {
        backupStatus.textContent = t('wiki.backupInvalid');
        return;
      }
      const prepared = await Promise.all(pages.map(async ({ name, content }) => ({ base: await api.doc(name), content })));
      if (!sessionActive()) return;
      const changes = prepared.filter(({ base, content }) => content !== base.content && drafts.get(base.name)?.content !== content);
      if (changes.length === 0) {
        backupStatus.textContent = t('wiki.backupUnchanged');
        return;
      }
      const previous = changes.map(({ base }) => drafts.get(base.name));
      if (previous.some(Boolean)) {
        const accepted = await confirmDialog({
          title: t('wiki.backupReplaceTitle'),
          message: t('wiki.backupReplaceHint'),
          confirmLabel: t('wiki.importBackup'),
        });
        if (!sessionActive()) return;
        if (!accepted || changes.some(({ base }, index) => drafts.get(base.name) !== previous[index])) {
          backupStatus.textContent = t('wiki.backupCanceled');
          return;
        }
      }
      for (const draft of changes) drafts.set(draft.base.name, draft);
      ctx.documentDraftsChanged();
      backupStatus.textContent = t('wiki.backupLoaded');
    } catch (error) {
      if (sessionActive()) backupStatus.textContent = describeError(error, { platform: ctx.platform }).message;
    } finally {
      setBackupBusy(false);
    }
  }

  void checkAccess();
  return { el: root, destroy() { destroyed = true; } };
};

function action(text: string, title: string, href: string, primary = false): HTMLAnchorElement {
  return h('a', { class: `btn${primary ? ' btn-primary' : ''}`, attrs: { href, 'aria-label': `${text} «${title}»` }, text });
}
