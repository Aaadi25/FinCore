import client from 'prom-client';
import { registry } from '../../lib/metrics.js';

/** AI observability: no prompt or response content is ever put in metrics or logs. */
export const aiMetrics = {
  requests: new client.Counter({ name: 'fincore_ai_requests_total', help: 'AI requests by outcome', labelNames: ['outcome', 'model'], registers: [registry] }),
  latency: new client.Histogram({ name: 'fincore_ai_latency_seconds', help: 'LLM latency', labelNames: ['model'], buckets: [0.1, 0.5, 1, 2, 5, 10, 20], registers: [registry] }),
  tokens: new client.Counter({ name: 'fincore_ai_tokens_total', help: 'LLM tokens', labelNames: ['direction'], registers: [registry] }),
  cost: new client.Counter({ name: 'fincore_ai_cost_usd_total', help: 'Estimated LLM cost (USD)', registers: [registry] }),
  fallbacks: new client.Counter({ name: 'fincore_ai_fallback_total', help: 'Fallback / degraded responses', registers: [registry] }),
  toolCalls: new client.Counter({ name: 'fincore_ai_tool_calls_total', help: 'Agent tool calls', labelNames: ['tool', 'outcome'], registers: [registry] }),
};
