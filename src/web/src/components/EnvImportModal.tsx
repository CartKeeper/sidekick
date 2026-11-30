import { useEffect, useId, useRef, useState } from 'react';
import { Upload, FileText, X, CheckCircle2, AlertTriangle, ChevronRight, ChevronDown, Plus } from 'lucide-react';
import { api, type ImportPreview, type ImportResult } from '../api/client';
import { useAppStore } from '../stores/app';
import { Modal, Button, IconButton, Input, Select, StatusBadge, cn } from './ui';

/** .env files are tiny; anything bigger is almost certainly the wrong file. */
const MAX_FILE_BYTES = 1024 * 1024;
const NEW_ENV = '__new_environment__';

interface Row {
  id: string;
  name: string;
  content: string;
  keys: string[];
  skippedLines: number[];
  duplicateKeys: string[];
  project: string;
  environment: string;
  /** "New environment…" chosen: show a text field instead of the picker. */
  customEnv: boolean;
  showKeys: boolean;
}

type Targets = Pick<ImportPreview, 'defaultEnvironments' | 'projects' | 'archivedNames'>;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function listLines(lines: number[]) {
  const shown = lines.slice(0, 6).join(', ');
  return lines.length > 6 ? `${shown}…` : shown;
}

export function EnvImportModal() {
  const {
    envImportOpen,
    envImportPending,
    closeEnvImport,
    takeEnvImportPending,
    fetchProjects,
    fetchStats,
    selectProject,
    selectEnvironment,
    dockMode,
    setActiveTab,
  } = useAppStore();

  const [rows, setRows] = useState<Row[]>([]);
  const [targets, setTargets] = useState<Targets>({
    defaultEnvironments: ['Dev', 'Staging', 'Prod'],
    projects: [],
    archivedNames: [],
  });
  const [overwrite, setOverwrite] = useState(false);
  const [reading, setReading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<ImportResult[] | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const projectListId = useId();

  // Fresh dialog every time it opens.
  useEffect(() => {
    if (envImportOpen) {
      setRows([]);
      setOverwrite(false);
      setError(null);
      setResults(null);
      setDragging(false);
    }
  }, [envImportOpen]);

  // Files dropped on the window (or passed in by another button) arrive through the store.
  useEffect(() => {
    if (envImportOpen && envImportPending.length > 0) void addFiles(takeEnvImportPending());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envImportOpen, envImportPending]);

  async function addFiles(files: File[]) {
    if (files.length === 0) return;
    setError(null);
    // Dropping more files after an import starts a new batch.
    const startFresh = results !== null;

    const tooBig = files.filter((f) => f.size > MAX_FILE_BYTES).map((f) => f.name);
    const readable = files.filter((f) => f.size <= MAX_FILE_BYTES);
    if (tooBig.length) setError(`Skipped ${tooBig.join(', ')} — larger than 1 MB, so probably not a .env file.`);
    if (readable.length === 0) return;

    setReading(true);
    try {
      const read = await Promise.all(readable.map(async (f) => ({ name: f.name, content: await f.text() })));
      const preview = await api.importFiles.preview(read);
      setTargets({
        defaultEnvironments: preview.defaultEnvironments,
        projects: preview.projects,
        archivedNames: preview.archivedNames,
      });
      const added: Row[] = preview.files.map((f, i) => ({
        id: crypto.randomUUID(),
        name: f.name,
        content: read[i].content,
        keys: f.keys,
        skippedLines: f.skippedLines,
        duplicateKeys: f.duplicateKeys,
        project: f.project,
        environment: f.environment,
        customEnv: false,
        showKeys: false,
      }));
      setRows((rs) => (startFresh ? added : [...rs, ...added]));
      setResults(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReading(false);
    }
  }

  const update = (id: string, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const existingProject = (name: string) => targets.projects.find((p) => same(p.name, name));
  const envOptions = (row: Row) =>
    existingProject(row.project)?.environments.map((e) => e.name) ?? targets.defaultEnvironments;
  const isCustomEnv = (row: Row) => row.customEnv || !envOptions(row).some((o) => same(o, row.environment));

  function problem(row: Row): string | null {
    if (!row.project.trim()) return 'Enter a project name.';
    if (targets.archivedNames.some((n) => same(n, row.project))) {
      return 'A deleted project still uses this name. Choose another.';
    }
    if (!row.environment.trim()) return 'Enter an environment name.';
    if (row.keys.length === 0) return 'No KEY=value lines found in this file.';
    return null;
  }

  const blocked = rows.some((r) => problem(r) !== null);

  async function runImport() {
    setImporting(true);
    setError(null);
    try {
      const { results: done } = await api.importFiles.run(
        rows.map((r) => ({
          name: r.name,
          content: r.content,
          project: r.project.trim(),
          environment: r.environment.trim(),
        })),
        overwrite,
      );
      setResults(done);
      await fetchProjects();
      await fetchStats();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }

  async function openResult(r: ImportResult) {
    closeEnvImport();
    if (dockMode) setActiveTab('main');
    await selectProject(r.projectId);
    selectEnvironment(r.environmentId);
  }

  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    setDragging(true);
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation(); // the window-level drop handler would add them a second time
    setDragging(false);
    void addFiles(Array.from(e.dataTransfer.files));
  };

  const projectsTouched = results ? [...new Map(results.map((r) => [r.projectId, r])).values()] : [];
  const stage = results ? 'done' : rows.length ? 'review' : 'pick';

  return (
    <Modal open={envImportOpen} onClose={closeEnvImport} size="md" labelledBy="env-import-title">
      <Modal.Header title="Import .env files" onClose={closeEnvImport} id="env-import-title" />

      <Modal.Body className="flex flex-col gap-3">
        <div
          onDragOver={onDragOver}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className="flex flex-col gap-3"
        >
          {stage === 'pick' && (
            <div
              className={cn(
                'flex flex-col items-center justify-center gap-3 text-center rounded-xl border-2 border-dashed px-6 py-10',
                'transition-colors duration-150',
                dragging ? 'border-accent bg-accent-muted' : 'border-border-default',
              )}
            >
              <div className="w-11 h-11 rounded-xl bg-accent-muted flex items-center justify-center">
                <Upload size={20} className="text-accent" />
              </div>
              <div>
                <p className="m-0 text-[15px] font-semibold text-text-primary">Drop .env files here</p>
                <p className="m-0 mt-1.5 text-[13px] text-text-muted max-w-[26rem] text-balance">
                  Each file becomes a project environment. A name like{' '}
                  <span className="font-mono text-text-secondary">MyApp-dev.env</span> fills in the project and
                  environment, and projects that don't exist yet are created.
                </p>
              </div>
              <Button type="button" loading={reading} onClick={() => inputRef.current?.click()}>
                Choose files…
              </Button>
              <p className="m-0 text-[12px] text-text-muted">
                Files starting with a dot are hidden on macOS. Press{' '}
                <kbd className="font-sans font-semibold text-text-secondary">⌘⇧.</kbd> in the file picker to show them.
              </p>
            </div>
          )}

          {stage === 'review' &&
            rows.map((row) => {
              const blocker = problem(row);
              const existing = existingProject(row.project);
              const custom = isCustomEnv(row);
              const newEnv = row.environment.trim() !== '' && !envOptions(row).some((o) => same(o, row.environment));
              const sharesTarget = rows.some(
                (o) => o.id !== row.id && same(o.project, row.project) && same(o.environment, row.environment),
              );
              return (
                <div
                  key={row.id}
                  className={cn(
                    'rounded-lg border bg-abyss p-3 flex flex-col gap-2.5',
                    blocker ? 'border-danger/40' : 'border-border-default',
                  )}
                >
                  {/* File header */}
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText size={14} className="text-text-muted shrink-0" />
                    <span className="font-mono text-[13px] text-text-primary truncate" title={row.name}>
                      {row.name}
                    </span>
                    <button
                      type="button"
                      onClick={() => update(row.id, { showKeys: !row.showKeys })}
                      aria-expanded={row.showKeys}
                      className="ml-auto shrink-0 inline-flex items-center gap-1 text-[12px] font-semibold text-text-muted hover:text-text-primary bg-transparent border-none cursor-pointer p-0 rounded focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      <ChevronRight size={12} className={cn('transition-transform', row.showKeys && 'rotate-90')} />
                      {plural(row.keys.length, 'key')}
                    </button>
                    <IconButton
                      size="sm"
                      aria-label={`Remove ${row.name}`}
                      onClick={() => setRows((rs) => rs.filter((r) => r.id !== row.id))}
                    >
                      <X size={12} />
                    </IconButton>
                  </div>

                  {/* Target */}
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,11rem)] gap-2.5">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <label
                          htmlFor={`${row.id}-project`}
                          className="text-[11px] font-semibold text-text-muted uppercase tracking-wider"
                        >
                          Project
                        </label>
                        {row.project.trim() && !blocker && (
                          <StatusBadge status={existing ? 'muted' : 'success'}>
                            {existing ? 'Existing' : 'New project'}
                          </StatusBadge>
                        )}
                      </div>
                      <Input
                        id={`${row.id}-project`}
                        list={projectListId}
                        value={row.project}
                        placeholder="Project name"
                        error={!row.project.trim() || targets.archivedNames.some((n) => same(n, row.project))}
                        onChange={(e) => update(row.id, { project: e.target.value })}
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <label
                          htmlFor={`${row.id}-env`}
                          className="text-[11px] font-semibold text-text-muted uppercase tracking-wider"
                        >
                          Environment
                        </label>
                        {newEnv && <StatusBadge status="success">New</StatusBadge>}
                      </div>
                      {custom ? (
                        <div className="flex gap-1">
                          <Input
                            id={`${row.id}-env`}
                            value={row.environment}
                            placeholder="e.g. Local"
                            autoFocus={row.customEnv && !row.environment}
                            error={!row.environment.trim()}
                            onChange={(e) => update(row.id, { environment: e.target.value, customEnv: true })}
                          />
                          <IconButton
                            aria-label="Choose an existing environment"
                            title="Choose an existing environment"
                            onClick={() =>
                              update(row.id, { customEnv: false, environment: envOptions(row)[0] ?? '' })
                            }
                          >
                            <ChevronDown size={14} />
                          </IconButton>
                        </div>
                      ) : (
                        <Select
                          id={`${row.id}-env`}
                          value={envOptions(row).find((o) => same(o, row.environment)) ?? ''}
                          onChange={(e) =>
                            e.target.value === NEW_ENV
                              ? update(row.id, { customEnv: true, environment: '' })
                              : update(row.id, { customEnv: false, environment: e.target.value })
                          }
                        >
                          {envOptions(row).map((o) => (
                            <option key={o} value={o}>
                              {o}
                            </option>
                          ))}
                          <option value={NEW_ENV}>New environment…</option>
                        </Select>
                      )}
                    </div>
                  </div>

                  {/* Notes */}
                  {blocker && <p className="m-0 text-[12px] font-semibold text-danger">{blocker}</p>}
                  {row.skippedLines.length > 0 && (
                    <Note>
                      {row.skippedLines.length === 1 ? 'Line' : 'Lines'} {listLines(row.skippedLines)}{' '}
                      {row.skippedLines.length === 1 ? "isn't" : "aren't"} KEY=value and will be skipped.
                    </Note>
                  )}
                  {row.duplicateKeys.length > 0 && (
                    <Note>
                      {row.duplicateKeys.join(', ')} {row.duplicateKeys.length === 1 ? 'appears' : 'appear'} more
                      than once. The last value is used.
                    </Note>
                  )}
                  {sharesTarget && (
                    <Note>Another file also imports into {row.project.trim()} / {row.environment.trim()}.</Note>
                  )}

                  {row.showKeys && (
                    <div className="flex flex-wrap gap-1">
                      {row.keys.map((k) => (
                        <span
                          key={k}
                          className="font-mono text-[11px] text-text-secondary bg-surface border border-border-default rounded px-1.5 py-0.5 max-w-full truncate"
                        >
                          {k}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}

          {stage === 'review' && (
            <div
              className={cn(
                'flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-3 py-2',
                dragging ? 'border-accent bg-accent-muted' : 'border-border-default',
              )}
            >
              <Button type="button" variant="ghost" size="sm" loading={reading} onClick={() => inputRef.current?.click()}>
                <Plus size={14} />
                Add files
              </Button>
              <label className="flex items-center gap-2 cursor-pointer text-[13px] text-text-secondary">
                <input
                  type="checkbox"
                  checked={overwrite}
                  onChange={(e) => setOverwrite(e.target.checked)}
                  className="w-4 h-4 cursor-pointer shrink-0 accent-accent"
                />
                Replace existing secrets with the same key
              </label>
            </div>
          )}

          {stage === 'done' && results && (
            <div className="flex flex-col gap-2">
              {results.map((r) => (
                <div key={r.file} className="rounded-lg border border-border-default bg-abyss p-3 flex gap-2.5">
                  <CheckCircle2 size={16} className="text-success shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-mono text-[13px] text-text-primary truncate max-w-full">{r.file}</span>
                      <span className="text-[13px] text-text-muted">
                        → {r.projectName} / {r.environment}
                      </span>
                      {r.projectCreated && <StatusBadge status="success">New project</StatusBadge>}
                      {r.environmentCreated && <StatusBadge status="success">New environment</StatusBadge>}
                    </div>
                    <p className="m-0 mt-1 text-[12px] text-text-muted">
                      {plural(r.imported, 'secret')} added
                      {r.updated > 0 && ` · ${r.updated} replaced`}
                      {r.unchanged > 0 && ` · ${r.unchanged} already there (kept)`}
                      {r.skippedLines.length > 0 && ` · ${plural(r.skippedLines.length, 'line')} skipped`}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {error && (
          <p role="alert" className="m-0 text-[12px] font-semibold text-danger">
            {error}
          </p>
        )}

        <input
          ref={inputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            void addFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
        <datalist id={projectListId}>
          {targets.projects.map((p) => (
            <option key={p.id} value={p.name} />
          ))}
        </datalist>
      </Modal.Body>

      <Modal.Footer>
        {stage === 'done' ? (
          <>
            <Button type="button" variant="ghost" onClick={closeEnvImport}>
              Close
            </Button>
            {projectsTouched.length === 1 && (
              <Button type="button" variant="primary" onClick={() => openResult(projectsTouched[0])}>
                Open {projectsTouched[0].projectName}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={closeEnvImport}>
              Cancel
            </Button>
            {stage === 'review' && (
              <Button
                type="button"
                variant="primary"
                loading={importing}
                disabled={blocked || reading}
                onClick={runImport}
              >
                Import {plural(rows.length, 'file')}
              </Button>
            )}
          </>
        )}
      </Modal.Footer>
    </Modal>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <p className="m-0 flex items-start gap-1.5 text-[12px] text-warning">
      <AlertTriangle size={12} className="shrink-0 mt-0.5" />
      <span>{children}</span>
    </p>
  );
}
