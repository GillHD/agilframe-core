import type { FlowView } from '@agil/protocol';
import type { AppContext } from '../context.js';
import { ApiError } from '../api.js';
import { h } from '../dom.js';
import { t, type MessageKey } from '../i18n.js';
import { card } from './card.js';
import { button, field, selectInput, textInput } from './controls.js';
import { copyText } from './copy-button.js';
import { openModal, type ModalHandle } from './modal.js';

const statuses: Record<string, MessageKey> = {
  absent: 'whip.absent', provisioning: 'whip.provisioning', revoking: 'whip.revoking',
  missing: 'whip.missing', waiting: 'whip.waiting', buffering: 'whip.buffering',
  publishing: 'whip.publishing', failed: 'whip.failed', finished: 'whip.finished',
};

const errors: Record<string, MessageKey> = {
  whip_ingress_unavailable: 'whip.unavailable',
  whip_ingress_revoke_pending: 'whip.revoking',
  ingress_already_reserved: 'whip.exists',
  rate_limited: 'whip.rateLimited',
};

export function createWhipIngressCard(ctx: AppContext, roomId: string): { el: HTMLElement; destroy(): void } {
  let modal: ModalHandle | null = null;

  const manage = (): void => {
    const config = h('div', { class: 'stack' });
    const statusHost = h('p', { attrs: { role: 'status' } });
    const errorHost = h('p', { attrs: { role: 'alert' } });
    const credentialsHost = h('div', { class: 'stack' });
    const body = h('div', { class: 'stack' }, config, statusHost, errorHost, credentialsHost);
    const writable = ctx.canWrite !== false;
    let flows: FlowView[] = [];
    let flow: FlowView | undefined;
    let status = '';
    let pending = false;
    let loaded = false;
    const path = (id: string): string => `/v1/admin/flows/${encodeURIComponent(id)}/whip-ingress`;

    const refreshStatus = async (): Promise<void> => {
      status = flow ? (await ctx.api.request<{ status: string }>(path(flow.id))).status : 'absent';
    };

    const load = async (): Promise<void> => {
      const result = await ctx.api.request<{ flows: FlowView[] }>('/v1/admin/flows');
      flows = result.flows.filter((item) => item.sources.some(
        (source) => source.kind === 'whip_ingest' && source.mode === 'push' && source.roomId === roomId,
      ));
      [flow] = flows;
      loaded = true;
      await refreshStatus();
    };

    const operate = async (action: () => Promise<void>): Promise<void> => {
      if (pending) return;
      pending = true;
      body.setAttribute('aria-busy', 'true');
      for (const control of config.querySelectorAll('button, select, input')) {
        (control as HTMLButtonElement | HTMLSelectElement | HTMLInputElement).disabled = true;
      }
      statusHost.hidden = false;
      statusHost.textContent = t('whip.loading');
      errorHost.textContent = '';
      errorHost.hidden = true;
      try {
        await action();
      } catch (error) {
        errorHost.textContent = t(error instanceof ApiError ? errors[error.code] ?? 'whip.retry' : 'whip.retry');
      } finally {
        pending = false;
        body.removeAttribute('aria-busy');
        if (modal?.root.contains(body)) render();
      }
    };

    const copy = (label: MessageKey, value: string): HTMLButtonElement => button(t(label), {
      icon: 'copy',
      onClick: () => {
        void copyText(value).then((copied) => ctx.toast(t(copied ? 'whip.copied' : 'whip.copyFailed'), copied ? 'success' : 'warning'));
      },
    });

    const issue = async (transcode: boolean): Promise<void> => {
      credentialsHost.replaceChildren();
      if (!flow) {
        const result = await ctx.api.request<{ flow: FlowView }>('/v1/admin/flows', {
          method: 'POST',
          body: {
            name: 'WHIP', sources: [{ kind: 'whip_ingest', mode: 'push', roomId, transcode }],
            sinks: [{ kind: 'room', roomId }],
          },
        });
        flow = result.flow;
        flows.push(flow);
      }
      status = '';
      const { url, bearerToken } = await ctx.api.request<{ url: string; bearerToken: string }>(path(flow.id), { method: 'POST' });
      if (!modal?.root.contains(body)) return;
      const endpoint = textInput({ value: url });
      endpoint.readOnly = true;
      const tokenInput = textInput({ value: bearerToken, type: 'password', autocomplete: 'off' });
      tokenInput.readOnly = true;
      credentialsHost.replaceChildren(
        h('p', { text: t('whip.configureEncoder') }),
        field(t('whip.url'), endpoint),
        field(t('whip.token'), tokenInput),
        h('div', { class: 'actions' }, copy('whip.copyUrl', url), copy('whip.copyToken', bearerToken),
          button(t('whip.showToken'), {
            onClick: (event) => {
              const toggle = event.currentTarget as HTMLButtonElement;
              const reveal = tokenInput.type === 'password';
              tokenInput.type = reveal ? 'text' : 'password';
              const label = t(reveal ? 'whip.hideToken' : 'whip.showToken');
              toggle.textContent = label;
              toggle.setAttribute('aria-label', label);
            },
          })),
      );
      await refreshStatus();
    };

    const render = (): void => {
      statusHost.textContent = status ? t(statuses[status] ?? 'whip.unknown') : '';
      statusHost.hidden = !statusHost.textContent;
      errorHost.hidden = !errorHost.textContent;
      if (!loaded) {
        config.replaceChildren(button(t('common.refresh'), { onClick: () => void operate(load) }));
        return;
      }
      const flowInput = selectInput([
        ...(writable ? [{ value: '', label: t('whip.newFlow') }] : []),
        ...flows.map((item) => ({ value: item.id, label: `${item.name || 'WHIP'} · ${item.id}` })),
      ], {
        value: flow?.id ?? '',
        onChange: (id) => {
          credentialsHost.replaceChildren();
          flow = flows.find((item) => item.id === id);
          status = '';
          void operate(refreshStatus);
        },
      });
      const passthrough = h('input', { attrs: { type: 'checkbox' } });
      passthrough.checked = flow?.sources[0]?.transcode === false;
      passthrough.disabled = Boolean(flow);
      const actions = h('div', { class: 'actions' });
      if (status === 'absent' && writable && flow?.enabled !== false) {
        actions.append(button(t('whip.issue'), {
          variant: 'primary',
          onClick: () => void operate(() => issue(!passthrough.checked)),
        }));
      }
      if (flow) {
        const flowId = flow.id;
        actions.append(button(t('common.refresh'), { onClick: () => void operate(refreshStatus) }));
        if (writable && status !== 'absent') {
          actions.append(button(t('whip.revoke'), {
            variant: 'danger-ghost',
            onClick: () => void operate(async () => {
              await ctx.api.request(path(flowId), { method: 'DELETE' });
              credentialsHost.replaceChildren();
              await refreshStatus();
            }),
          }));
        }
      }
      config.replaceChildren(
        ...(flows.length ? [field(t('whip.flow'), flowInput)] : []),
        ...(writable || flow ? [h('label', { class: 'checkbox-row' }, passthrough, h('span', { text: t('whip.passthrough') }))] : []),
        ...(flow?.enabled === false ? [h('p', { text: t('whip.disabled') })] : []),
        actions,
      );
    };

    modal = openModal({
      title: t('whip.title'),
      body,
      onClose: () => {
        credentialsHost.replaceChildren();
        modal = null;
      },
    });
    void operate(load);
  };

  return {
    el: card({ title: t('whip.title'), subtitle: t('whip.subtitle'), actions: [button(t('whip.manage'), { onClick: manage })] }),
    destroy: () => modal?.close(),
  };
}
