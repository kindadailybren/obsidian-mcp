import express, { Express, Request, Response, NextFunction } from 'express';
import {
  Registry,
  Counter,
  Histogram,
  Gauge,
  collectDefaultMetrics,
} from 'prom-client';

export const metricsRegistry = new Registry();

metricsRegistry.setDefaultLabels({
  app: 'obsidian-mcp',
});

collectDefaultMetrics({
  register: metricsRegistry,
});

// =============================================================================
// HTTP RED Metrics (Rate, Errors, Duration)
// =============================================================================
export const httpRequestsTotal = new Counter({
  name: 'obsidian_mcp_http_requests_total',
  help: 'Total number of HTTP requests handled by obsidian-mcp',
  labelNames: ['method', 'route', 'status_code'] as const,
  registers: [metricsRegistry],
});

export const httpRequestDurationSeconds = new Histogram({
  name: 'obsidian_mcp_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

// =============================================================================
// MCP Tool Metrics (Application / Business Logic)
// =============================================================================
export const mcpToolCallsTotal = new Counter({
  name: 'obsidian_mcp_tool_calls_total',
  help: 'Total number of MCP tool invocations',
  labelNames: ['tool', 'role', 'status'] as const,
  registers: [metricsRegistry],
});

export const mcpToolDurationSeconds = new Histogram({
  name: 'obsidian_mcp_tool_duration_seconds',
  help: 'Duration of MCP tool executions in seconds',
  labelNames: ['tool'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [metricsRegistry],
});

// =============================================================================
// Security & Auth Metrics
// =============================================================================
export const authFailuresTotal = new Counter({
  name: 'obsidian_mcp_auth_failures_total',
  help: 'Total authentication or session authorization failures',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

// =============================================================================
// State Gauges
// =============================================================================
export const activeSessionsGauge = new Gauge({
  name: 'obsidian_mcp_active_sessions',
  help: 'Current number of active stateful MCP sessions',
  labelNames: ['transport'] as const,
  registers: [metricsRegistry],
});

export const vaultNotesIndexedGauge = new Gauge({
  name: 'obsidian_mcp_vault_notes_indexed',
  help: 'Number of markdown notes currently indexed in the Obsidian vault',
  registers: [metricsRegistry],
});

// Initialize known gauge label pairs to 0 so dashboards don't show "No data"
activeSessionsGauge.set({ transport: 'streamable_http' }, 0);
activeSessionsGauge.set({ transport: 'sse' }, 0);

const KNOWN_ROUTES = new Set([
  '/',
  '/view',
  '/health',
  '/favicon.ico',
  '/api/auth/me',
  '/api/search',
  '/api/notes',
  '/api/note',
  '/mcp',
  '/sse',
  '/messages',
]);

/**
 * Normalizes request paths to bounded route labels to prevent Prometheus
 * high-cardinality explosions from arbitrary or scanner URLs.
 */
export function normalizeRoute(req: Pick<Request, 'path' | 'route'>): string {
  const matchedRoute = req.route?.path;
  if (typeof matchedRoute === 'string') {
    return matchedRoute;
  }
  if (Array.isArray(matchedRoute) && matchedRoute.length > 0) {
    return String(matchedRoute[0]);
  }
  const reqPath = req.path || '/';
  if (KNOWN_ROUTES.has(reqPath)) {
    return reqPath;
  }
  if (reqPath.startsWith('/.well-known/')) {
    return '/.well-known/*';
  }
  if (reqPath.startsWith('/oauth/')) {
    return '/oauth/*';
  }
  return '/unmatched';
}

/**
 * Express middleware that records HTTP request counts and latencies.
 */
export function httpMetricsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const startNs = process.hrtime.bigint();

  res.on('finish', () => {
    const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
    const labels = {
      method: req.method,
      route: normalizeRoute(req),
      status_code: String(res.statusCode),
    };
    httpRequestsTotal.inc(labels);
    httpRequestDurationSeconds.observe(labels, durationSeconds);
  });

  next();
}

/**
 * Wraps an MCP tool execution to record duration and success/error count.
 */
export async function observeMcpTool<T>(
  tool: string,
  role: 'admin' | 'readonly',
  fn: () => Promise<T>
): Promise<T> {
  const endTimer = mcpToolDurationSeconds.startTimer({ tool });
  let status: 'ok' | 'error' = 'ok';
  try {
    const result = await fn();
    if (
      result &&
      typeof result === 'object' &&
      'isError' in result &&
      (result as { isError?: boolean }).isError === true
    ) {
      status = 'error';
    }
    return result;
  } catch (err) {
    status = 'error';
    throw err;
  } finally {
    endTimer();
    mcpToolCallsTotal.inc({ tool, role, status });
  }
}

/**
 * Creates a dedicated internal-only Express app for Prometheus scraping.
 * Kept separate from the main public Express server so /metrics is never
 * exposed via public reverse proxies or Cloudflare tunnels.
 */
export function createMetricsApp(): Express {
  const app = express();

  app.get('/metrics', async (_req: Request, res: Response) => {
    try {
      res.set('Content-Type', metricsRegistry.contentType);
      res.end(await metricsRegistry.metrics());
    } catch (err: any) {
      res.status(500).end(err?.message || 'Failed to collect metrics');
    }
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  return app;
}
