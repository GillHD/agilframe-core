import { randomBytes } from 'node:crypto';
import type { EditorSession } from './admin-session-redis.js';
import { adminCredential, header } from './auth.js';
import type { Env } from './env.js';
import { HttpError, type RequestContext, type Router } from './http.js';

const COOKIE = 'agil_editor_session';
const sessionPath = '/v1/admin/editor-session';
const sessionsByCore = new WeakMap<Env, Map<string, EditorSession>>();
const maxEditorSessions = 4096;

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

async function readSession(ctx: RequestContext): Promise<EditorSession | undefined> {
  const id = sessionId(ctx);
  if (!id) return;
  const sessions = sessionsByCore.get(ctx.env);
  const session = ctx.adminSessions ? await ctx.adminSessions.getEditor(id) : sessions?.get(id);
  if (!session) return;
  const credential = adminCredential(ctx.env, session.headers);
  if (session.expiresAt <= Date.now() || credential?.tenantId !== session.tenantId
      || ctx.tenants.isRetired(session.tenantId) || (ctx.hostTenantId && ctx.hostTenantId !== session.tenantId)) {
    sessions?.delete(id);
    return;
  }
  if (ctx.adminSessions && credential.via === 'admin-session'
      && !await ctx.adminSessions.hasAdmin(credential.session.jti)) return;
  return session;
}

export async function attachEditorCredential(ctx: RequestContext): Promise<void> {
  if (!isEditorRequest(ctx) || ctx.headers.authorization || ctx.headers['x-api-key']) return;
  const allowed = (ctx.method === 'GET' && /^\/v1\/tenants\/[^/]+\/config\/(?:backup|versions(?:\/[^/]+)?)$/.test(ctx.path))
    || (ctx.method === 'PATCH' && /^\/v1\/tenants\/[^/]+\/config$/.test(ctx.path))
    || (ctx.method === 'POST' && ['/v1/admin/assistant', '/v1/admin/guard/assess'].includes(ctx.path));
  if (!allowed) return;
  const session = await readSession(ctx);
  if (session) ctx.headers = { ...ctx.headers, ...session.headers };
}

export function registerEditorSessionRoutes(router: Router): void {
  const noCache = { 'cache-control': 'private, no-store' };
  const requireSameOrigin = (ctx: RequestContext) => {
    if (!isEditorRequest(ctx)) throw new HttpError(403, 'forbidden', 'Editor session requires a same-origin request');
  };
  router.get(sessionPath, async (ctx) => {
    requireSameOrigin(ctx);
    const session = await readSession(ctx);
    if (!session) throw new HttpError(401, 'unauthorized', 'Editor session is missing or expired');
    ctx.send(200, { tenantId: session.tenantId }, noCache);
  });
  router.post(sessionPath, async (ctx) => {
    requireSameOrigin(ctx);
    const credential = adminCredential(ctx.env, ctx.headers);
    if (!credential || ctx.tenants.isRetired(credential.tenantId)
        || (ctx.hostTenantId && ctx.hostTenantId !== credential.tenantId)) {
      throw new HttpError(401, 'unauthorized', 'A valid tenant credential is required');
    }
    const currentId = sessionId(ctx);
    const current = await readSession(ctx);
    const headers: EditorSession['headers'] = credential.via === 'api-key'
      ? { 'x-api-key': header(ctx.headers, 'x-api-key') } : { authorization: header(ctx.headers, 'authorization') };
    const now = Date.now();
    const deadline = now + ctx.env.adminSessionTtlSec * 1000;
    const expiresAt = credential.via === 'api-key' ? deadline : Math.min(deadline, credential.session.exp * 1000);
    const ttl = Math.ceil((expiresAt - now) / 1000);
    if (ttl <= 0) throw new HttpError(401, 'unauthorized', 'Admin session is expired');
    if (current && current.expiresAt > now + ttl * 500
        && current.headers.authorization === headers.authorization
        && current.headers['x-api-key'] === headers['x-api-key']) {
      ctx.sendRaw(204, Buffer.alloc(0), noCache);
      return;
    }
    const id = randomBytes(32).toString('hex');
    const session = { headers, tenantId: credential.tenantId, expiresAt };
    if (ctx.adminSessions) {
      if (!await ctx.adminSessions.rotateEditor(id, session, currentId, maxEditorSessions)) {
        throw new HttpError(503, 'editor_sessions_full', 'Editor session capacity reached');
      }
    } else {
      let sessions = sessionsByCore.get(ctx.env);
      if (!sessions) sessionsByCore.set(ctx.env, sessions = new Map());
      if (currentId) sessions.delete(currentId);
      for (const [storedId, stored] of sessions) if (stored.expiresAt <= now) sessions.delete(storedId);
      if (sessions.size >= maxEditorSessions) {
        const oldest = sessions.keys().next().value;
        if (oldest) sessions.delete(oldest);
      }
      sessions.set(id, session);
    }
    ctx.sendRaw(204, Buffer.alloc(0), { ...noCache, 'set-cookie': cookie(ctx, id, ttl) });
  });
  router.delete(sessionPath, async (ctx) => {
    requireSameOrigin(ctx);
    const id = sessionId(ctx);
    ctx.res.setHeader('set-cookie', cookie(ctx, '', 0));
    if (id && ctx.adminSessions) await ctx.adminSessions.removeEditor(id);
    else if (id) sessionsByCore.get(ctx.env)?.delete(id);
    ctx.sendRaw(204, Buffer.alloc(0), noCache);
  });
}
