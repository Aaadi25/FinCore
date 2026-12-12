import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const httpDuration = new client.Histogram({
  name: 'fincore_http_request_duration_seconds',
  help: 'HTTP request latency',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [registry],
});

export const transfersTotal = new client.Counter({
  name: 'fincore_transfers_total',
  help: 'Transfers by final status',
  labelNames: ['status'],
  registers: [registry],
});

export const webhooksTotal = new client.Counter({
  name: 'fincore_webhooks_total',
  help: 'Inbound provider webhooks',
  labelNames: ['result'],
  registers: [registry],
});

export const queueDepthGauge = new client.Gauge({
  name: 'fincore_queue_depth',
  help: 'Background job queue depth',
  labelNames: ['state'],
  registers: [registry],
});
