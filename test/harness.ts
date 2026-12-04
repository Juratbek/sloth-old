import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH, reloadConfig, type ResolvedConfig } from '../server/config';
import type { BoardItem } from '../server/runner/board';
import type { IssueRef } from '../server/repo-types';
import type { RunRef } from '../server/runner/session-dirs';
import { writeConfigFile, normalizeConfig } from '../server/config-file';
import type { SlothConfig } from '../server/config-types';
import { setReaders } from '../server/runner/machine';
import { setProcessReaders } from '../server/runner/session-load';

/** A machine with room to spare, so no test's launch depends on the load of the one running it. */
export const calmMachine = () =>
  setReaders({ memoryFree: () => 50, cpuTimes: () => ({ idle: 0, total: 0 }), diskTimes: () => ({ busy: {}, total: 0 }), windowMs: 0 });

/** An empty process table, so listing sessions in a test never shells out to `ps` or walks `/proc`. */
export const noProcesses = () => setProcessReaders({ processes: () => [] });

/** The throwaway home `test/setup.ts` made for this process. */
export const root = (): string => process.env.SLOTH_TEST_ROOT!;

export const COLUMNS = {
  pickup: { id: 'opt-todo', name: 'Todo' },
  inProgress: { id: 'opt-wip', name: 'In Progress' },
  needsHelp: { id: 'opt-help', name: 'Sloth needs help' },
  codeReview: { id: 'opt-review', name: 'Code Review' },
  /** Opt-in, and not opted into here: a test that wants the QA sweep configures its column itself. */
  qa: { id: '', name: '' },
  done: { id: 'opt-done', name: 'Done' },
};

/** The one repository the harness configures — the legacy one, so every name on disk is untagged as before. */
export const REPO = 'acme/widgets';
/** An issue in it. */
export const ref = (number: number, repo = REPO): IssueRef => ({ repo, number });
/** A run in it. */
export const runRef = (kind: RunRef['kind'], target: number, repo = REPO): RunRef => ({ kind, target, repo });
/** Its checkout — what `runnerRoot` used to name. */
export const runnerRoot = (): string => reloadConfig().repos[0].root;

/** One board card; `extra` overrides any field — an assignee, a label, a closed issue. */
export const card = (number: number, status: string, extra: Partial<BoardItem> = {}): BoardItem => ({
  repo: REPO,
  number,
  title: `Issue ${number}`,
  status,
  labels: [],
  assignees: [],
  closed: false,
  ...extra,
});

/** A complete, valid config under the test home; `overrides` is merged on top before normalizing. */
export function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const home = root();
  return {
    repo: 'acme/widgets',
    project: { id: 'PVT_1', number: 7, owner: 'acme', title: 'Widgets' },
    statusField: { id: 'PVTSSF_1', columns: COLUMNS },
    runnerRoot: path.join(home, 'runner'),
    worktreesDir: path.join(home, 'worktrees'),
    sessionsDir: path.join(home, 'sessions'),
    stateDir: path.join(home, 'state'),
    watcherLog: path.join(home, 'watcher.log'),
    roles: { admin: 'alice', developers: ['bob'], testers: ['carol'] },
    boardSeconds: 300,
    commentSeconds: 120,
    ...overrides,
  };
}

/** Writes the config file and reloads it, so every server module sees this configuration. */
export function configure(overrides: Record<string, unknown> = {}): ResolvedConfig {
  const config: SlothConfig = normalizeConfig(baseConfig(overrides));
  writeConfigFile(CONFIG_PATH, config);
  const c = reloadConfig();
  for (const dir of [...c.repos.map((r) => r.root), c.worktreesDir, c.sessionsDir, c.stateDir]) fs.mkdirSync(dir, { recursive: true });
  // Every checkout is one, as far as the code that looks for one is concerned (`checkout.ts`).
  for (const r of c.repos) fs.mkdirSync(path.join(r.root, '.git'), { recursive: true });
  calmMachine();
  noProcesses();
  return c;
}

/** Empties the session, state and worktree directories and the log, keeping the config. */
export function wipe(): void {
  const c = reloadConfig();
  for (const dir of [c.worktreesDir, c.sessionsDir, c.stateDir]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.rmSync(c.watcherLog, { force: true });
}

type Kind = 'issue' | 'review' | 'approved' | 'qa' | 'smoke';
export const sessionDir = (kind: Kind, n: number) => path.join(reloadConfig().sessionsDir, `${kind}-${n}`);

/** A session directory with the given files (`state.json` may be given as an object). */
export function makeSession(kind: Kind, n: number, files: Record<string, string | object> = {}): string {
  const dir = sessionDir(kind, n);
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

/** This very process's pid — the one pid a test knows is alive. */
export const alivePid = () => String(process.pid);

export const readLog = (): string[] => {
  try {
    return fs.readFileSync(reloadConfig().watcherLog, 'utf8').trimEnd().split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

export const exists = (...parts: string[]) => fs.existsSync(path.join(...parts));
export const read = (file: string) => fs.readFileSync(file, 'utf8');
export const statePath = (...parts: string[]) => path.join(reloadConfig().stateDir, ...parts);
