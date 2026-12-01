// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { AdminSessionClaims } from './admin-session.js';
import { HttpError } from './http.js';
import { RedisClient } from './redis-client.js';

export interface EditorSession {
  headers: { authorization?: string; 'x-api-key'?: string };
  tenantId: string;
  expiresAt: number;
}

const ROTATE_EDITOR = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local previous = redis.call('ZSCORE', KEYS[1], KEYS[3])
if not previous and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('SET', KEYS[2], ARGV[4], 'PX', tonumber(ARGV[3]) - tonumber(ARGV[1]))
redis.call('ZADD', KEYS[1], ARGV[3], KEYS[2])
if previous then
  redis.call('DEL', KEYS[3])
  redis.call('ZREM', KEYS[1], KEYS[3])
end
return 1
`;
const REMOVE_EDITOR = `redis.call('ZREM', KEYS[1], KEYS[2]); return redis.call('DEL', KEYS[2])`;

function storageError(): HttpError {
  return new HttpError(503, 'admin_session_storage_unavailable', 'Shared admin session storage is unavailable');
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Storage for established sessions. The Core signing key remains independent. */
export class RedisAdminSessions {
  private readonly client: RedisClient;
  private readonly encryptionKey: Buffer;
  private readonly prefix: string;
  private readonly editorIndex: string;

  constructor(url: string, secret: string) {
    this.client = new RedisClient({ url });
    this.encryptionKey = createHmac('sha256', secret).update('agil-editor-session-redis-v1').digest();
    this.prefix = `agil:auth:{${hash(this.encryptionKey).slice(0, 32)}}:`;
    this.editorIndex = `${this.prefix}editors`;
  }

  close(): void {
    this.client.close();
  }

  private async command(args: Array<string | number>) {
    try {
      await this.client.connect();
      return await this.client.command(args);
    } catch {
      throw storageError();
    }
  }

  private adminKey(jti: string): string {
    return `${this.prefix}admin:${hash(jti)}`;
  }

  private editorKey(id: string): string {
    return `${this.prefix}editor:${hash(id)}`;
  }

  async activateAdmin(claims: Pick<AdminSessionClaims, 'jti' | 'exp'>): Promise<void> {
    // Keep the marker through the verifier's expiry tolerance.
    const ttlMs = (claims.exp + 6) * 1000 - Date.now();
    if (ttlMs <= 0 || await this.command(['SET', this.adminKey(claims.jti), '1', 'PX', ttlMs]) !== 'OK') {
      throw storageError();
    }
  }

  async hasAdmin(jti: string): Promise<boolean> {
    return await this.command(['EXISTS', this.adminKey(jti)]) === 1;
  }

  async revokeAdmin(jti: string): Promise<void> {
    await this.command(['DEL', this.adminKey(jti)]);
  }

  async getEditor(id: string): Promise<EditorSession | undefined> {
    const key = this.editorKey(id);
    const value = await this.command(['GET', key]);
    if (value === null) return;
    if (typeof value !== 'string') throw storageError();
    try {
      const packed = Buffer.from(value, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, packed.subarray(0, 12));
      decipher.setAAD(Buffer.from(key));
      decipher.setAuthTag(packed.subarray(12, 28));
      const record = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]);
      return JSON.parse(record.toString('utf8')) as EditorSession;
    } catch {
      throw storageError();
    }
  }

  async rotateEditor(id: string, session: EditorSession, previous: string | undefined, limit: number): Promise<boolean> {
    const key = this.editorKey(id);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    cipher.setAAD(Buffer.from(key));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(session), 'utf8'), cipher.final()]);
    const packed = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
    const now = Date.now();
    if (session.expiresAt <= now) return false;
    return await this.command([
      'EVAL', ROTATE_EDITOR, 3, this.editorIndex, key, this.editorKey(previous ?? ''), now, limit, session.expiresAt, packed,
    ]) === 1;
  }

  async removeEditor(id: string): Promise<void> {
    await this.command(['EVAL', REMOVE_EDITOR, 2, this.editorIndex, this.editorKey(id)]);
  }
}
