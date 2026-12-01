import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { assertRateLimit, requireApiKeyTenant } from './auth.js';
import { HttpError, safeAudit, type RequestContext } from './http.js';

const prefix = 'agil_svc_';
const scopes = z.enum(['rooms:create', 'tokens:guest']);
const maxKeys = 2000;
const createKeySchema = z.strictObject({
  label: z.string().trim().min(1).max(100),
  scopes: z.array(scopes).min(1).max(scopes.options.length),
  ttlSec: z.number().int().min(60).max(90 * 86400),
});
const recordSchema = z.strictObject({
  id: z.uuid(),
  tenantId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  label: createKeySchema.shape.label,
  scopes: createKeySchema.shape.scopes,
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});
const storeSchema = z.strictObject({ version: z.literal(1), keys: z.array(recordSchema).max(maxKeys) });
type StoredKey = z.infer<typeof recordSchema>;
type Scope = z.infer<typeof scopes>;

function assertStandalone(ctx: RequestContext): void {
  if (ctx.env.redisUrl || ctx.env.clusterId || ctx.env.clusterRole !== 'leader') {
    throw new HttpError(503, 'service_keys_unavailable', 'Scoped service keys require a standalone Core');
  }
}

function storageFailure(): HttpError {
  return new HttpError(503, 'service_key_storage_unavailable', 'Service key storage is unavailable');
}

function loadKeys(ctx: RequestContext): StoredKey[] {
  try {
    const data = JSON.parse(readFileSync(path.join(ctx.env.dataDir, 'scoped-service-keys.json'), 'utf8'));
    return storeSchema.parse(data).keys;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw storageFailure();
  }
}

function saveKeys(ctx: RequestContext, keys: StoredKey[]): void {
  const file = path.join(ctx.env.dataDir, 'scoped-service-keys.json');
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(ctx.env.dataDir, { recursive: true });
    writeFileSync(temporary, JSON.stringify({ version: 1, keys }), { mode: 0o600, flush: true });
    renameSync(temporary, file);
  } catch {
    throw storageFailure();
  }
}

function metadata({ hash: _hash, ...key }: StoredKey): Omit<StoredKey, 'hash'> {
  return key;
}

function adminTenant(ctx: RequestContext): string {
  const tenantId = requireApiKeyTenant(ctx);
  assertStandalone(ctx);
  assertRateLimit(ctx.services.limiters.admin.check(`service-keys:admin:${tenantId}`), ctx, 'Too many service key requests');
  return tenantId;
}

function auditKey(ctx: RequestContext, tenantId: string, id: string, action: 'issued' | 'revoked'): void {
  safeAudit(ctx.logger, ctx.services.audit, {
    type: 'admin.action', severity: 'info', tenantId, ip: ctx.ip,
    message: `Scoped service key ${action}`, details: { serviceKeyId: id },
  });
}

export function listServiceKeysHandler(ctx: RequestContext): void {
  const tenantId = adminTenant(ctx);
  const now = Date.now();
  const keys = loadKeys(ctx).filter((key) => key.tenantId === tenantId && key.expiresAt > now).map(metadata);
  ctx.send(200, { keys }, { 'cache-control': 'no-store' });
}

export async function createServiceKeyHandler(ctx: RequestContext): Promise<void> {
  const tenantId = adminTenant(ctx);
  const body = await ctx.jsonSchema(createKeySchema);
  const now = Date.now();
  const keys = loadKeys(ctx).filter((key) => key.expiresAt > now);
  if (keys.length >= maxKeys || keys.filter((key) => key.tenantId === tenantId).length >= 32) {
    throw new HttpError(409, 'service_key_limit', 'Active service key limit reached');
  }
  const secret = prefix + randomBytes(32).toString('base64url');
  const key: StoredKey = {
    id: randomUUID(), tenantId, label: body.label, scopes: [...new Set(body.scopes)],
    createdAt: now, expiresAt: now + body.ttlSec * 1000,
    hash: createHash('sha256').update(secret).digest('hex'),
  };
  saveKeys(ctx, [...keys, key]);
  auditKey(ctx, tenantId, key.id, 'issued');
  ctx.send(201, { key: { ...metadata(key), secret } }, { 'cache-control': 'no-store' });
}

export function revokeServiceKeyHandler(ctx: RequestContext): void {
  const tenantId = adminTenant(ctx);
  const id = ctx.params.keyId;
  const keys = loadKeys(ctx);
  if (!id || !keys.some((key) => key.tenantId === tenantId && key.id === id)) {
    throw new HttpError(404, 'not_found', 'Service key not found');
  }
  saveKeys(ctx, keys.filter((key) => key.tenantId !== tenantId || key.id !== id));
  auditKey(ctx, tenantId, id, 'revoked');
  ctx.send(200, { ok: true }, { 'cache-control': 'no-store' });
}

/** Call only on a route explicitly accepting the requested scope. */
export function serviceKeyFor(ctx: RequestContext, scope: Scope): Pick<StoredKey, 'id' | 'tenantId' | 'expiresAt'> | undefined {
  const raw = ctx.headers['x-api-key'];
  if (typeof raw !== 'string' || !raw.startsWith(prefix) ||
      Object.hasOwn(ctx.env.apiKeys, raw) || raw === ctx.env.platformKey) return undefined;
  if (ctx.headers.origin !== undefined || ctx.headers['sec-fetch-site'] !== undefined ||
      ctx.headers.authorization !== undefined) {
    throw new HttpError(403, 'forbidden', 'Use scoped service keys only from a server with no other credential');
  }
  assertStandalone(ctx);
  assertRateLimit(ctx.services.limiters.admin.check(`service-keys:request:${ctx.ipHash}`), ctx, 'Too many service key requests');
  if (!/^agil_svc_[A-Za-z0-9_-]{43}$/.test(raw)) {
    throw new HttpError(401, 'unauthorized', 'Service key is invalid or expired');
  }
  const digest = createHash('sha256').update(raw).digest();
  const now = Date.now();
  const key = loadKeys(ctx).find((candidate) =>
    candidate.expiresAt > now && timingSafeEqual(digest, Buffer.from(candidate.hash, 'hex')));
  if (!key || ctx.tenants.isRetired(key.tenantId)) {
    throw new HttpError(401, 'unauthorized', 'Service key is invalid or expired');
  }
  if (!key.scopes.includes(scope)) {
    throw new HttpError(403, 'forbidden', 'Service key does not permit this operation');
  }
  assertRateLimit(ctx.services.limiters.admin.check(`service-keys:tenant:${key.tenantId}`), ctx, 'Too many service key requests');
  return { id: key.id, tenantId: key.tenantId, expiresAt: key.expiresAt };
}
