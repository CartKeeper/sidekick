// src/server/index.ts
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import { getDb } from '../core/db.js';
import { createVaultState, type VaultState } from './state.js';
import { authRoutes } from './routes/auth.js';
import { projectRoutes } from './routes/projects.js';
import { secretRoutes } from './routes/secrets.js';
import { exportRoutes } from './routes/export.js';
import { processRoutes } from './routes/process.js';
import { ProcessManager } from '../process/manager.js';
import { migrationRoutes } from '../migration/api.js';
import { supabaseRoutes } from './routes/supabase.js';
import { coolifyRoutes } from './routes/coolify.js';
import { portsRoutes } from './routes/ports.js';
import { importFilesRoutes } from './routes/import-files.js';
import type Database from 'better-sqlite3';

declare module 'fastify' {
  interface FastifyInstance {
    db: Database.Database;
    vault: VaultState;
    processManager: ProcessManager;
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface AppConfig {
  dbPath?: string;
  port?: number;
  logger?: boolean;
}

export async function buildApp(config: AppConfig = {}): Promise<FastifyInstance> {
  const db = getDb(config.dbPath);
  const vault = createVaultState();
  const processManager = new ProcessManager();

  const app = Fastify({
    logger: config.logger ?? false,
  });

  // Only Sidekick's own pages may use the API. Once the vault is unlocked it
  // answers any request, so a web page must not be able to reach it.
  // - Host must be a loopback name. This blocks DNS rebinding, where an
  //   attacker's domain resolves to 127.0.0.1 and becomes "same-origin".
  // - A browser-sent Origin must match Host. This blocks other sites, including
  //   form posts that a browser sends without a CORS preflight.
  // Non-browser clients (the MCP server, Electron's main process) send no Origin.
  // No CORS headers are sent, so browsers also refuse cross-origin reads.
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    if (!LOOPBACK_HOSTS.has(host.replace(/:\d+$/, ''))) {
      return reply.status(403).send({ error: 'Forbidden host' });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`) {
      return reply.status(403).send({ error: 'Forbidden origin' });
    }
  });

  await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024 } }); // 2MB max

  app.decorate('db', db);
  app.decorate('vault', vault);
  app.decorate('processManager', processManager);

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(projectRoutes, { prefix: '/api' });
  await app.register(secretRoutes, { prefix: '/api' });
  await app.register(exportRoutes, { prefix: '/api' });
  await app.register(processRoutes, { prefix: '/api' });
  await app.register(migrationRoutes, { prefix: '/api' });
  await app.register(supabaseRoutes, { prefix: '/api' });
  await app.register(coolifyRoutes, { prefix: '/api' });
  await app.register(portsRoutes, { prefix: '/api' });
  await app.register(importFilesRoutes, { prefix: '/api' });

  const projectRoot = resolve(import.meta.dirname ?? __dirname, '..', '..');

  // Serve built frontend in production
  const distPath = resolve(projectRoot, 'src', 'web', 'dist');
  if (existsSync(distPath)) {
    await app.register(fastifyStatic, {
      root: distPath,
      prefix: '/',
      wildcard: false,
    });
    // SPA fallback — serve index.html for non-API routes
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  // MCP config endpoint — returns the JSON config for Claude integration
  app.get('/api/mcp-config', async () => {
    return {
      mcpServers: {
        sidekick: {
          type: 'stdio',
          command: 'node',
          args: [join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(projectRoot, 'src', 'mcp', 'index.ts')],
          cwd: projectRoot,
          env: {},
        },
      },
    };
  });

  return app;
}

// Start server when run directly
const entry = process.argv[1] ?? '';
if (entry.includes('server/index')) {
  const port = parseInt(process.env.PORT ?? '9999', 10);
  const app = await buildApp({ logger: true });

  // Loopback only. The vault answers any request once unlocked, and some routes
  // (e.g. /process/output) rely on only this machine being able to reach them.
  // Fastify binds both 127.0.0.1 and ::1 for 'localhost'.
  app.listen({ port, host: 'localhost' }, async (err, address) => {
    if (err) {
      // If port is taken, check if an existing Sidekick server is already running
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        try {
          const res = await fetch(`http://localhost:${port}/api/auth/status`);
          if (res.ok) {
            console.log(`Sidekick API already running on port ${port} — skipping duplicate server`);
            return;
          }
        } catch { /* not a Sidekick server */ }
      }
      console.error(err);
      process.exit(1);
    }
    console.log(`Sidekick API running at ${address}`);
  });
}
