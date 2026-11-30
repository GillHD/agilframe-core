import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { adminCredential } from './auth.js';
import type { Env } from './env.js';
import { HttpError, type RequestContext, type Router } from './http.js';

const COOKIE = 'agil_editor_session';
const sessionPath = '/v1/admin/editor-session';
const sessionsByCore = new WeakMap<Env, Map<string, EditorSession>>();

interface EditorSession {
  headers: IncomingHttpHeaders;
  tenantId: string;
  expiresAt: number;
}

function isEditorRequest(ctx: RequestContext): boolean {
  return ctx.headers['sec-fetch-site'] === 'same-origin'
    && ctx.headers['x-agil-editor-session'] === '1';
}

function sessionId(ctx: RequestContext): string | undefined {
  return ctx.headers.cookie?.match(/(?:^|;\s*)agil_editor_session=([a-f0-9]{64})(?=;|$)/)?.[1];
}

function cookie(ctx: RequestContext, id: string, seconds: number): string {
  const secure = ctx.headers.origin?.startsWith('https://') || ctx.env.publicOrigin.startsWith('https://');
  return `${COOKIE}=${id}; Path=/v1; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
}

function readSession(ctx: RequestContext): EditorSession | undefined {
  const id = sessionId(ctx);
  const sessions = sessionsByCore.get(ctx.env);
  const session = id && sessions?.get(id);
  if (!id || !session) return;
  const credential = adminCredential(ctx.env, session.headers);
  if (session.expiresAt <= Date.now() || credential?.tenantId !== session.tenantId
      || ctx.tenants.isRetired(session.tenantId) || (ctx.hostTenantId && ctx.hostTenantId !== session.tenantId)) {
    sessions?.delete(id);
    return;
  }
  return session;
}

export function attachEditorCredential(ctx: RequestContext): void {
  if (!isEditorRequest(ctx) || ctx.headers.authorization || ctx.headers['x-api-key']) return;
  const allowed = (ctx.method === 'GET' && /^\/v1\/tenants\/[^/]+\/config\/backup$/.test(ctx.path))
    || (ctx.method === 'PATCH' && /^\/v1\/tenants\/[^/]+\/config$/.test(ctx.path))
    || (ctx.method === 'POST' && ['/v1/admin/assistant', '/v1/admin/guard/assess'].includes(ctx.path));
  if (!allowed) return;
  const session = readSession(ctx);
  if (session) ctx.headers = { ...ctx.headers, ...session.headers };
}

export function registerEditorSessionRoutes(router: Router): void {
  const noCache = { 'cache-control': 'private, no-store' };
  const requireSameOrigin = (ctx: RequestContext) => {
    if (!isEditorRequest(ctx)) throw new HttpError(403, 'forbidden', 'Editor session requires a same-origin request');
  };
  router.get(sessionPath, (ctx) => {
    requireSameOrigin(ctx);
    const session = readSession(ctx);
    if (!session) throw new HttpError(401, 'unauthorized', 'Editor session is missing or expired');
    ctx.send(200, { tenantId: session.tenantId }, noCache);
  });
  router.post(sessionPath, (ctx) => {
    requireSameOrigin(ctx);
    const credential = adminCredential(ctx.env, ctx.headers);
    if (!credential || ctx.tenants.isRetired(credential.tenantId)
        || (ctx.hostTenantId && ctx.hostTenantId !== credential.tenantId)) {
      throw new HttpError(401, 'unauthorized', 'A valid tenant credential is required');
    }
    let sessions = sessionsByCore.get(ctx.env);
    if (!sessions) sessionsByCore.set(ctx.env, sessions = new Map());
    const currentId = sessionId(ctx);
    const current = readSession(ctx);
    const headers: IncomingHttpHeaders = credential.via === 'api-key'
      ? { 'x-api-key': ctx.headers['x-api-key'] } : { authorization: ctx.headers.authorization };
    const now = Date.now();
    const ttl = ctx.env.adminSessionTtlSec;
    if (current && current.expiresAt > now + ttl * 500
        && current.headers.authorization === headers.authorization
        && current.headers['x-api-key'] === headers['x-api-key']) {
      ctx.sendRaw(204, Buffer.alloc(0), noCache);
      return;
    }
    if (currentId) sessions.delete(currentId);
    for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
    if (sessions.size >= 4096) {
      const oldest = sessions.keys().next().value;
      if (oldest) sessions.delete(oldest);
    }
    const id = randomBytes(32).toString('hex');
    sessions.set(id, { headers, tenantId: credential.tenantId, expiresAt: now + ttl * 1000 });
    ctx.sendRaw(204, Buffer.alloc(0), { ...noCache, 'set-cookie': cookie(ctx, id, ttl) });
  });
  router.delete(sessionPath, (ctx) => {
    requireSameOrigin(ctx);
    const id = sessionId(ctx);
    if (id) sessionsByCore.get(ctx.env)?.delete(id);
    ctx.sendRaw(204, Buffer.alloc(0), { ...noCache, 'set-cookie': cookie(ctx, '', 0) });
  });
}
