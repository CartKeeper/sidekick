// src/core/dotenv.ts
// .env parsing shared by the HTTP import routes and the MCP server.
//
// Values are kept exactly as written between the quotes — no escape processing.
// Sidekick's own export writes KEY="value" with raw quotes and newlines inside the
// value, so this is what lets an exported file import back unchanged, and it keeps
// JSON values (e.g. a Google service account with "\n" in its private key) valid.

export interface EnvEntry {
  key: string;
  value: string;
  /** 1-based line where the entry starts */
  line: number;
}

export interface ParsedEnv {
  /** One entry per key, in first-seen order; a repeated key keeps its last value. */
  entries: EnvEntry[];
  /** 1-based numbers of non-blank, non-comment lines that aren't KEY=value. */
  skippedLines: number[];
  /** Keys that appeared more than once. */
  duplicateKeys: string[];
  format: 'dotenv' | 'json';
}

const ENTRY_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/;
const AFTER_CLOSING_QUOTE = /^\s*(?:#.*)?$/;

/** Index of a quote that can close the value on this line: the last one, followed only by whitespace or a comment. */
function closingQuoteIndex(segment: string, quote: string): number {
  const idx = segment.lastIndexOf(quote);
  if (idx === -1) return -1;
  return AFTER_CLOSING_QUOTE.test(segment.slice(idx + 1)) ? idx : -1;
}

export function parseEnvFile(content: string): ParsedEnv {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const byKey = new Map<string, EnvEntry>();
  const duplicates = new Set<string>();
  const skippedLines: number[] = [];

  /** True when the next non-blank line after `index` starts a new entry, is a comment, or there is none. */
  const nextLineStartsEntry = (index: number): boolean => {
    for (let j = index + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === '') continue;
      return t.startsWith('#') || ENTRY_LINE.test(lines[j]);
    }
    return true;
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const match = ENTRY_LINE.exec(lines[i]);
    if (!match) {
      skippedLines.push(i + 1);
      continue;
    }

    const key = match[1];
    const rest = match[2].trim();
    const startLine = i + 1;
    let value: string;

    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      // A quoted value may span lines and may contain unescaped quotes (Sidekick's export
      // does this). It ends at a quote that closes its line AND is followed by a new entry,
      // a comment, or the end of the file.
      const firstSegment = rest.slice(1);
      const parts: string[] = [];
      let closedAt = -1;

      for (let k = i; k < lines.length; k++) {
        const segment = k === i ? firstSegment : lines[k];
        // Reaching another KEY= line before a close means the quote was never closed.
        if (k > i && ENTRY_LINE.test(segment)) break;
        const close = closingQuoteIndex(segment, quote);
        if (close !== -1 && nextLineStartsEntry(k)) {
          parts.push(segment.slice(0, close));
          closedAt = k;
          break;
        }
        parts.push(segment);
      }

      if (closedAt !== -1) {
        value = parts.join('\n');
        i = closedAt;
      } else {
        // Unterminated: fall back to this line alone.
        const close = closingQuoteIndex(firstSegment, quote);
        value = close !== -1 ? firstSegment.slice(0, close) : rest.replace(/\s+#.*$/, '');
      }
    } else {
      // Unquoted: an inline comment needs whitespace before the # (so URL#anchor survives).
      value = rest.replace(/\s+#.*$/, '').trim();
    }

    if (byKey.has(key)) duplicates.add(key);
    const existing = byKey.get(key);
    if (existing) {
      existing.value = value;
      existing.line = startLine;
    } else {
      byKey.set(key, { key, value, line: startLine });
    }
  }

  return { entries: [...byKey.values()], skippedLines, duplicateKeys: [...duplicates], format: 'dotenv' };
}

/** Parse either a JSON object of key → value or .env text, detected from the content. */
export function parseSecretsFile(content: string): ParsedEnv {
  const trimmed = content.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const entries = Object.entries(obj)
          .filter(([key]) => ENTRY_LINE.test(`${key}=`))
          .map(([key, v], idx) => ({
            key,
            value: typeof v === 'string' ? v : JSON.stringify(v),
            line: idx + 1,
          }));
        return { entries, skippedLines: [], duplicateKeys: [], format: 'json' };
      }
    } catch {
      // not JSON — parse as .env below
    }
  }
  return parseEnvFile(content);
}

// ─── Target suggestions from a file name ────────────────────────────────────

const ENV_ALIASES: Record<string, string> = {
  dev: 'dev',
  development: 'dev',
  staging: 'staging',
  stage: 'staging',
  stg: 'staging',
  prod: 'prod',
  production: 'prod',
};

const ENV_WORDS = new Set([
  ...Object.keys(ENV_ALIASES),
  'test', 'testing', 'local', 'preview', 'qa', 'uat', 'demo', 'sandbox', 'ci',
]);

/** Normalise an environment name for matching: "Production" and "prod" both → "prod". */
export function canonicalEnv(name: string): string {
  const lower = name.trim().toLowerCase();
  return ENV_ALIASES[lower] ?? lower;
}

/** Slug for a new environment, in the style of the defaults (dev, staging, prod). */
export function envSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'env';
}

/**
 * Guess the project and environment a file belongs to from its name:
 *   TheOddStack-dev.env  → TheOddStack / dev   (Sidekick's own export naming)
 *   my-app.production.env → my-app / production
 *   .env.staging          → (none) / staging
 *   .env                  → (none) / (none)
 */
export function suggestTarget(fileName: string): { project: string; environment: string } {
  const base = fileName.split(/[\\/]/).pop() ?? '';

  const dotEnv = /^\.env(?:\.([^.]+))?(?:\..*)?$/i.exec(base);
  if (dotEnv) return { project: '', environment: dotEnv[1] ?? '' };

  const stem = base.replace(/\.(env|json|txt)$/i, '');
  const split = /^(.+)[-_.]([A-Za-z]+)$/.exec(stem);
  if (split && ENV_WORDS.has(split[2].toLowerCase())) {
    return { project: split[1], environment: split[2] };
  }
  return { project: stem, environment: '' };
}
