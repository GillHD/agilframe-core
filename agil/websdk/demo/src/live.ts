/**
 * Public broadcast viewer. Opens an HLS playlist or a WHEP endpoint without
 * joining the meeting. HLS uses the browser backend or hls.js.
 */
import Hls from 'hls.js';
import { PlaybackAccessError, resolvePlayback, type LivePlayback } from './live-playback.js';
import { startWhep } from './whep.js';

const params = new URLSearchParams(window.location.search);
const title = params.get('title')?.trim() || 'Трансляция AgilFrame';
const theme = params.get('theme');
const WHEP_RETRY_DELAY_MS = 4000;
const WHEP_RETRY_LIMIT = 3;

function playbackLocation(): { location: URL; invitation?: string } {
  const location = new URL(window.location.href);
  const broadcastId = location.searchParams.get('broadcast');
  if (broadcastId === null) return { location };
  const fromLink = new URLSearchParams(location.hash.slice(1)).get('view');
  if (fromLink !== null) {
    location.hash = '';
    history.replaceState({ ...history.state, broadcastId, viewerInvitation: fromLink }, '', location);
    return { location, invitation: fromLink };
  }
  const { broadcastId: savedId, viewerInvitation } = history.state ?? {};
  return { location, invitation: broadcastId === savedId && typeof viewerInvitation === 'string' ? viewerInvitation : undefined };
}

const video = document.querySelector<HTMLVideoElement>('#live-video');
const overlay = document.querySelector<HTMLElement>('#live-overlay');
const status = document.querySelector<HTMLElement>('#live-status');
const titleEl = document.querySelector<HTMLElement>('#live-title');
const retry = document.querySelector<HTMLButtonElement>('#live-retry');
const start = document.querySelector<HTMLButtonElement>('#live-start');
const sound = document.querySelector<HTMLButtonElement>('#live-sound');
const badge = document.querySelector<HTMLElement>('#live-badge');
const modeLabel = document.querySelector<HTMLElement>('#live-mode');
const accessMessage = 'Для доступа к трансляции попросите организатора прислать новую ссылку.';

if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
if (titleEl) titleEl.textContent = title;
document.title = `${title} — AgilFrame`;
if (video) video.muted = true;

let hls: Hls | null = null;
let closeWhep: (() => void) | undefined;
let retryTimer: number | null = null;
let loadVersion = 0;
let whepPlayed = false;
let whepRetries = 0;
let pendingGrant: AbortController | undefined;
let mode: 'whep' | 'hls' | null = null;
let usingFallback = false;
let fallbackUrl: string | undefined;

function setMode(next: typeof mode): void {
  mode = next;
  const label = next === 'whep' ? 'WebRTC'
    : next === 'hls' && usingFallback ? 'HLS · задержка выше'
    : next === 'hls' ? 'HLS' : 'Трансляция';
  if (badge) badge.title = next === 'whep' ? 'WebRTC · низкая задержка' : label;
  if (modeLabel) modeLabel.textContent = label;
}

function clearRetry(): void {
  if (retryTimer === null) return;
  window.clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleWhepRetry(): void {
  if (!whepPlayed || whepRetries >= WHEP_RETRY_LIMIT) return;
  retryTimer = window.setTimeout(() => {
    whepRetries += 1;
    void load();
  }, WHEP_RETRY_DELAY_MS);
}

function setStatus(text: string, kind: 'info' | 'error' | 'play' = 'info', retryable = kind === 'error'): void {
  const focused = document.activeElement;
  if (status) status.textContent = text;
  if (overlay) overlay.hidden = false;
  // Only offer a retry when reconnecting can help.
  if (retry) retry.hidden = kind !== 'error' || !retryable;
  if (start) start.hidden = kind !== 'play';
  // Native video fullscreen hides the sibling status overlay and its controls.
  if (video && document.fullscreenElement === video) {
    void document.exitFullscreen().then(() => {
      // Chromium can restore focus to the fullscreen video on exit.
      const active = document.activeElement;
      if (overlay && !overlay.hidden && (active === video || active === document.body)) {
        status?.focus({ preventScroll: true });
      }
    }).catch(() => { /* fullscreen might already be closing */ });
  }
  if (video) video.inert = true;
  if (focused === video || (focused === retry && retry?.hidden) || (focused === start && start?.hidden)) {
    status?.focus({ preventScroll: true });
  }
  if (badge) badge.dataset.state = kind;
}

function resetPlayback(): void {
  clearRetry();
  pendingGrant?.abort();
  pendingGrant = undefined;
  setMode(null);
  fallbackUrl = undefined;
  const player = hls;
  hls = null;
  player?.destroy();
  closeWhep?.();
  closeWhep = undefined;
  if (!video) return;
  video.srcObject = null;
  if (video.hasAttribute('src')) {
    video.removeAttribute('src');
    video.load();
  }
}

function fail(text: string, retryable = true): void {
  ++loadVersion;
  resetPlayback();
  setStatus(text, 'error', retryable);
}

function fallbackToHls(): boolean {
  if (mode !== 'whep' || !fallbackUrl) return false;
  const source = fallbackUrl;
  const version = ++loadVersion;
  resetPlayback();
  usingFallback = true;
  startHls(source, version);
  return true;
}

function play(version: number): void {
  void video?.play().catch((error: unknown) => {
    if (version !== loadVersion) return;
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      setStatus('Нажмите кнопку воспроизведения, чтобы смотреть трансляцию.', 'play');
    } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
      if (!fallbackToHls()) fail('Не удалось воспроизвести трансляцию.');
    }
  });
}

async function load(): Promise<void> {
  if (!video) return;
  const version = ++loadVersion;
  resetPlayback();
  setStatus('Подключаемся к трансляции…');
  const request = new AbortController();
  pendingGrant = request;
  const grantTimeout = window.setTimeout(() => request.abort(), 12_000);
  let playback: LivePlayback;
  try {
    const { location, invitation } = playbackLocation();
    playback = await resolvePlayback(location, request.signal, invitation);
  } catch (error) {
    if (version !== loadVersion) return;
    if (error instanceof PlaybackAccessError) fail(accessMessage, false);
    else fail('Не удалось открыть трансляцию. Проверьте ссылку или повторите попытку.');
    return;
  } finally {
    window.clearTimeout(grantTimeout);
  }
  if (version !== loadVersion) return;
  pendingGrant = undefined;
  if (playback.whepUrl && !usingFallback) {
    setMode('whep');
    fallbackUrl = playback.hlsUrl;
    try {
      closeWhep = startWhep(playback.whepUrl, (stream) => {
        if (version !== loadVersion) return;
        video.srcObject = stream;
        play(version);
      }, (failure) => {
        if (version !== loadVersion) return;
        if (failure === 'access') {
          fail(accessMessage, false);
          return;
        }
        if (!fallbackToHls()) {
          fail(failure === 'disconnected' ? 'Связь с трансляцией прервалась.' : 'Трансляция сейчас недоступна.');
          scheduleWhepRetry();
        }
      }, playback.whepOptions);
    } catch {
      if (!fallbackToHls()) fail('Не удалось открыть WebRTC-трансляцию.', false);
    }
    return;
  }
  if (!playback.hlsUrl) {
    fail(usingFallback ? 'Резервная трансляция HLS больше недоступна.' : 'Откройте полную ссылку на трансляцию.', false);
    return;
  }
  startHls(playback.hlsUrl, version);
}

function startHls(hlsUrl: string, version: number): void {
  if (!video) return;
  setMode('hls');
  setStatus(usingFallback ? 'Переключаемся на HLS. Задержка может увеличиться.' : 'Подключаемся к трансляции…');
  video.autoplay = true;

  const nativeHls = video.canPlayType('application/vnd.apple.mpegurl');
  const jsHls = Hls.isSupported();
  if (nativeHls === 'probably' || (nativeHls && !jsHls)) {
    video.src = hlsUrl;
    play(version);
    return;
  }
  if (!jsHls) {
    fail('Этот браузер не поддерживает HLS. Откройте ссылку в Safari или Chrome.', false);
    return;
  }
  const player = new Hls({ lowLatencyMode: true, backBufferLength: 30 });
  hls = player;
  let recoveredMediaError = false;
  player.on(Hls.Events.MANIFEST_PARSED, () => play(version));
  player.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal || version !== loadVersion) return;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      if (data.response?.code === 401 || data.response?.code === 403) {
        fail(accessMessage, false);
        return;
      }
      setStatus('Подключаемся снова…', 'error');
      clearRetry();
      retryTimer = window.setTimeout(load, 4000);
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredMediaError) {
      recoveredMediaError = true;
      setStatus('Восстанавливаем воспроизведение…');
      player.recoverMediaError();
    } else {
      fail('Не удалось воспроизвести трансляцию.');
    }
  });
  player.loadSource(hlsUrl);
  player.attachMedia(video);
}

function onPlaying(): void {
  if (!mode) return;
  if (mode === 'whep') {
    if (!video?.srcObject) return;
    whepPlayed = true;
    whepRetries = 0;
  }
  clearRetry();
  const focusInOverlay = overlay?.contains(document.activeElement);
  if (overlay) overlay.hidden = true;
  if (video) {
    video.inert = false;
    if (focusInOverlay) video.focus({ preventScroll: true });
  }
  if (badge) badge.dataset.state = 'live';
}

video?.addEventListener('playing', onPlaying);
video?.addEventListener('waiting', () => {
  if (!usingFallback && video.currentTime === 0 && badge?.dataset.state === 'info') setStatus('Буферизация…');
});
video?.addEventListener('error', () => {
  if (mode && video.error && !fallbackToHls()) fail('Не удалось воспроизвести трансляцию.');
});

retry?.addEventListener('click', () => {
  whepRetries = 0;
  void load();
  status?.focus({ preventScroll: true });
});
start?.addEventListener('click', () => play(loadVersion));
function syncSoundButton(): void {
  if (!video || !sound) return;
  const audible = !video.muted && video.volume > 0;
  sound.setAttribute('aria-pressed', String(audible));
  sound.textContent = audible ? 'Выключить звук' : 'Включить звук';
}
video?.addEventListener('volumechange', syncSoundButton);
sound?.addEventListener('click', () => {
  if (!video) return;
  const audible = !video.muted && video.volume > 0;
  video.muted = audible;
  if (!audible && video.volume === 0) video.volume = 1;
  syncSoundButton();
});

void load();
window.addEventListener('hashchange', () => {
  if (!new URLSearchParams(location.hash.slice(1)).has('view')) return;
  usingFallback = false;
  whepPlayed = false;
  whepRetries = 0;
  void load();
});
window.addEventListener('pagehide', () => {
  ++loadVersion;
  resetPlayback();
});
window.addEventListener('pageshow', (event) => { if (event.persisted) void load(); });
