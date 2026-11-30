// src/server/routes/import-files.ts
// Import .env files without creating a project first. Each file names (or is assigned)
// a project and an environment; missing projects and environments are created.
//
//   POST /import/preview  — parse files, suggest project/environment from file names
//   POST /import/files    — import them (one transaction: all files or none)
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { newId, getConfig, logAudit } from '../../core/db.js';
import { encrypt } from '../../core/crypto.js';
import { parseSecretsFile, suggestTarget, canonicalEnv, envSlug } from '../../core/dotenv.js';
import { detectSecretType } from '../../core/secret-type.js';
import { createProject } from './projects.js';

const MAX_FILES = 50;
const MAX_NAME = 100;
const BODY_LIMIT = 5 * 1024 * 1024;

interface FileIn {
  name: string;
  content: string;
}
interface ImportFileIn extends FileIn {
  project: string;
  environment: string;
}

type ProjectRow = { id: string; name: string; default_environment: string; archived: number };
type EnvRow = { id: string; name: string; slug: string };

class ImportError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function findProject(db: Database.Database, name: string): ProjectRow | undefined {
  return db
    .prepare('SELECT id, name, default_environment, archived FROM projects WHERE lower(name) = lower(?)')
    .get(name.trim()) as ProjectRow | undefined;
}

function projectEnvs(db: Database.Database, projectId: string): EnvRow[] {
  return db
    .prepare('SELECT id, name, slug FROM environments WHERE project_id = ? ORDER BY sort_order')
    .all(projectId) as EnvRow[];
}

function defaultEnvNames(db: Database.Database): string[] {
  return JSON.parse(getConfig(db, 'default_environments') ?? '["Dev","Staging","Prod"]');
}

const capitalize = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** Environment of `envs` that `wanted` refers to, allowing aliases (dev ↔ development, prod ↔ production). */
function matchEnvAlias<T extends { name: string; slug?: string }>(envs: T[], wanted: string): T | undefined {
  const c = canonicalEnv(wanted);
  return envs.find((e) => canonicalEnv(e.name) === c || (e.slug !== undefined && canonicalEnv(e.slug) === c));
}

function validName(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ImportError(400, `${what} is required`);
  const v = value.trim();
  if (v.length > MAX_NAME) throw new ImportError(400, `${what} is too long`);
  return v;
}

function validFiles<T>(files: unknown): T[] {
  if (!Array.isArray(files) || files.length === 0) throw new ImportError(400, 'No files to import');
  if (files.length > MAX_FILES) throw new ImportError(400, `At most ${MAX_FILES} files at a time`);
  for (const f of files) {
    if (!f || typeof f.name !== 'string' || typeof f.content !== 'string') {
      throw new ImportError(400, 'Each file needs a name and content');
    }
  }
  return files as T[];
}

export async function importFilesRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (_req, reply) => {
    try {
      app.vault.requireKey();
    } catch {
      return reply.status(403).send({ error: 'Vault is locked' });
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ImportError) return reply.status(err.status).send({ error: err.message });
    reply.send(err);
  });

  // POST /import/preview — key names only; values never leave the server here.
  app.post<{ Body: { files: FileIn[] } }>('/import/preview', { bodyLimit: BODY_LIMIT }, async (req) => {
    const files = validFiles<FileIn>(req.body?.files);
    const db = app.db;
    const defaults = defaultEnvNames(db);

    const live = db
      .prepare('SELECT id, name FROM projects WHERE archived = 0 ORDER BY sort_order, name')
      .all() as { id: string; name: string }[];
    const archivedNames = (db.prepare('SELECT name FROM projects WHERE archived = 1').all() as { name: string }[]).map(
      (r) => r.name,
    );

    return {
      defaultEnvironments: defaults,
      projects: live.map((p) => ({
        id: p.id,
        name: p.name,
        environments: projectEnvs(db, p.id).map(({ name, slug }) => ({ name, slug })),
      })),
      archivedNames,
      files: files.map((f) => {
        const parsed = parseSecretsFile(f.content);
        const guess = suggestTarget(f.name);
        const existing = guess.project ? findProject(db, guess.project) : undefined;
        const project = existing && !existing.archived ? existing.name : guess.project;

        // Resolve the environment against the target's environments so "dev" lands in "Dev".
        const envs: { name: string; slug?: string }[] =
          existing && !existing.archived ? projectEnvs(db, existing.id) : defaults.map((name) => ({ name }));
        const wanted = guess.environment || existing?.default_environment || 'dev';
        const environment = matchEnvAlias(envs, wanted)?.name ?? capitalize(wanted);

        return {
          name: f.name,
          format: parsed.format,
          keys: parsed.entries.map((e) => e.key),
          skippedLines: parsed.skippedLines,
          duplicateKeys: parsed.duplicateKeys,
          project,
          environment,
        };
      }),
    };
  });

  // POST /import/files
  app.post<{ Body: { files: ImportFileIn[]; overwrite?: boolean } }>(
    '/import/files',
    { bodyLimit: BODY_LIMIT },
    async (req) => {
      const files = validFiles<ImportFileIn>(req.body?.files);
      const overwrite = req.body?.overwrite === true;
      const db = app.db;
      const vaultKey = app.vault.requireKey();

      const findSecret = db.prepare('SELECT id FROM secrets WHERE environment_id = ? AND key = ?');
      const insertSecret = db.prepare(
        `INSERT INTO secrets (id, environment_id, key, value_encrypted, iv, auth_tag, type)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateSecret = db.prepare(
        `UPDATE secrets SET value_encrypted = ?, iv = ?, auth_tag = ?, updated_at = datetime('now') WHERE id = ?`,
      );
      const insertEnv = db.prepare(
        'INSERT INTO environments (id, project_id, name, slug, sort_order) VALUES (?, ?, ?, ?, ?)',
      );

      const run = db.transaction(() => {
        const createdProjects = new Set<string>();
        return files.map((f) => {
          const projectName = validName(f.project, `Project name for ${f.name}`);
          const envName = validName(f.environment, `Environment for ${f.name}`);

          // Project: an existing one with this name (any case), otherwise a new one.
          let project = findProject(db, projectName);
          if (project?.archived) {
            throw new ImportError(
              409,
              `A deleted project named "${project.name}" still holds that name. Choose a different project name for ${f.name}.`,
            );
          }
          let projectCreated = false;
          if (!project) {
            const id = createProject(db, { name: projectName });
            createdProjects.add(id);
            project = { id, name: projectName, default_environment: 'dev', archived: 0 };
          }
          if (createdProjects.has(project.id)) projectCreated = true;

          // Environment: match by name or slug (any case), otherwise create it.
          const envs = projectEnvs(db, project.id);
          const slug = envSlug(envName);
          let env = envs.find((e) => e.name.toLowerCase() === envName.toLowerCase() || e.slug === slug);
          let environmentCreated = false;
          if (!env) {
            env = { id: newId(), name: envName, slug };
            insertEnv.run(env.id, project.id, env.name, env.slug, envs.length);
            environmentCreated = true;
          }

          const parsed = parseSecretsFile(f.content);
          let imported = 0;
          let updated = 0;
          let unchanged = 0;
          for (const { key, value } of parsed.entries) {
            const enc = encrypt(value, vaultKey);
            const existing = findSecret.get(env.id, key) as { id: string } | undefined;
            if (!existing) {
              insertSecret.run(newId(), env.id, key, enc.ciphertext, enc.iv, enc.authTag, detectSecretType(key));
              imported++;
            } else if (overwrite) {
              updateSecret.run(enc.ciphertext, enc.iv, enc.authTag, existing.id);
              updated++;
            } else {
              unchanged++;
            }
          }

          logAudit(db, 'imported', 'project', project.id, project.name, {
            environment: env.slug,
            file: f.name,
            imported,
            updated,
            unchanged,
          });

          return {
            file: f.name,
            projectId: project.id,
            projectName: project.name,
            projectCreated,
            environmentId: env.id,
            environment: env.name,
            environmentCreated,
            imported,
            updated,
            unchanged,
            skippedLines: parsed.skippedLines,
          };
        });
      });

      return { results: run() };
    },
  );
}
