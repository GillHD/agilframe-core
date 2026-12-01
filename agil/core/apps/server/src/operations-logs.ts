// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import type { NodeHeartbeatRequest, NodeSummary, OperationsLogEntry, OperationsLogLevel, OperationsLogsQuery } from '@agil/protocol';
import { operationsLogMessagesRu } from '@agil/protocol';
import type { Logger } from './logger.js';

const retentionMs = 60 * 60_000;
const coreLimit = 512;
const nodeLimit = 96;
const sourceLimit = 512;

const coreEvents = new Map<string, [code: string, component: string, label?: string]>([
  ['AgilFrame server started', ['core_started', 'core']],
  ['AGIL Calls server started', ['core_started', 'core', 'AgilFrame server started']],
  ['leadership state', ['leadership_state', 'cluster', 'Core leadership initialized']],
  ['leader election failed to start; staying standby (fail closed)', ['leadership_unavailable', 'cluster', 'Leader election failed to start; Core remains in standby']],
  ['invalid external endpoint in env — feature will not be used', ['integration_endpoint_invalid', 'integrations', 'Configured external endpoint is invalid']],
  ['LiveKit control endpoint is not configured for room closure', ['livekit_control_unavailable', 'media']],
  ['LiveKit room cleanup failed', ['livekit_cleanup_failed', 'media']],
  ['room snapshot Redis store unavailable; falling back to the file store', ['redis_snapshot_unavailable', 'cluster', 'Redis snapshot store unavailable; using local files']],
  ['restored rooms from continuity snapshots', ['snapshot_restore_complete', 'cluster', 'Room snapshots restored']],
  ['room snapshot could not be restored', ['snapshot_restore_failed', 'cluster', 'Room snapshot could not be restored']],
  ['room snapshot save failed', ['snapshot_save_failed', 'cluster', 'Room snapshot save failed']],
  ['antivirus queue recovery failed', ['antivirus_recovery_failed', 'security', 'Antivirus queue recovery failed']],
  ['egress start refused', ['egress_capacity_unavailable', 'media', 'Egress capacity prevented a new recording or stream']],
  ['could not poll egress recording archive', ['egress_poll_failed', 'recordings', 'Could not check recording archive']],
  ['could not reconcile egress recording', ['egress_reconcile_failed', 'recordings', 'Could not reconcile media recording']],
  ['Local chat history cleanup failed', ['local_chat_cleanup_failed', 'storage']],
  ['PostgreSQL chat history cleanup failed', ['postgres_chat_cleanup_failed', 'storage']],
  ['webhook queue is full', ['webhook_queue_full', 'integrations', 'Webhook queue is full']],
  ['webhook delivery interrupted', ['webhook_interrupted', 'integrations', 'Webhook delivery interrupted']],
  ['provider fallback to builtin', ['provider_fallback', 'integrations', 'External provider unavailable; using built-in provider']],
  ['room routing failed', ['media_routing_failed', 'media', 'Room routing failed']],
  ['routing egress start failed', ['media_egress_start_failed', 'media', 'Media egress start failed']],
  ['local compliance engine failed', ['compliance_engine_failed', 'analysis', 'Local compliance engine failed']],
  ['ai agent call failed; continuing with local analysis', ['analysis_provider_unavailable', 'analysis', 'External analysis unavailable; continuing locally']],
]);

const egressCapacityLabels = new Map<string, string>([
  ['egress_cpu_capacity', 'Not enough CPU capacity for a new Egress job'],
  ['egress_memory_capacity', 'Not enough memory for a new Egress job'],
  ['egress_audio_capacity', 'Not enough audio processing capacity for a new Egress job'],
]);

const nodeEvents = new Map<string, [level: OperationsLogLevel, component: string, message: string]>([
  ['node_started', ['info', 'agent', 'Node Agent started']],
  ['node_registered', ['info', 'agent', 'Node registered with Core']],
  ['node_enrollment_retry', ['warn', 'agent', 'Enrollment failed; retry scheduled']],
  ['node_state_unreadable', ['warn', 'agent', 'Saved node state could not be read']],
  ['node_state_permissions', ['warn', 'agent', 'Node state file permissions required attention']],
  ['node_heartbeat_rejected', ['error', 'agent', 'Core rejected the node heartbeat']],
  ['node_heartbeat_failed', ['warn', 'agent', 'Node heartbeat failed']],
  ['node_media_started', ['info', 'media', 'Media processes started']],
  ['node_media_start_failed', ['error', 'media', 'Media processes failed to start']],
  ['node_media_disabled', ['warn', 'media', 'Bundled media processes are disabled']],
  ['node_module_command_failed', ['warn', 'modules', 'Module command failed']],
  ['node_key_rotation_failed', ['error', 'agent', 'Node credential rotation failed']],
  ['node_shutdown', ['info', 'agent', 'Node Agent is shutting down']],
]);

type NodeLogs = NonNullable<NodeHeartbeatRequest['operationsLogs']>;

interface BufferedNode {
  reportedAt: number;
  registeredAt: number;
  entries: Map<string, OperationsLogEntry>;
}

type NodeIdentity = Pick<NodeSummary, 'tenantId' | 'id' | 'registeredAt'>;

function nodeKey(tenantId: string, nodeId: string): string {
  return JSON.stringify([tenantId, nodeId]);
}

export class OperationsLogJournal {
  private readonly core: OperationsLogEntry[] = [];
  private readonly nodes = new Map<string, BufferedNode>();

  constructor(private readonly now: () => number = Date.now) {}

  observe(logger: Logger): Logger {
    const write = (level: OperationsLogLevel, message: string, meta?: Record<string, unknown>): void => {
      const event = coreEvents.get(message) ?? (level === 'error' && message.startsWith('request failed: ')
        ? ['request_failed', 'http', 'A Core request failed'] as const : undefined);
      if (event) {
        const [code, component, label] = event;
        const reasonCode = code === 'egress_capacity_unavailable' && typeof meta?.code === 'string' ? meta.code : '';
        const reason = egressCapacityLabels.get(reasonCode);
        this.core.push({
          ts: this.now(), level, component,
          code: reason ? reasonCode : code,
          message: reason ?? label ?? message,
        });
        if (this.core.length > coreLimit) this.core.shift();
      }
      logger[level](message, meta);
    };
    return {
      debug: (message, meta) => logger.debug(message, meta),
      info: (message, meta) => write('info', message, meta),
      warn: (message, meta) => write('warn', message, meta),
      error: (message, meta) => write('error', message, meta),
      child: (scope) => this.observe(logger.child(scope)),
    };
  }

  acceptNodeReport(node: NodeIdentity, events: NodeLogs): void {
    const now = this.now();
    const key = nodeKey(node.tenantId, node.id);
    const previous = this.nodes.get(key);
    const entries = previous?.registeredAt === node.registeredAt ? previous.entries : new Map<string, OperationsLogEntry>();
    for (const item of events) {
      const definition = nodeEvents.get(item.code);
      if (!definition || entries.has(item.id) || item.ts < now - retentionMs || item.ts > now + 60_000) continue;
      const [level, component, message] = definition;
      entries.set(item.id, { ts: Math.min(item.ts, now), level, component, message, code: item.code });
    }
    if (entries.size > nodeLimit) {
      for (const [id] of [...entries].sort((a, b) => b[1].ts - a[1].ts).slice(nodeLimit)) entries.delete(id);
    }
    this.nodes.delete(key);
    this.nodes.set(key, { reportedAt: now, registeredAt: node.registeredAt, entries });
    if (this.nodes.size > sourceLimit) {
      const oldest = this.nodes.keys().next().value;
      if (oldest !== undefined) this.nodes.delete(oldest);
    }
  }

  read(sourceNode: NodeIdentity | null, query: OperationsLogsQuery): OperationsLogEntry[] | null {
    const now = this.now();
    const node = sourceNode ? this.nodes.get(nodeKey(sourceNode.tenantId, sourceNode.id)) : undefined;
    if (sourceNode && (!node || node.registeredAt !== sourceNode.registeredAt || node.reportedAt < now - retentionMs)) return null;
    const entries = node ? [...node.entries.values()] : this.core;
    const since = Math.max(now - retentionMs, query.since ?? 0);
    const search = query.q?.toLowerCase();
    return entries.filter((entry) =>
      entry.ts >= since && (!query.level || entry.level === query.level) &&
      (!search || `${entry.code} ${entry.component ?? ''} ${entry.message} ${operationsLogMessagesRu[entry.code] ?? ''}`.toLowerCase().includes(search)))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, query.limit ?? 100)
      .map((entry) => {
        const localized = query.lang === 'ru' ? operationsLogMessagesRu[entry.code] : undefined;
        return localized ? { ...entry, message: localized } : entry;
      });
  }
}
