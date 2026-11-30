// src/__tests__/server/origin.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestApp, setupAndUnlock, type TestContext } from '../helpers/server.js';

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestApp();
  await setupAndUnlock(ctx.app);
});

afterEach(() => {
  ctx.cleanup();
});

const get = (headers: Record<string, string>) =>
  ctx.app.inject({ method: 'GET', url: '/api/projects', headers });

describe('loopback Host/Origin guard', () => {
  it('allows requests with no Origin (MCP server, Electron main process)', async () => {
    const res = await get({ host: 'localhost:9999' });
    expect(res.statusCode).toBe(200);
  });

  it.each(['localhost:9999', '127.0.0.1:9999', '[::1]:9999', 'localhost:5199'])(
    'allows a same-origin browser request on %s',
    async (host) => {
      const res = await get({ host, origin: `http://${host}` });
      expect(res.statusCode).toBe(200);
    },
  );

  it('rejects a request from another site while the vault is unlocked', async () => {
    const res = await get({ host: 'localhost:9999', origin: 'https://evil.example' });
    expect(res.statusCode).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects another local origin, such as a dev server on a different port', async () => {
    const res = await get({ host: 'localhost:9999', origin: 'http://localhost:3000' });
    expect(res.statusCode).toBe(403);
  });

  it('rejects Origin: null (sandboxed iframes, file:// pages)', async () => {
    const res = await get({ host: 'localhost:9999', origin: 'null' });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a non-loopback Host (DNS rebinding)', async () => {
    const res = await get({ host: 'evil.example:9999', origin: 'http://evil.example:9999' });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a cross-site form post before it reaches the route', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: {
        host: 'localhost:9999',
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: 'name=pwned',
    });
    expect(res.statusCode).toBe(403);
    const list = await get({ host: 'localhost:9999' });
    expect(list.json()).toEqual([]);
  });

  it('answers CORS preflights without granting access', async () => {
    const res = await ctx.app.inject({
      method: 'OPTIONS',
      url: '/api/projects',
      headers: {
        host: 'localhost:9999',
        origin: 'https://evil.example',
        'access-control-request-method': 'POST',
      },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
