import { ApiError } from '../api.js';
import type { AppContext, ScreenFactory } from '../context.js';
import { h } from '../dom.js';
import { t } from '../i18n.js';
import { button, field, textareaInput } from '../ui/controls.js';
import { errorState, pageHeader } from './common.js';
import { knowledgeNavigation } from './knowledge-navigation.js';

export const agentInstructionsScreen: ScreenFactory = (ctx) => ({
  el: h('div', { class: 'page' },
    pageHeader({ title: t('nav.knowledgeFull') }),
    knowledgeNavigation('instructions'),
    agentInstructions(ctx, true),
  ),
});

/** Edits the same private settings used by the editor and the knowledge agent screen. */
function agentInstructions(ctx: AppContext, expanded: boolean): HTMLElement {
  const content = h('div', { class: 'card-body stack' });
  const details = h('details', { class: 'agent-instructions card' },
    h('summary', { class: 'section-title', text: t('docs.agentInstructions') }),
    content,
  );
  let loaded = false;

  async function load(): Promise<void> {
    loaded = true;
    content.replaceChildren(h('p', { text: t('docs.loading'), attrs: { role: 'status' } }));
    try {
      const { config, etag } = await ctx.api.getConfigBackup(ctx.tenantId);
      let revision = etag;
      let savedCall = config.session.inCallAgent.systemPrompt;
      let savedKnowledge = config.session.knowledgeAgent.systemPrompt;
      const call = textareaInput({ value: savedCall, rows: 4 });
      const knowledge = textareaInput({ value: savedKnowledge, rows: 4 });
      const status = h('p', { attrs: { role: 'status' } });
      for (const input of [call, knowledge]) {
        input.maxLength = 4000;
        input.readOnly = ctx.canWrite === false;
        input.addEventListener('input', updateSaveState);
      }
      const save = button(t('docs.save'), { variant: 'primary', onClick: () => void submit() });
      let saving = false;
      let conflicted = false;

      function updateSaveState(): void {
        save.disabled = ctx.canWrite === false || saving || conflicted || (call.value === savedCall && knowledge.value === savedKnowledge);
      }

      async function submit(): Promise<void> {
        if (save.disabled) return;
        const nextCall = call.value;
        const nextKnowledge = knowledge.value;
        saving = true;
        updateSaveState();
        status.textContent = '';
        try {
          revision = await ctx.api.saveAgentInstructions(ctx.tenantId, {
            ...(nextCall !== savedCall ? { inCallAgent: { systemPrompt: nextCall } } : {}),
            ...(nextKnowledge !== savedKnowledge ? { knowledgeAgent: { systemPrompt: nextKnowledge } } : {}),
          }, revision);
          savedCall = nextCall;
          savedKnowledge = nextKnowledge;
          status.textContent = t('docs.agentInstructionsSaved');
        } catch (error) {
          conflicted = error instanceof ApiError && (error.status === 409 || error.status === 412);
          status.textContent = t(conflicted ? 'docs.agentInstructionsConflict' : 'docs.agentInstructionsFailed');
        } finally {
          saving = false;
          updateSaveState();
        }
      }

      updateSaveState();
      content.replaceChildren(
        h('p', { text: t('docs.agentInstructionsHelp') }),
        field(t('docs.inCallInstruction'), call, { hint: t('docs.inCallInstructionHelp') }),
        field(t('docs.knowledgeInstruction'), knowledge),
        ...(ctx.canWrite !== false ? [h('div', { class: 'actions' }, save)] : []),
        status,
      );
    } catch (error) {
      content.replaceChildren(errorState(error, () => void load()));
    }
  }

  details.addEventListener('toggle', () => {
    if (details.open && !loaded) void load();
  });
  details.open = expanded;
  return details;
}
