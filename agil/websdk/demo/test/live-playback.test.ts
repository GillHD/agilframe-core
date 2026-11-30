import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PlaybackAccessError, resolvePlayback } from '../src/live-playback.js';
import { startWhep } from '../src/whep.js';

const viewer = 'https://calls.example.test/live.html';
const source = 'https://media.example.test/whep';
const fallback = 'https://calls.example.test/stream/index.m3u8';
const grant = () => ({
  whepUrl: source,
  hlsUrl: '/stream/index.m3u8',
  bearerToken: 'test-playback-token',
  expiresAt: Date.now() + 60_000,
  iceServers: [{ urls: 'turns:turn.example.test:5349', username: 'viewer', credential: 'fixture' }],
});
const requestSignal = new AbortController().signal;

test('fetches a protected grant from the viewer origin using its session', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(grant()));
  const playback = await resolvePlayback(new URL(viewer + '?broadcast=fixture&whep=https://ignored.test'), requestSignal);
  const [url, request] = fetch.mock.calls[0].arguments as unknown as [URL, RequestInit];
  assert.equal(url.href, 'https://calls.example.test/v1/live-playback/fixture');
  assert.equal(request.credentials, 'same-origin');
  assert.equal(request.cache, 'no-store');
  assert.equal(request.redirect, 'error');
  assert.equal(playback.whepUrl, source);
  assert.equal(playback.hlsUrl, fallback);
  assert.deepEqual(playback.whepOptions, {
    bearerToken: 'test-playback-token',
    iceServers: [{ urls: ['turns:turn.example.test:5349'], username: 'viewer', credential: 'fixture' }],
  });
});

test('a protected viewer cannot use a query-string fallback when authorization fails', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  await assert.rejects(resolvePlayback(new URL(viewer + '?broadcast=fixture&hls=' + fallback), requestSignal), PlaybackAccessError);
});

test('exchanges a Core invitation in a same-origin POST without sending cookies', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(grant()));
  const invitation = 'fixture.' + 'a'.repeat(43);
  const location = new URL(viewer + '?broadcast=fixture');
  await resolvePlayback(location, requestSignal, invitation);
  const [url, request] = fetch.mock.calls[0].arguments as unknown as [URL, RequestInit];
  assert.equal(url.href, 'https://calls.example.test/v1/live-playback/fixture');
  assert.equal(request.method, 'POST');
  assert.equal(request.credentials, 'omit');
  assert.equal(new Headers(request.headers).get('authorization'), 'Bearer ' + invitation);
  await assert.rejects(resolvePlayback(location, requestSignal, 'invalid'), PlaybackAccessError);
  assert.equal(fetch.mock.callCount(), 1);
});

test('rejects expired grants, unsigned-route substitutions and unsafe endpoints', async (t) => {
  let payload = grant();
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
  const location = new URL(viewer + '?broadcast=fixture');
  for (const patch of [
    { expiresAt: Date.now() - 1000 },
    { expiresAt: Date.now() + 60 * 60_000 },
    { whepUrl: source + '?token=fixture' },
    { whepUrl: 'http://media.example.test/whep' },
    { hlsUrl: 'https://cdn.example.test/stream/index.m3u8' },
    { hlsUrl: '/stream/index.m3u8?token=fixture' },
    { iceServers: [{ urls: 'https://example.test' }] },
  ]) {
    payload = { ...grant(), ...patch } as ReturnType<typeof grant>;
    await assert.rejects(resolvePlayback(location, requestSignal));
  }
  fetch.mock.resetCalls();
  await assert.rejects(resolvePlayback(new URL(viewer + '?broadcast=..%2Ffixture'), requestSignal));
  assert.equal(fetch.mock.callCount(), 0);
});

class FakeConnection extends EventTarget {
  static configurations: RTCConfiguration[] = [];
  iceGatheringState = 'complete';
  localDescription = { sdp: 'test offer' };

  constructor(config: RTCConfiguration) {
    super();
    FakeConnection.configurations.push(config);
  }

  createOffer = async () => this.localDescription;
  setLocalDescription = async () => {};
  setRemoteDescription = async () => {};
  addTransceiver() {}
  close() {}
}

function replaceGlobal(t: TestContext, name: string, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  });
}

function mockPeer(t: TestContext, windowOptions: object = {}): void {
  replaceGlobal(t, 'RTCPeerConnection', FakeConnection);
  replaceGlobal(t, 'MediaStream', class {});
  replaceGlobal(t, 'window', { setTimeout, clearTimeout, addEventListener() {}, ...windowOptions });
}

test('uses server ICE configuration and authenticates WHEP session teardown', async (t) => {
  mockPeer(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('test answer', {
    status: 201, headers: { Location: '/whep/session' },
  }));
  const iceServers = [{ urls: 'stun:stun.example.test' }];
  const close = startWhep(source, () => {}, assert.fail, { iceServers, bearerToken: 'fixture' });
  await setImmediate();
  close();
  close();

  assert.deepEqual(FakeConnection.configurations.at(-1)?.iceServers, iceServers);
  const requests = fetch.mock.calls.map(({ arguments: args }) => {
    const [url, init] = args as unknown as [URL, RequestInit];
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture');
    return [init.method, url.href];
  });
  assert.deepEqual(requests, [['POST', source], ['DELETE', source + '/session']]);
});

test('does not send the WHEP bearer to a cross-origin session Location', async (t) => {
  mockPeer(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('test answer', {
    status: 201, headers: { Location: 'https://other.example.test/session' },
  }));
  const close = startWhep(source, () => {}, assert.fail, { bearerToken: 'fixture' });
  await setImmediate();
  close();
  assert.equal(fetch.mock.callCount(), 1);
});

function mockPlayer(t: TestContext, url: URL) {
  class Video extends EventTarget {
    src = '';
    srcObject = null;
    autoplay = false;
    currentTime = 0;
    error = null;
    muted = false;
    volume = 1;
    canPlayType = () => 'probably';
    hasAttribute = () => Boolean(this.src);
    removeAttribute = () => { this.src = ''; };
    load() {}
    play = async () => {};
  }
  const video = new Video();
  const badge = { dataset: {} };
  const mode = { textContent: '' };
  const status = { textContent: '' };
  const overlay = { hidden: false, contains: () => false };
  mockPeer(t, { location: url });
  replaceGlobal(t, 'document', {
    documentElement: { dataset: {} },
    querySelector: (selector: string) => ({
      '#live-video': video,
      '#live-status': status,
      '#live-overlay': overlay,
      '#live-badge': badge,
      '#live-mode': mode,
    } as Record<string, unknown>)[selector],
  });
  return { video, mode, status, overlay };
}

test('uses configured HLS after WHEP is unavailable and labels the active mode', async (t) => {
  const { video, mode, status, overlay } = mockPlayer(t, new URL(viewer + '?whep=' + source + '&hls=' + fallback));
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await import('../src/live.js?unavailable');
  await setImmediate();
  assert.equal(video.src, fallback);
  assert.match(mode.textContent, /HLS.*задержка/);
  assert.match(status.textContent, /Задержка может увеличиться/);
  video.dispatchEvent(new Event('playing'));
  assert.equal(overlay.hidden, true);
  assert.match(mode.textContent, /HLS.*задержка/);
});

test('does not open configured HLS when WHEP denies access', async (t) => {
  const { video, status } = mockPlayer(t, new URL(viewer + '?whep=' + source + '&hls=' + fallback));
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  await import('../src/live.js?unauthorized');
  await setImmediate();
  assert.equal(video.src, '');
  assert.match(status.textContent, /Для доступа/);
});

test('a WHEP-only link leaves the viewer on WHEP failure', async (t) => {
  const { video, status } = mockPlayer(t, new URL(viewer + '?whep=' + source));
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await import('../src/live.js?no-fallback');
  await setImmediate();
  assert.equal(video.src, '');
  assert.match(status.textContent, /недоступна/);
});
