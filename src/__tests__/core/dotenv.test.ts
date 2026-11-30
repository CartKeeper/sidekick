// src/__tests__/core/dotenv.test.ts
import { describe, it, expect } from 'vitest';
import { parseEnvFile, parseSecretsFile, suggestTarget, canonicalEnv, envSlug } from '../../core/dotenv.js';

const values = (content: string) =>
  Object.fromEntries(parseEnvFile(content).entries.map((e) => [e.key, e.value]));

// Same shape as a file written by Sidekick's own export (KEY="value", raw inner quotes and
// newlines, literal \n inside JSON strings). All values are fake.
const SIDEKICK_EXPORT = String.raw`ANTHROPIC_API_KEY="sk-ant-api03-FAKE-FAKE-FAKE"
ARCHIVED_VARS="{"_note":"Removed after a scan. Kept only so the deletion is reversible.","SUPABASE_DATABASE_URL":"https://example.supabase.co","APPLE_TEAM_ID":"TEAM123"}"
GOOGLE_OAUTH_CLIENT_ID="1234-abc.apps.googleusercontent.com"
GOOGLE_SERVICE_ACCOUNT="{
  "type": "service_account",
  "project_id": "demo-123",
  "private_key": "-----BEGIN PRIVATE KEY-----\nMIIEvFAKEFAKEFAKE==\n-----END PRIVATE KEY-----\n",
  "client_email": "svc@demo-123.iam.gserviceaccount.com",
  "universe_domain": "googleapis.com"
}"
LEAD_INTAKE_API_KEY="8c99fakefakefake"
SUPABASE_DIRECT_CONNECTION_STRING="postgresql://postgres:[YOUR-PASSWORD]@db.example.supabase.co:5432/postgres"
SUPABASE_JWT_SECRET="abc+def/ghi=="
`;

describe('parseEnvFile — Sidekick export format', () => {
  const parsed = parseEnvFile(SIDEKICK_EXPORT);
  const v = Object.fromEntries(parsed.entries.map((e) => [e.key, e.value]));

  it('reads every key, in order, with nothing skipped', () => {
    expect(parsed.entries.map((e) => e.key)).toEqual([
      'ANTHROPIC_API_KEY',
      'ARCHIVED_VARS',
      'GOOGLE_OAUTH_CLIENT_ID',
      'GOOGLE_SERVICE_ACCOUNT',
      'LEAD_INTAKE_API_KEY',
      'SUPABASE_DIRECT_CONNECTION_STRING',
      'SUPABASE_JWT_SECRET',
    ]);
    expect(parsed.skippedLines).toEqual([]);
    expect(parsed.duplicateKeys).toEqual([]);
  });

  it('keeps a multi-line JSON value whole and valid, with its literal \\n escapes', () => {
    const account = JSON.parse(v.GOOGLE_SERVICE_ACCOUNT);
    expect(account.type).toBe('service_account');
    expect(account.universe_domain).toBe('googleapis.com');
    // JSON decoding turns the literal \n escapes into real newlines — so they survived parsing.
    expect(account.private_key).toBe('-----BEGIN PRIVATE KEY-----\nMIIEvFAKEFAKEFAKE==\n-----END PRIVATE KEY-----\n');
  });

  it('keeps a single-line JSON value with unescaped inner quotes', () => {
    expect(JSON.parse(v.ARCHIVED_VARS).APPLE_TEAM_ID).toBe('TEAM123');
  });

  it('keeps = and other punctuation inside values', () => {
    expect(v.SUPABASE_JWT_SECRET).toBe('abc+def/ghi==');
    expect(v.SUPABASE_DIRECT_CONNECTION_STRING).toContain('[YOUR-PASSWORD]@db.example');
  });

  it('round-trips through the export format (KEY="value")', () => {
    const exported = parsed.entries.map((e) => `${e.key}="${e.value}"`).join('\n') + '\n';
    expect(parseEnvFile(exported).entries).toEqual(parsed.entries);
  });

  it('records the line each entry starts on', () => {
    const line = (k: string) => parsed.entries.find((e) => e.key === k)!.line;
    expect(line('GOOGLE_SERVICE_ACCOUNT')).toBe(4);
    expect(line('LEAD_INTAKE_API_KEY')).toBe(11);
  });
});

describe('parseEnvFile — common .env syntax', () => {
  it('handles export prefixes, spacing, and single quotes', () => {
    expect(values("export A=1\nB = two\nC='it's quoted'\n")).toEqual({ A: '1', B: 'two', C: "it's quoted" });
  });

  it('strips comments and blank lines, and inline comments on unquoted values', () => {
    expect(values('# header\n\nA=1 # one\nURL=https://x.dev/#anchor\nB="kept # inside"  # gone\n')).toEqual({
      A: '1',
      URL: 'https://x.dev/#anchor',
      B: 'kept # inside',
    });
  });

  it('accepts CRLF line endings and empty values', () => {
    expect(values('A=1\r\nEMPTY=\r\nQ=""\r\n')).toEqual({ A: '1', EMPTY: '', Q: '' });
  });

  it('keeps values verbatim (no escape processing)', () => {
    expect(values(String.raw`PEM="line1\nline2"`).PEM).toBe(String.raw`line1\nline2`);
  });

  it('reports duplicate keys and keeps the last value', () => {
    const parsed = parseEnvFile('A=1\nB=2\nA=3\n');
    expect(parsed.entries).toEqual([
      { key: 'A', value: '3', line: 3 },
      { key: 'B', value: '2', line: 2 },
    ]);
    expect(parsed.duplicateKeys).toEqual(['A']);
  });

  it('reports lines that are not KEY=value instead of inventing keys from them', () => {
    const parsed = parseEnvFile('A=1\nnot an entry\n"quoted": "json-ish = value"\nB=2\n');
    expect(parsed.entries.map((e) => e.key)).toEqual(['A', 'B']);
    expect(parsed.skippedLines).toEqual([2, 3]);
  });

  it('does not let an unterminated quote swallow the next entry', () => {
    expect(values('A="oops\nB=2\n')).toEqual({ A: '"oops', B: '2' });
  });

  it('closes a quoted value even when junk follows on a later line', () => {
    expect(values('A="x"\nnot an entry\n')).toEqual({ A: 'x' });
  });
});

describe('parseSecretsFile', () => {
  it('reads a JSON object and stringifies non-string values', () => {
    const parsed = parseSecretsFile('{ "A": "1", "PORT": 3000, "FLAGS": {"x": true} }');
    expect(parsed.format).toBe('json');
    expect(Object.fromEntries(parsed.entries.map((e) => [e.key, e.value]))).toEqual({
      A: '1',
      PORT: '3000',
      FLAGS: '{"x":true}',
    });
  });

  it('falls back to .env parsing', () => {
    expect(parseSecretsFile('A=1').format).toBe('dotenv');
  });
});

describe('suggestTarget', () => {
  it.each([
    ['TheOddStack-dev.env', 'TheOddStack', 'dev'],
    ['my-cool-app-production.env', 'my-cool-app', 'production'],
    ['shop.staging.env', 'shop', 'staging'],
    ['api_prod.json', 'api', 'prod'],
    ['my-cool-app.env', 'my-cool-app', ''],
    ['.env', '', ''],
    ['.env.production', '', 'production'],
    ['.env.development.local', '', 'development'],
    ['/Users/me/code/site/.env.local', '', 'local'],
  ])('%s → project "%s", environment "%s"', (file, project, environment) => {
    expect(suggestTarget(file)).toEqual({ project, environment });
  });
});

describe('environment names', () => {
  it('treats common aliases as the same environment', () => {
    expect(canonicalEnv('Development')).toBe('dev');
    expect(canonicalEnv('PRODUCTION')).toBe('prod');
    expect(canonicalEnv('stg')).toBe('staging');
    expect(canonicalEnv('Local')).toBe('local');
  });

  it('makes slugs like the defaults', () => {
    expect(envSlug('Dev')).toBe('dev');
    expect(envSlug('QA Server 2')).toBe('qa-server-2');
    expect(envSlug('!!!')).toBe('env');
  });
});
