import { createHash, createHmac, createPrivateKey, createPublicKey, sign, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { assertRateLimit, bearerToken, type TokenClaims } from './auth.js';
import type { Env } from './env.js';
import { HttpError, safeAudit, type RequestContext, type Router } from './http.js';
import { isValidRoomId, roomConfig, type Room } from './rooms.js';

const audience = 'agilframe-whep';
const grantSeconds = 120;
const cacheHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const invitationRequest = z.strictObject({ ttlSec: z.number().int().min(60).max(86_400).default(900) });

function httpsOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Private WHEP requires HTTPS origins without a path or credentials');
  }
  return url.origin;
}

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function roomIdentity(room: Room): string {
  return createHash('sha256').update(encode([room.tenantId, room.id, room.chatHistoryInstanceId])).digest('hex');
}

function requiredRoom(ctx: RequestContext, roomId: string): Room {
  const room = ctx.rooms.get(roomId);
  if (!room || (ctx.hostTenantId && ctx.hostTenantId !== room.tenantId)) {
    throw new HttpError(404, 'not_found', 'Broadcast not found');
  }
  return room;
}

function assertPlaybackEnabled(ctx: RequestContext, room: Room): void {
  const config = roomConfig(room, ctx.tenants.getConfig(room.tenantId));
  if (config.security.e2ee || !config.features.liveStreaming || !config.scale.streaming.enabled
    || config.scale.streaming.playbackProtocol !== 'whep'
    || (room.mediaMode !== 'sfu' && room.mediaMode !== 'broadcast')) {
    throw new HttpError(403, 'forbidden', 'Private WHEP playback is unavailable for this room');
  }
}

export function registerLivePlaybackRoutes(
  router: Router, env: Env, authorizeRoom: (ctx: RequestContext, room: Room) => TokenClaims | null,
): void {
  if (!env.whepViewerOrigin && !env.whepViewerKeyFile) return;
  if (!env.whepViewerOrigin || !env.whepViewerKeyFile) {
    throw new Error('Private WHEP requires AGIL_WHEP_VIEWER_ORIGIN and AGIL_WHEP_VIEWER_KEY_FILE');
  }
  const playerOrigin = httpsOrigin(env.publicOrigin);
  const mediaOrigin = httpsOrigin(env.whepViewerOrigin);
  const key = createPrivateKey(readFileSync(env.whepViewerKeyFile));
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('The private WHEP key must be RSA with at least 2048 bits');
  }
  const publicKey = createPublicKey(key);
  const kid = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('base64url');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  const jwtHeader = encode({ alg: 'RS256', typ: 'JWT', kid });
  const invitationKey = createHmac('sha256', key.export({ type: 'pkcs8', format: 'der' }))
    .update('agilframe/whep/invitation/v1').digest();
  const invitationSignature = (body: string) => createHmac('sha256', invitationKey).update(body).digest();

  router.get('/v1/live-playback/jwks.json', (ctx) => {
    ctx.send(200, { keys: [jwk] }, { 'cache-control': 'public, max-age=60' });
  });

  router.post('/v1/rooms/:roomId/live-playback/invitations', async (ctx) => {
    ctx.res.setHeader('cache-control', 'no-store');
    const room = requiredRoom(ctx, ctx.params.roomId ?? '');
    const actor = authorizeRoom(ctx, room);
    assertPlaybackEnabled(ctx, room);
    assertRateLimit(ctx.services.limiters.admin.check(`whep-invite:${room.tenantId}`), ctx, 'Too many viewer invitations');
    const { ttlSec } = await ctx.jsonSchema(invitationRequest);
    const identity = roomIdentity(room);
    const expiresAt = Math.min(Date.now() + ttlSec * 1000, room.durationDeadlineAt ?? Infinity);
    if (expiresAt <= Date.now()) throw new HttpError(404, 'not_found', 'Broadcast not found');
    const body = encode({ room: identity, expiresAt });
    const link = new URL('/live.html', playerOrigin);
    link.searchParams.set('broadcast', Buffer.from(room.id).toString('base64url'));
    link.hash = 'view=' + body + '.' + invitationSignature(body).toString('base64url');
    safeAudit(ctx.logger, ctx.services.audit, {
      type: 'admin.action', severity: 'info', tenantId: room.tenantId, roomId: room.id, ip: ctx.ip,
      ...(actor ? { participantId: actor.sub } : {}),
      message: 'Private WHEP viewer invitation created',
      details: { kind: 'whep.viewer.invitation.created', expiresAt },
    });
    ctx.send(201, { url: link.href, mediaPath: 'agil-' + identity, expiresAt }, cacheHeaders);
  });

  router.post('/v1/live-playback/:broadcastId', (ctx) => {
    ctx.res.setHeader('cache-control', 'no-store');
    assertRateLimit(ctx.services.limiters.join.check(`whep-view:${ctx.ipHash}`), ctx, 'Too many viewer requests');
    const raw = bearerToken(ctx.headers) ?? '';
    const [body, signature] = raw.split('.');
    const id = ctx.params.broadcastId ?? '';
    const roomId = /^[A-Za-z0-9_-]{2,86}$/.test(id) ? Buffer.from(id, 'base64url').toString('utf8') : '';
    if (!body || !signature || raw !== body + '.' + signature || !/^[A-Za-z0-9_-]{1,512}$/.test(body)
      || !/^[A-Za-z0-9_-]{43}$/.test(signature) || !isValidRoomId(roomId)
      || Buffer.from(roomId).toString('base64url') !== id
      || !timingSafeEqual(invitationSignature(body), Buffer.from(signature, 'base64url'))) {
      throw new HttpError(401, 'unauthorized', 'Invalid viewer invitation');
    }

    const invitation = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { room: string; expiresAt: number };
    const now = Date.now();
    if (invitation.expiresAt <= now) throw new HttpError(401, 'unauthorized', 'Viewer invitation expired');
    const room = requiredRoom(ctx, roomId);
    const identity = roomIdentity(room);
    if (invitation.room !== identity) throw new HttpError(403, 'forbidden', 'Invitation belongs to a different broadcast');
    assertPlaybackEnabled(ctx, room);
    const path = 'agil-' + identity;
    const expiration = Math.floor(Math.min(now + grantSeconds * 1000, invitation.expiresAt, room.durationDeadlineAt ?? Infinity) / 1000);
    if (expiration * 1000 <= now) throw new HttpError(401, 'unauthorized', 'Viewer invitation expired');
    const payload = encode({
      iss: playerOrigin, aud: audience, iat: Math.floor(now / 1000), exp: expiration,
      mediamtx_permissions: [{ action: 'read', path }],
    });
    const message = jwtHeader + '.' + payload;
    const signatureJwt = sign('RSA-SHA256', Buffer.from(message), key).toString('base64url');
    ctx.send(200, {
      whepUrl: new URL(`/${path}/whep`, mediaOrigin).href,
      bearerToken: message + '.' + signatureJwt,
      expiresAt: expiration * 1000,
    }, cacheHeaders);
  });
}
