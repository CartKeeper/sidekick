// src/__tests__/server/import-files.test.ts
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

// Fake values, same shape as a Sidekick export (multi-line JSON, raw inner quotes).
const DEV_FILE = [
  'API_KEY="sk-fake-dev"',
  'SERVICE_ACCOUNT="{',
  '  "type": "service_account",',
  String.raw`  "private_key": "-----BEGIN KEY-----\nFAKE==\n-----END KEY-----\n"`,
  '}"',
  'PORT=3000',
  '',
].join('\n');

const post = (url: string, payload: unknown) => ctx.app.inject({ method: 'POST', url, payload });

async function projects() {
  return (await ctx.app.inject({ method: 'GET', url: '/api/projects' })).json() as { id: string; name: string }[];
}

async function secretsOf(projectName: string, envName: string) {
  const p = (await projects()).find((x) => x.name === projectName)!;
  const detail = (await ctx.app.inject({ method: 'GET', url: `/api/projects/${p.id}` })).json();
  const env = detail.environments.find((e: { name: string }) => e.name === envName);
  if (!env) return null;
  const res = await ctx.app.inject({ method: 'GET', url: `/api/environments/${env.id}/secrets?reveal=true` });
  return Object.fromEntries(res.json().map((s: { key: string; value: string }) => [s.key, s.value]));
}

describe('POST /api/import/preview', () => {
  it('suggests project and environment from the file name and lists keys, never values', async () => {
    const res = await post('/api/import/preview', { files: [{ name: 'TheOddStack-dev.env', content: DEV_FILE }] });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.files[0]).toMatchObject({
      name: 'TheOddStack-dev.env',
      project: 'TheOddStack',
      environment: 'Dev',
      keys: ['API_KEY', 'SERVICE_ACCOUNT', 'PORT'],
      skippedLines: [],
    });
    expect(body.defaultEnvironments).toEqual(['Dev', 'Staging', 'Prod']);
    expect(res.body).not.toContain('sk-fake-dev');
  });

  it('matches an existing project (any case) and maps environment aliases onto its environments', async () => {
    await post('/api/projects', { name: 'Shop' });
    const res = await post('/api/import/preview', { files: [{ name: 'shop.production.env', content: 'A=1' }] });
    expect(res.json().files[0]).toMatchObject({ project: 'Shop', environment: 'Prod' });
  });

  it('defaults to Dev and leaves the project blank for a bare .env', async () => {
    const res = await post('/api/import/preview', { files: [{ name: '.env', content: 'A=1' }] });
    expect(res.json().files[0]).toMatchObject({ project: '', environment: 'Dev' });
  });

  it('reports archived project names', async () => {
    const p = (await post('/api/projects', { name: 'Old' })).json();
    await ctx.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}` });
    const res = await post('/api/import/preview', { files: [{ name: 'x.env', content: 'A=1' }] });
    expect(res.json().archivedNames).toEqual(['Old']);
  });
});

describe('POST /api/import/files', () => {
  it('creates the project with default environments and imports the values intact', async () => {
    const res = await post('/api/import/files', {
      files: [{ name: 'TheOddStack-dev.env', content: DEV_FILE, project: 'TheOddStack', environment: 'Dev' }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0]).toMatchObject({
      projectName: 'TheOddStack',
      projectCreated: true,
      environment: 'Dev',
      environmentCreated: false,
      imported: 3,
      updated: 0,
      unchanged: 0,
    });

    const dev = await secretsOf('TheOddStack', 'Dev');
    expect(dev!.API_KEY).toBe('sk-fake-dev');
    expect(dev!.PORT).toBe('3000');
    expect(JSON.parse(dev!.SERVICE_ACCOUNT).private_key).toBe('-----BEGIN KEY-----\nFAKE==\n-----END KEY-----\n');
    expect(await secretsOf('TheOddStack', 'Prod')).toEqual({});
  });

  it('creates one project for several files that target it', async () => {
    const res = await post('/api/import/files', {
      files: [
        { name: 'app-dev.env', content: 'A=dev', project: 'App', environment: 'Dev' },
        { name: 'app-prod.env', content: 'A=prod', project: 'App', environment: 'Prod' },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect((await projects()).filter((p) => p.name === 'App')).toHaveLength(1);
    expect(await secretsOf('App', 'Dev')).toEqual({ A: 'dev' });
    expect(await secretsOf('App', 'Prod')).toEqual({ A: 'prod' });
  });

  it('imports into an existing project whose name differs only in case', async () => {
    await post('/api/projects', { name: 'Shop' });
    const res = await post('/api/import/files', {
      files: [{ name: 'shop.env', content: 'A=1', project: 'shop', environment: 'dev' }],
    });
    expect(res.json().results[0]).toMatchObject({ projectName: 'Shop', projectCreated: false, environment: 'Dev' });
    expect((await projects()).map((p) => p.name)).toEqual(['Shop']);
  });

  it('creates a missing environment', async () => {
    const res = await post('/api/import/files', {
      files: [{ name: '.env.local', content: 'A=1', project: 'Site', environment: 'Local' }],
    });
    expect(res.json().results[0]).toMatchObject({ environment: 'Local', environmentCreated: true });
    expect(await secretsOf('Site', 'Local')).toEqual({ A: '1' });
  });

  it('keeps existing values unless overwrite is set', async () => {
    const file = (content: string) => ({ name: 'a.env', content, project: 'A', environment: 'Dev' });
    await post('/api/import/files', { files: [file('K=old\nX=1')] });

    const kept = await post('/api/import/files', { files: [file('K=new\nY=2')] });
    expect(kept.json().results[0]).toMatchObject({ imported: 1, updated: 0, unchanged: 1 });
    expect(await secretsOf('A', 'Dev')).toEqual({ K: 'old', X: '1', Y: '2' });

    const over = await post('/api/import/files', { files: [file('K=new')], overwrite: true });
    expect(over.json().results[0]).toMatchObject({ imported: 0, updated: 1, unchanged: 0 });
    expect((await secretsOf('A', 'Dev'))!.K).toBe('new');
  });

  it('refuses the name of a deleted (archived) project and writes nothing', async () => {
    const p = (await post('/api/projects', { name: 'Old' })).json();
    await ctx.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}` });

    const res = await post('/api/import/files', {
      files: [
        { name: 'new.env', content: 'A=1', project: 'Fresh', environment: 'Dev' },
        { name: 'old.env', content: 'A=1', project: 'old', environment: 'Dev' },
      ],
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('deleted project named "Old"');
    expect((await projects()).map((p) => p.name)).not.toContain('Fresh');
  });

  it('rejects a missing project name without importing any file', async () => {
    const res = await post('/api/import/files', {
      files: [
        { name: 'ok.env', content: 'A=1', project: 'Ok', environment: 'Dev' },
        { name: '.env', content: 'A=1', project: '  ', environment: 'Dev' },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Project name for .env is required');
    expect(await projects()).toEqual([]);
  });

  it('rejects an empty request', async () => {
    expect((await post('/api/import/files', { files: [] })).statusCode).toBe(400);
    expect((await post('/api/import/preview', {})).statusCode).toBe(400);
  });

  it('is guarded by the vault lock', async () => {
    await ctx.app.inject({ method: 'POST', url: '/api/auth/lock' });
    const res = await post('/api/import/files', {
      files: [{ name: 'a.env', content: 'A=1', project: 'A', environment: 'Dev' }],
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /api/projects/:id/import (existing in-project import)', () => {
  it('now keeps multi-line values instead of splitting them into junk keys', async () => {
    const p = (await post('/api/projects', { name: 'P' })).json();
    const res = await post(`/api/projects/${p.id}/import`, { env: 'dev', format: 'dotenv', content: DEV_FILE });
    expect(res.json().imported).toBe(3);
    const dev = await secretsOf('P', 'Dev');
    expect(Object.keys(dev!).sort()).toEqual(['API_KEY', 'PORT', 'SERVICE_ACCOUNT']);
    expect(JSON.parse(dev!.SERVICE_ACCOUNT).type).toBe('service_account');
  });
});
