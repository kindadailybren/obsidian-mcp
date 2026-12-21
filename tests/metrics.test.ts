import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import express from 'express';
import {
  createMetricsApp,
  metricsRegistry,
  normalizeRoute,
  observeMcpTool,
  httpMetricsMiddleware,
  vaultNotesIndexedGauge,
  activeSessionsGauge,
  authFailuresTotal,
} from '../src/metrics.js';

describe('Prometheus Metrics Instrumentation', () => {
  let metricsServer: Server;
  let metricsBaseUrl: string;

  beforeEach(async () => {
    const app = createMetricsApp();
    await new Promise<void>((resolve) => {
      metricsServer = app.listen(0, '127.0.0.1', () => {
        const addr = metricsServer.address() as any;
        metricsBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
  });

  it('normalizes known and unknown routes to keep label cardinality bounded', () => {
    expect(normalizeRoute({ path: '/health', route: undefined })).toBe('/health');
    expect(normalizeRoute({ path: '/api/search', route: undefined })).toBe('/api/search');
    expect(normalizeRoute({ path: '/.well-known/oauth-authorization-server', route: undefined })).toBe('/.well-known/*');
    expect(normalizeRoute({ path: '/oauth/authorize', route: undefined })).toBe('/oauth/*');
    expect(normalizeRoute({ path: '/wp-admin/random-scanner-12345', route: undefined })).toBe('/unmatched');
    expect(normalizeRoute({ path: '/api/note', route: { path: '/api/note' } })).toBe('/api/note');
  });

  it('records MCP tool calls for ok, isError, and thrown exceptions', async () => {
    const okResult = await observeMcpTool('search_notes', 'readonly', async () => ({
      content: [{ type: 'text', text: 'ok' }],
    }));
    expect(okResult.content[0].text).toBe('ok');

    const errResult = await observeMcpTool('read_note', 'admin', async () => ({
      content: [{ type: 'text', text: 'not found' }],
      isError: true,
    }));
    expect(errResult.isError).toBe(true);

    await expect(
      observeMcpTool('patch_note', 'admin', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    const metricsJson = await metricsRegistry.getMetricsAsJSON();
    const toolCalls = metricsJson.find((m) => m.name === 'obsidian_mcp_tool_calls_total');
    expect(toolCalls).toBeDefined();

    const values = (toolCalls as any).values as Array<{ labels: Record<string, string>; value: number }>;
    expect(
      values.some(
        (v) =>
          v.labels.tool === 'search_notes' &&
          v.labels.role === 'readonly' &&
          v.labels.status === 'ok' &&
          v.value >= 1
      )
    ).toBe(true);
    expect(
      values.some(
        (v) =>
          v.labels.tool === 'read_note' &&
          v.labels.role === 'admin' &&
          v.labels.status === 'error' &&
          v.value >= 1
      )
    ).toBe(true);
    expect(
      values.some(
        (v) =>
          v.labels.tool === 'patch_note' &&
          v.labels.role === 'admin' &&
          v.labels.status === 'error' &&
          v.value >= 1
      )
    ).toBe(true);

    const output = await metricsRegistry.metrics();
    expect(output).toContain('obsidian_mcp_tool_duration_seconds_bucket{');
  });

  it('records HTTP requests via middleware and exposes Prometheus text format on /metrics', async () => {
    const testApp = express();
    testApp.use(httpMetricsMiddleware);
    testApp.get('/health', (_req, res) => res.status(200).json({ ok: true }));

    let appServer!: Server;
    let appUrl!: string;
    await new Promise<void>((resolve) => {
      appServer = testApp.listen(0, '127.0.0.1', () => {
        const addr = appServer.address() as any;
        appUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    try {
      const r1 = await fetch(`${appUrl}/health`);
      expect(r1.status).toBe(200);
      const r2 = await fetch(`${appUrl}/nonexistent-12345`);
      expect(r2.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
    }

    vaultNotesIndexedGauge.set(42);
    activeSessionsGauge.set({ transport: 'sse' }, 2);
    authFailuresTotal.inc({ reason: 'invalid_token' });

    const res = await fetch(`${metricsBaseUrl}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');

    const body = await res.text();
    expect(body).toContain('obsidian_mcp_http_requests_total{');
    expect(body).toContain('route="/health"');
    expect(body).toContain('route="/unmatched"');
    expect(body).toContain('obsidian_mcp_http_request_duration_seconds_bucket{');
    expect(body).toContain('obsidian_mcp_vault_notes_indexed');
    expect(body).toContain('obsidian_mcp_active_sessions');
    expect(body).toContain('obsidian_mcp_auth_failures_total');
    expect(body).toContain('nodejs_heap_size_used_bytes');
  });

  it('serves /healthz on the metrics server', async () => {
    const res = await fetch(`${metricsBaseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});
