import type { StreamVideoCodec, TenantConfig } from '@agil/protocol';
import type { AppContext } from '../context.js';
import { h } from '../dom.js';
import { t } from '../i18n.js';
import { button, field, selectInput } from './controls.js';
import { copyText } from './copy-button.js';

interface PublishGrant {
  whipUrl: string;
  bearerToken: string;
  recording: boolean;
  codecs?: StreamVideoCodec[];
  encodingStrategy?: TenantConfig['video']['encoding']['strategy'];
}

interface VideoOption {
  codecs: RTCRtpCodec[];
  hardware: boolean;
}

async function videoOptions(track: MediaStreamTrack, grant: PublishGrant): Promise<VideoOption[]> {
  const configured: StreamVideoCodec[] = grant.codecs ?? ['h264'];
  const order = grant.encodingStrategy === 'software-only'
    ? [...new Set<StreamVideoCodec>(['vp8', 'h264', ...configured])].filter((codec) => configured.includes(codec))
    : configured;
  const capabilities = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  const supported = order.filter((codec) => capabilities.some((capability) => capability.mimeType.toLowerCase() === 'video/' + codec));
  const api = navigator.mediaCapabilities;
  const hardware = new Set<StreamVideoCodec>();
  if (grant.encodingStrategy === 'prefer-hardware' && typeof api?.encodingInfo === 'function') {
    const { width = 1280, height = 720, frameRate = 30 } = track.getSettings();
    const probes = supported.map(async (codec) => {
      try {
        const info = await api.encodingInfo({ type: 'webrtc', video: {
          contentType: 'video/' + codec, width, height, framerate: frameRate, bitrate: 2_500_000,
        } });
        if (info.supported && info.powerEfficient) hardware.add(codec);
      } catch {
        // Some browsers expose encodingInfo without the WebRTC profile.
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all(probes), new Promise<void>((resolve) => { timer = setTimeout(resolve, 250); })]);
    } finally {
      clearTimeout(timer);
    }
  }
  const ranked = [...supported.filter((codec) => hardware.has(codec)), ...supported.filter((codec) => !hardware.has(codec))];
  return ranked.map((codec) => ({
    codecs: capabilities.filter((capability) => capability.mimeType.toLowerCase() === 'video/' + codec),
    hardware: hardware.has(codec),
  }));
}

function waitForPeer(peer: RTCPeerConnection, event: 'icegatheringstatechange' | 'connectionstatechange',
  ready: () => boolean, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!signal.aborted && !ready() && !['failed', 'closed'].includes(peer.connectionState)) return;
      peer.removeEventListener(event, check);
      signal.removeEventListener('abort', check);
      if (signal.aborted || !ready()) reject(new Error('WebRTC connection did not complete'));
      else resolve();
    };
    peer.addEventListener(event, check);
    signal.addEventListener('abort', check, { once: true });
    check();
  });
}

function mediaUrl(value: string, base?: URL): URL {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || (base && (url.origin !== base.origin || url.pathname === base.pathname))) {
    throw new Error('Invalid WHIP URL');
  }
  return url;
}

async function releaseSession(url: URL, bearerToken: string): Promise<void> {
  await fetch(url, {
    method: 'DELETE', headers: { authorization: 'Bearer ' + bearerToken },
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000), keepalive: true,
  }).catch(() => undefined);
}

export async function publishWhip(peer: RTCPeerConnection, grant: PublishGrant, signal: AbortSignal): Promise<() => Promise<void>> {
  const endpoint = mediaUrl(grant.whipUrl);
  const authorization = 'Bearer ' + grant.bearerToken;
  await peer.setLocalDescription(await peer.createOffer());
  await waitForPeer(peer, 'icegatheringstatechange', () => peer.iceGatheringState === 'complete', signal);
  const response = await fetch(endpoint, {
    method: 'POST', headers: { authorization, 'content-type': 'application/sdp' },
    body: peer.localDescription!.sdp, redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
  });
  const location = response.headers.get('location');
  if (response.status !== 201 || !location) throw new Error('WHIP session could not be created');
  const resource = mediaUrl(location, endpoint);
  const release = () => releaseSession(resource, grant.bearerToken);
  try {
    await peer.setRemoteDescription({ type: 'answer', sdp: await response.text() });
    await waitForPeer(peer, 'connectionstatechange', () => peer.connectionState === 'connected', signal);
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

interface BroadcastRun {
  cancel: AbortController;
  stream?: MediaStream;
  peer?: RTCPeerConnection;
  release?: () => Promise<void>;
}

async function verifyEncoder(sender: RTCRtpSender, checkHardware: boolean, signal: AbortSignal): Promise<void> {
  let tracked = false;
  let previous: { frames: number; total: number; at: number } | undefined;
  let checks = 0;
  let constrained = 0;
  const fps = sender.track?.getSettings().frameRate ?? 0;
  const deadline = performance.now() + 3500;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const reports = await sender.getStats();
    for (const report of reports.values()) {
      if (report.type !== 'outbound-rtp' || typeof report.framesEncoded !== 'number') continue;
      tracked = true;
      const frames = report.framesEncoded;
      if (frames < 2) continue;
      if (!checkHardware) return;
      if (report.powerEfficientEncoder === false) throw new Error('Hardware encoder unavailable');
      const total = Number(report.totalEncodeTime);
      const at = Number(report.timestamp);
      const frameDelta = previous ? frames - previous.frames : 0;
      const elapsed = previous ? (at - previous.at) / 1000 : 0;
      const secondsPerFrame = previous && frameDelta >= 3 ? (total - previous.total) / frameDelta : 0;
      previous = { frames, total, at };
      const sourceFps = Math.min(30, Number(reports.get(report.mediaSourceId)?.framesPerSecond));
      const fallingBehind = elapsed >= 0.35 && sourceFps >= 8 && frameDelta / elapsed < sourceFps * 0.65;
      const tooSlow = report.qualityLimitationReason !== 'bandwidth' && (fallingBehind || (fps > 0 && secondsPerFrame > 0.9 / fps));
      constrained = report.qualityLimitationReason === 'cpu' || tooSlow ? constrained + 1 : 0;
      if (constrained >= 2) throw new Error('Video encoder cannot sustain the requested frame rate');
      if (++checks >= 3 && constrained === 0) return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 450));
  }
  if (tracked && !checks) throw new Error('Video encoder did not produce frames');
}

async function startPublisher(run: BroadcastRun, stream: MediaStream, grant: PublishGrant): Promise<RTCPeerConnection> {
  const video = stream.getVideoTracks()[0];
  if (!video) throw new Error('No video source');
  const options = await videoOptions(video, grant);
  const audio = RTCRtpSender.getCapabilities('audio')?.codecs.filter((codec) => codec.mimeType.toLowerCase() === 'audio/opus');
  if (!options.length || (stream.getAudioTracks().length && !audio?.length)) throw new Error('Compatible WebRTC codec unavailable');

  const budget = AbortSignal.any([run.cancel.signal, AbortSignal.timeout(45_000)]);
  const deferred: VideoOption[] = [];
  let failure: unknown;
  for (const candidates of [options, deferred]) {
    for (const option of candidates) {
      budget.throwIfAborted();
      const peer = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
      run.peer = peer;
      try {
        const outgoing = peer.addTransceiver(video, { direction: 'sendonly', streams: [stream],
          sendEncodings: [{ maxBitrate: 2_500_000, maxFramerate: 30 }] });
        outgoing.setCodecPreferences(option.codecs);
        for (const track of stream.getAudioTracks()) {
          peer.addTransceiver(track, { direction: 'sendonly', streams: [stream] }).setCodecPreferences(audio!);
        }
        const signal = AbortSignal.any([budget, AbortSignal.timeout(15_000)]);
        run.release = await publishWhip(peer, grant, signal);
        try {
          await verifyEncoder(outgoing.sender, option.hardware, signal);
        } catch (error) {
          if (option.hardware && !budget.aborted) deferred.push({ ...option, hardware: false });
          throw error;
        }
        return peer;
      } catch (error) {
        peer.close();
        const release = run.release;
        run.release = undefined;
        await release?.();
        if (budget.aborted) throw error;
        failure = error;
      }
    }
  }
  throw failure ?? new Error('No working broadcast encoder');
}

export function createBrowserBroadcast(ctx: AppContext, roomId: string): { el: HTMLElement; destroy: () => void } {
  const roomPath = '/v1/rooms/' + encodeURIComponent(roomId);
  const devices = navigator.mediaDevices;
  const source = selectInput([
    { value: 'camera', label: t('egress.browserCamera') },
    ...(typeof devices?.getDisplayMedia === 'function' ? [{ value: 'screen', label: t('egress.browserScreen') }] : []),
  ], { value: 'camera', ariaLabel: t('egress.browserSource') });
  const start = button(t('egress.browserStart'), { variant: 'primary', size: 'sm' });
  const stop = button(t('egress.browserStop'), { variant: 'danger', size: 'sm' });
  const invite = button(t('egress.browserInvite'), { variant: 'subtle', size: 'sm', icon: 'copy' });
  const status = h('p', { class: 'muted', attrs: { role: 'status' } });
  const ready = typeof devices?.getUserMedia === 'function' && typeof RTCPeerConnection === 'function';
  let active: BroadcastRun | undefined;
  let destroyed = false;

  function updateControls(): void {
    start.disabled = !ready || Boolean(active);
    source.disabled = start.disabled;
    stop.disabled = !active;
  }

  function end(): void {
    const run = active;
    active = undefined;
    run?.cancel.abort();
    run?.peer?.close();
    run?.stream?.getTracks().forEach((track) => track.stop());
    void run?.release?.();
    updateControls();
  }

  if (!ready) status.textContent = t('egress.browserUnavailable');
  updateControls();
  stop.addEventListener('click', () => {
    end();
    status.textContent = t('egress.browserEnded');
  });
  start.addEventListener('click', async () => {
    if (active || destroyed) return;
    const run: BroadcastRun = { cancel: new AbortController() };
    active = run;
    updateControls();
    status.textContent = t('egress.browserConnecting');
    try {
      const stream = await (source.value === 'screen'
        ? devices.getDisplayMedia({ video: { frameRate: { ideal: 24, max: 30 } }, audio: true })
        : devices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 },
          frameRate: { ideal: 24, max: 30 } }, audio: true }));
      if (active !== run) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      run.stream = stream;
      for (const track of stream.getVideoTracks()) {
        track.addEventListener('ended', () => { if (active === run) stop.click(); }, { once: true });
      }
      const grant = await ctx.api.request<PublishGrant>(roomPath + '/live-publish/grant', { method: 'POST' });
      if (active !== run) return;
      const peer = await startPublisher(run, stream, grant);
      if (active !== run) {
        peer.close();
        await run.release?.();
        return;
      }
      const connectionFailed = () => {
        if (active === run && peer.connectionState === 'failed') {
          end();
          status.textContent = t('egress.browserFailed');
        }
      };
      peer.addEventListener('connectionstatechange', connectionFailed);
      status.textContent = t(grant.recording ? 'egress.browserActiveRecording' : 'egress.browserActive');
      connectionFailed();
    } catch {
      if (active !== run) return;
      end();
      status.textContent = t('egress.browserFailed');
    }
  });
  invite.addEventListener('click', async () => {
    invite.disabled = true;
    try {
      const link = await ctx.api.request<{ url: string }>(roomPath + '/live-playback/invitations', {
        method: 'POST', body: { ttlSec: 900 },
      });
      if (!destroyed) {
        const copied = await copyText(link.url);
        ctx.toast(t(copied ? 'egress.browserInviteCopied' : 'egress.linkCopyFailed'), copied ? 'success' : 'warning');
      }
    } catch {
      if (!destroyed) ctx.toast(t('egress.browserFailed'), 'error');
    } finally {
      invite.disabled = false;
    }
  });

  return {
    el: h('div', { class: 'stack' }, h('h3', { text: t('egress.browserTitle') }),
      h('p', { class: 'muted', text: t('egress.browserHint') }), field(t('egress.browserSource'), source),
      h('div', { class: 'actions' }, start, stop, invite), status),
    destroy: () => {
      destroyed = true;
      end();
    },
  };
}
