import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startTestServer, type TestServer } from './helpers.js';

const headers = { 'x-api-key': 'dev-key' };
const previewPath = '/v1/admin/scale/viewer-routing/preview';
const nodes = [
  { id: 'near', hlsCapacity: 1_000, whepCapacity: 100 },
  { id: 'regional', hlsCapacity: 800, whepCapacity: 50 },
  { id: 'far', hlsCapacity: 0, whepCapacity: 200 },
];
const samples = [
  { nodeId: 'far', latencyMs: 96, whepViewers: 0 },
  { nodeId: 'regional', latencyMs: 38, hlsViewers: 80, whepViewers: 20 },
  { nodeId: 'near', latencyMs: 14, hlsViewers: 400, whepViewers: 35 },
];

let server: TestServer;
before(async () => { server = await startTestServer({ platformKey: 'test-platform-key' }); });
after(async () => { await server.close(); });

function savePolicy(viewerRouting: Record<string, unknown>) {
  return server.api('PUT', '/v1/admin/scale', {
    headers,
    body: { scale: { streaming: { viewerRouting } } },
  });
}

test('viewer preview applies the tenant policy and shared HLS/WHEP load to eligible nodes', async () => {
  assert.equal((await savePolicy({ nodes })).status, 200);
  const balanced = await server.api('POST', previewPath, { headers, body: { protocol: 'whep', samples } });
  assert.deepEqual(balanced.body, { status: 'selected', nodeId: 'regional', policy: 'balanced' });

  assert.equal((await savePolicy({ policy: 'load' })).status, 200);
  const load = await server.api('POST', previewPath, { headers, body: { protocol: 'whep', samples } });
  assert.equal(load.body.nodeId, 'far');
  const hls = await server.api('POST', previewPath, { headers, body: { protocol: 'hls', samples } });
  assert.equal(hls.body.nodeId, 'regional');

  assert.equal((await savePolicy({ policy: 'latency' })).status, 200);
  const latency = await server.api('POST', previewPath, { headers, body: { protocol: 'whep', samples } });
  assert.equal(latency.body.nodeId, 'near');
});

test('viewer preview rejects saturated and unreachable nodes and uses configured order for near ties', async () => {
  assert.equal((await savePolicy({ policy: 'balanced', nodes })).status, 200);
  const sampleSet = [
    { nodeId: 'far', latencyMs: null, whepViewers: 0 },
    { nodeId: 'regional', latencyMs: 10, hlsViewers: 128, whepViewers: 0 },
    { nodeId: 'near', latencyMs: 15, hlsViewers: 100, whepViewers: 10 },
  ];
  const tie = await server.api('POST', previewPath, { headers, body: { protocol: 'whep', samples: sampleSet } });
  assert.equal(tie.body.nodeId, 'near');

  sampleSet[2]!.whepViewers = 90;
  const atCapacity = await server.api('POST', previewPath, { headers, body: { protocol: 'whep', samples: sampleSet } });
  assert.equal(atCapacity.body.nodeId, 'regional');

  sampleSet[1]!.latencyMs = null;
  const noRoute = await server.api('POST', previewPath, { headers, body: { protocol: 'whep', samples: sampleSet } });
  assert.deepEqual(noRoute.body, { status: 'no_eligible_node', nodeId: null, policy: 'balanced' });

  const incomplete = await server.api('POST', previewPath, {
    headers,
    body: { protocol: 'whep', samples: [{ nodeId: 'regional', latencyMs: 10 }, { nodeId: 'near', latencyMs: 15 }] },
  });
  assert.equal(incomplete.body.nodeId, 'near');
});

test('viewer routing requires tenant admin credentials and stays private across config round-trips', async () => {
  assert.equal((await savePolicy({ policy: 'balanced', nodes })).status, 200);
  const transferTargets = [{ id: 'help-desk', number: '+12025550123' }];
  const saved = await server.api('PUT', '/v1/admin/scale', {
    headers,
    body: { scale: { sip: { transferTargets } } },
  });
  assert.equal(saved.status, 200);
  const body = { protocol: 'hls', samples };
  assert.equal((await server.api('POST', previewPath, { body })).status, 401);
  assert.equal((await server.api('POST', previewPath, { headers: { 'x-api-key': 'test-platform-key' }, body })).status, 403);
  const otherTenant = await server.api('POST', previewPath, { headers: { 'x-api-key': 'acme-key' }, body });
  assert.deepEqual(otherTenant.body, { status: 'not_configured', nodeId: null, policy: null });
  const foreignSample = await server.api('POST', previewPath, {
    headers,
    body: { protocol: 'hls', samples: [{ nodeId: 'outside-tenant-pool', latencyMs: 0, hlsViewers: 0 }] },
  });
  assert.deepEqual(foreignSample.body, { status: 'no_eligible_node', nodeId: null, policy: 'balanced' });

  const configPath = '/v1/tenants/demo/config';
  const published = await server.api('GET', configPath);
  assert.equal(published.body.config.scale.streaming.viewerRouting, undefined);
  assert.equal(published.body.config.scale.sip.transferTargets, undefined);
  const replacement = await server.api('PUT', configPath, { headers, body: published.body.config });
  assert.equal(replacement.status, 200);
  assert.deepEqual(replacement.body.config.scale.streaming.viewerRouting.nodes, nodes);

  const backup = await server.api('GET', `${configPath}/backup`, { headers });
  assert.deepEqual(backup.body.config.scale.streaming.viewerRouting.nodes, nodes);
  assert.deepEqual(backup.body.config.scale.sip.transferTargets, transferTargets);
  const disabled = await savePolicy({ nodes: [] });
  assert.equal(disabled.status, 200);
  const preview = await server.api('POST', previewPath, { headers, body });
  assert.equal(preview.body.status, 'not_configured');
});

test('viewer routing rejects duplicate IDs, invalid capacities and invalid measurement payloads', async () => {
  assert.equal((await savePolicy({ nodes: [nodes[0], nodes[0]] })).status, 400);
  assert.equal((await savePolicy({ nodes: [{ id: 'disabled', hlsCapacity: 0, whepCapacity: 0 }] })).status, 400);
  assert.equal((await server.api('POST', previewPath, {
    headers,
    body: { protocol: 'hls', samples: [samples[0], samples[0]] },
  })).status, 400);
  assert.equal((await server.api('POST', previewPath, {
    headers,
    body: { protocol: 'hls', samples: [{ nodeId: 'near', latencyMs: -1 }] },
  })).status, 400);
  assert.equal((await server.api('POST', previewPath, {
    headers,
    body: { protocol: 'hls', samples: [], tenantId: 'acme' },
  })).status, 400);
});
