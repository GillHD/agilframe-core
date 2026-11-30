export interface WhepOptions {
  bearerToken?: string;
  iceServers?: RTCIceServer[];
}

export interface LivePlayback {
  whepUrl?: string;
  hlsUrl?: string;
  whepOptions?: WhepOptions;
}

export class PlaybackAccessError extends Error {}

export function parseMediaUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('Invalid playback endpoint');
  }
  return url;
}

const MAX_GRANT_TTL_MS = 15 * 60_000;

function parseIceServers(value: unknown): RTCIceServer[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 8) throw new Error('Invalid ICE servers');
  return value.map((server: RTCIceServer) => {
    const urls = typeof server?.urls === 'string' ? [server.urls] : server?.urls;
    if (!Array.isArray(urls) || !urls.length || urls.length > 8 || !urls.every((url) =>
      typeof url === 'string' && /^stuns?:[^#\s@/?]+$|^turns?:[^#\s@/?]+(?:\?transport=(?:udp|tcp))?$/i.test(url),
    )) throw new Error('Invalid ICE server URL');
    if ((server.username !== undefined && typeof server.username !== 'string') ||
      (server.credential !== undefined && typeof server.credential !== 'string')) {
      throw new Error('Invalid ICE credentials');
    }
    if (urls.some((url) => /^turns?:/i.test(url)) &&
      (typeof server.username !== 'string' || !server.username || typeof server.credential !== 'string' || !server.credential)) {
      throw new Error('Missing TURN credentials');
    }
    return { urls, username: server.username, credential: server.credential };
  });
}

export async function resolvePlayback(location: URL, signal: AbortSignal, invitation?: string): Promise<LivePlayback> {
  const params = location.searchParams;
  const broadcast = params.get('broadcast');
  if (broadcast === null) {
    const whepUrl = params.get('whep')?.trim() || undefined;
    const hls = params.get('hls')?.trim();
    return {
      whepUrl: whepUrl ? parseMediaUrl(whepUrl).href : undefined,
      hlsUrl: hls ? parseMediaUrl(hls, location.href).href : undefined,
    };
  }

  if (!/^[a-z0-9_-]{1,128}$/i.test(broadcast)) throw new Error('Invalid broadcast ID');
  const endpoint = new URL('/v1/live-playback/' + broadcast, location.origin);
  if (endpoint.protocol !== 'https:') throw new Error('Playback grants require HTTPS');
  if (invitation !== undefined && !/^[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{43}$/.test(invitation)) {
    throw new PlaybackAccessError();
  }
  const response = await fetch(endpoint, {
    ...(invitation === undefined
      ? { credentials: 'same-origin' }
      : { method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer ' + invitation } }),
    redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal,
  });
  if ([401, 403].includes(response.status)) throw new PlaybackAccessError();
  if (!response.ok) throw new Error('Playback grant is unavailable');

  const { whepUrl, hlsUrl, bearerToken, expiresAt, iceServers } = await response.json();
  const now = Date.now();
  if (typeof whepUrl !== 'string' || typeof bearerToken !== 'string' || bearerToken.length > 8192 ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(bearerToken) || !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now || expiresAt > now + MAX_GRANT_TTL_MS) {
    throw new Error('Invalid playback grant');
  }
  const whep = parseMediaUrl(whepUrl);
  if (whep.protocol !== 'https:' || whep.search) throw new Error('Invalid WHEP grant endpoint');
  if (hlsUrl !== undefined && (typeof hlsUrl !== 'string' || !hlsUrl.trim())) throw new Error('Invalid HLS fallback endpoint');
  const hls = hlsUrl === undefined ? undefined : parseMediaUrl(hlsUrl, location.origin);
  if (hls && (hls.origin !== location.origin || hls.search)) {
    throw new Error('Invalid HLS fallback endpoint');
  }
  return {
    whepUrl: whep.href,
    hlsUrl: hls?.href,
    whepOptions: { bearerToken, iceServers: parseIceServers(iceServers) },
  };
}
