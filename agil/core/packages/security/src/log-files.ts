// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { appendFileSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensureDir } from './storage.js';

export interface LogFileOptions {
  maxBytes?: number;
  /** Number of files per stream, including the active file. Zero disables the count limit. */
  maxFiles?: number;
  retentionMs?: number;
}

const DAY_MS = 86_400_000;
const LOG_NAME = /^([A-Za-z0-9._-]+)\.(jsonl|log)(?:\.(\d{13})-[a-f0-9-]{36})?$/;

export class LogFiles {
  constructor(private readonly dir: string, private readonly options: LogFileOptions) {
    ensureDir(dir);
  }

  append(name: string, line: string): void {
    const file = join(this.dir, name);
    const now = Date.now();
    const data = `${line}\n`;
    const { maxBytes = 0, retentionMs = 0 } = this.options;
    const active = maxBytes || retentionMs ? statSync(file, { throwIfNoEntry: false }) : undefined;
    const rotate = active?.size && ((maxBytes > 0 && active.size + Buffer.byteLength(data) > maxBytes) ||
      (retentionMs > 0 && Math.floor(now / DAY_MS) > Math.floor(active.mtimeMs / DAY_MS)));
    if (rotate) renameSync(file, `${file}.${now}-${randomUUID()}`);
    appendFileSync(file, data, { encoding: 'utf8', mode: 0o600 });
    if (rotate) this.sweep(now, name);
  }

  /** Retain only files belonging to the selected streams. */
  sweep(now = Date.now(), only?: string): void {
    const { maxFiles = 0, retentionMs = 0 } = this.options;
    if (maxFiles <= 0 && retentionMs <= 0) return;
    const streams = new Map<string, Array<{ path: string; time: number; active: boolean }>>();
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      const match = LOG_NAME.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      const [, stem, extension, rotated] = match;
      const name = `${stem}.${extension}`;
      if (only && name !== only) continue;
      const file = join(this.dir, entry.name);
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const time = stat.mtimeMs;
      if (retentionMs > 0 && time <= now - retentionMs) {
        unlinkSync(file);
        continue;
      }
      const stream = streams.get(name) ?? [];
      stream.push({ path: file, time, active: !rotated });
      streams.set(name, stream);
    }
    if (maxFiles > 0) for (const stream of streams.values()) {
      stream.sort((a, b) => Number(b.active) - Number(a.active) || b.time - a.time);
      for (const file of stream.slice(maxFiles)) unlinkSync(file.path);
    }
  }
}
