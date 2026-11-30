import type { ViewerRoutingConfig, ViewerRoutingPreview } from '@agil/protocol';

interface ViewerCandidate {
  id: string;
  latencyMs: number;
  load: number | undefined;
}

type ViewerRoutingDecision = {
  policy: ViewerRoutingConfig['policy'] | null;
} & (
  | { status: 'selected'; nodeId: string }
  | { status: 'not_configured' | 'no_eligible_node'; nodeId: null }
);

function viewerLoad(
  node: ViewerRoutingConfig['nodes'][number],
  sample: ViewerRoutingPreview['samples'][number],
): number | undefined {
  if ((node.hlsCapacity > 0 && sample.hlsViewers === undefined)
      || (node.whepCapacity > 0 && sample.whepViewers === undefined)) return undefined;
  const hlsLoad = node.hlsCapacity > 0 ? (sample.hlsViewers ?? 0) / node.hlsCapacity : 0;
  const whepLoad = node.whepCapacity > 0 ? (sample.whepViewers ?? 0) / node.whepCapacity : 0;
  return hlsLoad + whepLoad;
}

export function previewViewerRouting(
  config: ViewerRoutingConfig | undefined,
  request: ViewerRoutingPreview,
): ViewerRoutingDecision {
  if (!config?.nodes.length) return { status: 'not_configured', nodeId: null, policy: config?.policy ?? null };

  const { policy } = config;
  const samples = new Map(request.samples.map((sample) => [sample.nodeId, sample]));
  const candidates: ViewerCandidate[] = [];
  for (const node of config.nodes) {
    const capacity = request.protocol === 'hls' ? node.hlsCapacity : node.whepCapacity;
    const sample = samples.get(node.id);
    if (capacity === 0 || !sample || sample.latencyMs === null) continue;
    const load = viewerLoad(node, sample);
    if (load !== undefined && load >= 1) continue;
    candidates.push({ id: node.id, latencyMs: sample.latencyMs, load });
  }

  if (candidates.length === 0) return { status: 'no_eligible_node', nodeId: null, policy };

  const fastest = Math.min(...candidates.map((candidate) => candidate.latencyMs));
  const latencyMargin = policy === 'latency' ? 15 : 60;
  const nearby = candidates.filter((candidate) => candidate.latencyMs <= fastest + latencyMargin);
  const eligible = policy === 'load' ? candidates : nearby;

  let selected = nearby[0]!;
  if (policy !== 'latency' && eligible.every((candidate) => candidate.load !== undefined)) {
    const lightest = Math.min(...eligible.map((candidate) => candidate.load!));
    selected = eligible.find((candidate) => candidate.load! <= lightest + 0.05)!;
  }
  return { status: 'selected', nodeId: selected.id, policy };
}
