/**
 * Knowledge agent (§18): corporate wiki/RAG assistant settings + a live
 * Sources, access and a test query for the organization's knowledge base.
 */
import type {
  DocEntry,
  KnowledgeAgentSettingsResponse,
  KnowledgeAskRequest,
  KnowledgeAskResponse,
  TenantConfig,
} from '@agil/protocol';
import { isKnowledgeCitationWebUrl } from '@agil/protocol';
import type { ScreenFactory } from '../context.js';
import { ApiError } from '../api.js';
import { h, setButtonLoading } from '../dom.js';
import { describeError } from '../errors.js';
import { icon } from '../icons.js';
import { currentLocale, t } from '../i18n.js';
import { badge } from '../ui/badge.js';
import { card, kvGrid } from '../ui/card.js';
import { button, checkboxField, field, formGrid, selectInput, textareaInput, textInput } from '../ui/controls.js';
import { emptyState } from '../ui/empty-state.js';
import { loadingPanel } from '../ui/skeleton.js';
import { alert, errorState, offlinePanel, pageHeader, refreshButton, toastError } from './common.js';
import { knowledgeNavigation } from './knowledge-navigation.js';

type KnowledgeConfig = TenantConfig['session']['knowledgeAgent'];
type Role = 'host' | 'moderator' | 'guest';

export const knowledgeScreen: ScreenFactory = (ctx) => {
  const ROLE_OPTIONS = [
    { value: 'host', label: t('knowledge.roleHost') },
    { value: 'moderator', label: t('knowledge.roleModerator') },
    { value: 'guest', label: t('knowledge.roleGuest') },
  ];
  const root = h('div', { class: 'page' });
  const body = h('div', { class: 'stack' });
  let destroyed = false;
  let settings: KnowledgeAgentSettingsResponse | null = null;
  let draft: KnowledgeConfig | null = null;
  let documents: DocEntry[] = [];
  let documentsError: unknown = null;
  let askRole: Role = 'moderator';
  let askUserId = '';
  let askRoomId = '';
  let answer: KnowledgeAskResponse | null = null;
  let askError: unknown = null;
  let answerHost: HTMLElement | null = null;
  let syncAskAvailability = (): void => {};
  let saveInProgress = false;
  let askInProgress = false;
  let askRevision = 0;
  const saveButton = button(t('docs.save'), { variant: 'primary', icon: 'check' });
  saveButton.disabled = true;
  const hasDraftChanges = (): boolean => settings !== null && JSON.stringify(draft) !== JSON.stringify(settings.config);
  const updateDraft = (patch: Partial<KnowledgeConfig>): void => {
    if (!draft) return;
    Object.assign(draft, patch);
    invalidateAskResult();
    syncAskAvailability();
  };

  root.appendChild(
    pageHeader({
      eyebrow: `${t('app.tenant')} ${ctx.tenantId}`,
      title: t('nav.knowledgeFull'),
      subtitle: t('knowledge.sourcesHelp'),
      actions: [refreshButton(() => load()), saveButton],
    }),
  );
  root.appendChild(knowledgeNavigation('sources'));
  root.appendChild(body);

  const renderAnswer = (): void => {
    if (!answerHost) return;
    if (askError !== null) {
      const info = describeError(askError);
      const notConfigured =
        askError instanceof ApiError &&
        (askError.status === 501 || askError.code === 'knowledge_not_configured' || askError.code === 'not_configured');
      answerHost.replaceChildren(
        alert(
          'warning',
          notConfigured ? t('knowledge.setupRequired') : info.title,
          notConfigured
            ? t('knowledge.notConfigured')
            : [info.message, info.hint].filter(Boolean).join(' '),
        ),
      );
      if (info.offline) ctx.setServerStatus('offline');
      return;
    }
    if (!answer) {
      answerHost.replaceChildren(
        emptyState({
          title: t('knowledge.testPrompt'),
          message: t('knowledge.testHelp'),
          iconName: 'book',
          compact: true,
        }),
      );
      return;
    }
    const response = answer;
    const answerCard = h('div', { class: 'stack' });
    const meta = h('div', { class: 'chips' });
    if (response.refused) meta.appendChild(badge(t('knowledge.noAnswer'), 'warning', { dot: true }));
    if (response.provider) meta.appendChild(badge(t('knowledge.provider', { value: response.provider }), 'neutral'));
    if (response.model) meta.appendChild(badge(t('knowledge.model', { value: response.model }), 'neutral'));
    if (response.confidence !== undefined) meta.appendChild(badge(t('knowledge.confidence', { value: Math.round(response.confidence * 100) }), 'info'));
    answerCard.append(meta, h('div', { class: 'notes-summary', text: response.answer }));
    if (response.citations.length > 0) {
      const list = h('div', { class: 'stack' });
      for (const citation of response.citations) {
        const title = citation.title || citation.url;
        const link = isKnowledgeCitationWebUrl(citation.url)
          ? h('a', { attrs: { href: citation.url, target: '_blank', rel: 'noopener noreferrer', title: citation.url }, text: title })
          : h('span', { text: title });
        list.appendChild(
          h(
            'div',
            { class: 'excerpt' },
            h('div', { class: 'excerpt-meta' }, icon('link', 16), link),
            citation.snippet ? h('div', { class: 'excerpt-quote', text: citation.snippet }) : null,
          ),
        );
      }
      answerCard.appendChild(h('div', { class: 'section-title', text: t('knowledge.citations', { count: response.citations.length }) }));
      answerCard.appendChild(list);
      answerCard.appendChild(
        h('p', { class: 'notice', text: t('knowledge.linksNotice') }),
      );
    }
    answerHost.replaceChildren(answerCard);
  };

  const invalidateAskResult = (): void => {
    askRevision++;
    if (!askInProgress && answer === null && askError === null) return;
    answer = null;
    askError = null;
    renderAnswer();
  };

  const buildAskCard = (): HTMLElement => {
    const questionInput = textareaInput({
      placeholder: t('knowledge.example'),
      rows: 3,
      ariaLabel: t('knowledge.question'),
      onInput: invalidateAskResult,
    });
    const roleSelect = selectInput(ROLE_OPTIONS, {
      value: askRole,
      onChange: (value) => {
        askRole = value as Role;
        invalidateAskResult();
      },
    });
    const userIdInput = textInput({
      value: askUserId,
      placeholder: t('knowledge.optional'),
      onInput: (value) => {
        askUserId = value.trim();
        invalidateAskResult();
      },
    });
    const roomIdInput = textInput({
      value: askRoomId,
      placeholder: t('knowledge.optional'),
      onInput: (value) => {
        askRoomId = value.trim();
        invalidateAskResult();
      },
    });
    const askButton = button(t('knowledge.test'), { variant: 'primary', icon: 'play' });
    const askNotice = h('p', { class: 'notice', attrs: { role: 'status' } });
    syncAskAvailability = (): void => {
      const dirty = hasDraftChanges();
      askButton.disabled = askInProgress || saveInProgress || dirty;
      askNotice.textContent = dirty ? t('knowledge.saveFirst') : '';
    };
    syncAskAvailability();
    askButton.addEventListener('click', () => {
      void (async () => {
        if (askInProgress || saveInProgress || hasDraftChanges()) return;
        const question = questionInput.value.trim();
        if (!question) {
          ctx.toast(t('knowledge.enterQuestion'), 'warning');
          questionInput.focus();
          return;
        }
        const revision = askRevision;
        setButtonLoading(askButton, true);
        askInProgress = true;
        saveButton.disabled = true;
        askError = null;
        answer = null;
        answerHost?.replaceChildren(loadingPanel(t('knowledge.querying')));
        try {
          const request: KnowledgeAskRequest = {
            question,
            role: askRole,
            locale: currentLocale(),
          };
          if (askUserId) request.userId = askUserId;
          if (askRoomId) request.roomId = askRoomId;
          const response = await ctx.api.askKnowledge(request);
          if (destroyed || revision !== askRevision) return;
          answer = response;
          renderAnswer();
        } catch (error) {
          if (destroyed || revision !== askRevision) return;
          askError = error;
          renderAnswer();
        } finally {
          askInProgress = false;
          saveButton.disabled = ctx.canWrite === false;
          setButtonLoading(askButton, false);
          syncAskAvailability();
        }
      })();
    });

    return card({
      title: t('knowledge.test'),
      subtitle: t('knowledge.testSubtitle'),
      subtitleTitle: 'POST /v1/admin/knowledge/ask',
      body: h(
        'div',
        { class: 'stack' },
        field(t('knowledge.question'), questionInput),
        formGrid(field(t('knowledge.testRole'), roleSelect), field(t('knowledge.userId'), userIdInput), field(t('knowledge.roomId'), roomIdInput)),
        h('div', { class: 'actions' }, askButton),
        askNotice,
        answerHost ?? h('div'),
      ),
    });
  };

  const renderPage = (): void => {
    if (!settings || !draft) return;
    saveButton.disabled = ctx.canWrite === false;
    const statusHost = h('div', { class: 'chips' });
    const renderStatus = (): void => {
      if (settings?.config.source === 'local') {
        statusHost.replaceChildren(badge(t('knowledge.localCount', { count: settings.config.localDocuments.length }), 'neutral'));
        return;
      }
      statusHost.replaceChildren(
        badge(settings?.endpointConfigured ? t('knowledge.endpointReady') : t('knowledge.endpointMissing'), settings?.endpointConfigured ? 'success' : 'warning', { dot: true }),
        settings?.config.apiKeyEnv
          ? badge(settings.apiKeyConfigured ? t('knowledge.keyReady') : t('knowledge.keyMissing'), settings.apiKeyConfigured ? 'success' : 'warning', { dot: true })
          : badge(t('knowledge.noKey'), 'neutral'),
        ...(settings?.config.wikiUrl && isKnowledgeCitationWebUrl(settings.config.wikiUrl) ? [h('a', {
          class: 'btn btn-subtle btn-sm',
          attrs: { href: settings.config.wikiUrl, target: '_blank', rel: 'noopener noreferrer' },
          text: t('knowledge.openWiki'),
        })] : []),
      );
    };
    renderStatus();

    const rolesHost = h('div', { class: 'checkbox-grid' });
    const renderRoles = (): void => {
      rolesHost.replaceChildren();
      for (const role of ROLE_OPTIONS) {
        if (draft?.source === 'local' && role.value === 'guest') continue;
        rolesHost.appendChild(
          checkboxField({
            label: role.label,
            checked: draft?.allowedRoles.includes(role.value as Role) ?? false,
            onChange: (checked) => {
              if (!draft) return;
              const set = new Set(draft.allowedRoles);
              if (checked) set.add(role.value as Role);
              else set.delete(role.value as Role);
              updateDraft({ allowedRoles: [...set] });
            },
          }),
        );
      }
    };
    renderRoles();

    const save = (): void => {
      void (async () => {
        if (!draft || saveInProgress || askInProgress) return;
        if (ctx.canWrite === false || !settings) return;
        saveInProgress = true;
        setButtonLoading(saveButton, true);
        formCard.inert = true;
        syncAskAvailability();
        try {
          const { systemPrompt: _instruction, ...sourceSettings } = draft;
          const current = settings.config;
          const changed = Object.fromEntries(Object.entries(sourceSettings)
            .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(current[key as keyof KnowledgeConfig])));
          const response = await ctx.api.updateKnowledgeAgent(changed);
          if (destroyed) return;
          settings = response;
          draft = structuredClone(response.config);
          answer = null;
          askError = null;
          renderAnswer();
          renderStatus();
          renderRoles();
          ctx.toast(t('knowledge.sourceSaved'), 'success');
        } catch (error) {
          if (!destroyed) toastError(ctx, error);
        } finally {
          saveInProgress = false;
          formCard.inert = false;
          setButtonLoading(saveButton, false);
          syncAskAvailability();
        }
      })();
    };
    saveButton.onclick = save;

    const localPanel = h('div', { class: 'stack' },
      h('p', { text: t('knowledge.localHelp') }),
      h('a', { attrs: { href: '#/docs' }, text: t('knowledge.documents') }),
      documentsError ? errorState(documentsError, () => void load()) : null,
      ...documents.map(doc => checkboxField({
        label: doc.title,
        description: doc.name,
        checked: draft!.localDocuments.includes(doc.name),
        onChange: checked => {
          if (!draft) return;
          const selected = new Set(draft.localDocuments);
          if (checked) selected.add(doc.name);
          else selected.delete(doc.name);
          updateDraft({ localDocuments: [...selected] });
        },
      })),
    );
    const wikiUrl = field(t('knowledge.wikiUrl'), textInput({
      value: draft.wikiUrl,
      type: 'url',
      placeholder: 'https://wiki.company.example/',
      onInput: value => updateDraft({ wikiUrl: value.trim() }),
    }), { hint: t('knowledge.wikiUrlHelp') });
    const requirePermission = checkboxField({
      label: t('knowledge.requirePermission'),
      description: t('knowledge.requirePermissionHelp'),
      checked: draft.requirePermission,
      onChange: checked => updateDraft({ requirePermission: checked }),
    });
    const formCard = card({
      title: t('knowledge.settings'),
      subtitle: t('knowledge.settingsHelp'),
      subtitleTitle: 'PUT /v1/admin/knowledge-agent',
      body: h(
        'div',
        { class: 'stack' },
        statusHost,
        field(t('knowledge.source'), selectInput([
          { value: 'external', label: t('knowledge.externalSource') },
          { value: 'local', label: t('knowledge.localSource') },
        ], { value: draft.source, onChange: (value) => {
          updateDraft({ source: value === 'local' ? 'local' : 'external' });
          syncSourcePanels();
          renderRoles();
        } })),
        checkboxField({
          label: t('knowledge.enabled'),
          description: t('knowledge.enabledHelp'),
          checked: draft.enabled,
          onChange: (checked) => {
            updateDraft({ enabled: checked });
          },
        }),
        h('div', { class: 'knowledge-external stack' },
          h('p', { text: t('knowledge.externalHelp') }),
          wikiUrl,
          formGrid(
          field(
            t('knowledge.endpoint'),
            textInput({
              value: draft.endpoint,
              placeholder: 'https://wiki.company.ru/ask',
              onInput: (value) => {
                updateDraft({ endpoint: value.trim() });
              },
            }),
            { hint: t('knowledge.endpointHelp') },
          ),
          field(
            t('knowledge.keyEnv'),
            textInput({
              value: draft.apiKeyEnv,
              onInput: (value) => {
                updateDraft({ apiKeyEnv: value.trim() });
              },
            }),
            { hint: t('knowledge.keyEnvHelp') },
          ),
          field(
            t('knowledge.timeout'),
            textInput({
              type: 'number',
              value: String(draft.timeoutMs),
              min: 500,
              max: 30000,
              onChange: (value) => {
                updateDraft({ timeoutMs: Math.min(30000, Math.max(500, Number(value) || 10000)) });
              },
            }),
          ),
          ),
        ),
        localPanel,
        formGrid(
          field(
            t('knowledge.answerLimit'),
            textInput({
              type: 'number',
              value: String(draft.maxAnswerChars),
              min: 100,
              max: 20000,
              onChange: (value) => {
                updateDraft({ maxAnswerChars: Math.min(20000, Math.max(100, Number(value) || 4000)) });
              },
            }),
          ),
        ),
        h('div', { class: 'section-title', text: t('knowledge.roles') }),
        rolesHost,
        h(
          'div',
          { class: 'checkbox-grid' },
          requirePermission,
          checkboxField({
            label: t('knowledge.showCitations'),
            description: t('knowledge.showCitationsHelp'),
            checked: draft.citations,
            onChange: (checked) => {
              updateDraft({ citations: checked });
            },
          }),
        ),
        field(
          t('knowledge.denyMessage'),
          textareaInput({
            value: draft.denyMessage,
            rows: 2,
            onInput: (value) => {
              updateDraft({ denyMessage: value });
            },
          }),
          { hint: t('knowledge.denyMessageHelp') },
        ),
        h('div', { class: 'actions' }, saveButton),
      ),
    });
    const externalPanel = formCard.querySelector<HTMLElement>('.knowledge-external')!;
    const permissionInput = requirePermission.querySelector('input')!;
    function syncSourcePanels(): void {
      localPanel.hidden = draft?.source !== 'local';
      externalPanel.hidden = draft?.source === 'local';
      permissionInput.disabled = draft?.source === 'local';
      permissionInput.checked = draft?.source === 'local' || draft?.requirePermission === true;
    }
    syncSourcePanels();

    answerHost = h('div', { class: 'stack' });
    const left = h('div', { class: 'stack' }, formCard);
    const right = h('div', { class: 'stack' }, buildAskCard(), answerHost);
    body.replaceChildren(h('div', { class: 'split' }, left, right));
    renderAnswer();
  };

  let loadPromise: Promise<void> | null = null;
  const load = async (): Promise<void> => {
    if (saveInProgress || askInProgress) return;
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      body.replaceChildren(loadingPanel(t('knowledge.loading')));
      try {
        const [next, list] = await Promise.all([
          ctx.api.knowledgeAgentSettings(),
          ctx.api.docs('organization').then(
            data => ({ docs: data.scope === 'organization' ? data.docs.filter(doc => doc.custom || !doc.bundled) : [], error: null }),
            (error: unknown) => ({ docs: [], error }),
          ),
        ]);
        settings = next;
        documents = list.docs;
        documentsError = list.error;
        if (destroyed) return;
        ctx.setServerStatus('online');
        draft = structuredClone(settings.config);
        invalidateAskResult();
        renderPage();
      } catch (error) {
        if (destroyed) return;
        const info = describeError(error);
        if (info.offline) ctx.setServerStatus('offline');
        const fragments: HTMLElement[] = [errorState(error, () => void load())];
        if (info.offline) fragments.push(offlinePanel(() => void load()));
        body.replaceChildren(...fragments);
      }
    })().finally(() => {
      loadPromise = null;
    });
    return loadPromise;
  };

  void load();
  return { el: root, destroy: () => { destroyed = true; } };
};
