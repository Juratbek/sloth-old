import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanFlow, flowProblem } from './flow.js';

/**
 * Sloth's settings: one small JSON file. Where it lives is the caller's business (Electron's userData
 * folder); what is heavy — T3 Code's data, the repository checkouts, the worktrees — goes under `dataDir`,
 * which can be on any disk.
 */

export const SKIP_LABEL = 'Sloth: skip';

export const DEFAULTS = {
  dataDir: path.join(os.homedir(), 'Sloth'),
  /**
   * The projects Sloth works, one flow each: `{ project, board: { id, number, owner, title, url, fieldId }, flow, paused }`.
   * `project` is T3 Code's key of a project — `github.com/owner/name` — whose cards on `board` the flow moves;
   * `flow` is the task flow on that board's columns — see `flow.js`. Each flow is paused and resumed on its own.
   */
  flows: [],
  provider: 'claudeAgent',
  /** The model of every step that names none of its own. */
  model: 'claude-opus-5-5',
  maxActive: 2,
  pollSeconds: 60,
  /** How often a card may come to the same step before a person is asked. */
  maxVisits: 3,
  port: 3790,
  /** Cards with this label are left alone. */
  skipLabel: SKIP_LABEL,
  openAtLogin: false,
};

const int = (v, fallback, min) => (Number.isFinite(Number(v)) && Number(v) >= min ? Math.floor(Number(v)) : fallback);
const text = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);

function boardOf(b) {
  if (!b || !b.id || !b.fieldId) return null;
  return { id: String(b.id), number: Number(b.number) || 0, owner: String(b.owner ?? ''), title: String(b.title ?? ''), url: String(b.url ?? ''), fieldId: String(b.fieldId) };
}

/** The GitHub repository — `owner/name`, in lower case — behind a T3 Code project key, or null. */
export const repoOf = (project) => /^github\.com\/([^/\s]+\/[^/\s]+)$/.exec(String(project ?? '').toLowerCase())?.[1] ?? null;

/** One flow per project. A settings file from before each flow had its own switch had one `paused` for all. */
function flowsOf(c) {
  const seen = new Set();
  const out = [];
  for (const f of Array.isArray(c.flows) ? c.flows : []) {
    const project = text(f?.project, '').toLowerCase();
    const board = boardOf(f?.board);
    const flow = cleanFlow(f?.flow);
    if (!repoOf(project) || !board || !flow || seen.has(project)) continue;
    seen.add(project);
    out.push({ project, board, flow, paused: f.paused === true || f.enabled === false || c.paused === true });
  }
  return out;
}

/** Whatever was saved or typed, made into a config Sloth can run on; anything missing gets its default. */
export function normalize(input) {
  const c = input ?? {};
  const d = DEFAULTS;
  return {
    dataDir: path.resolve(text(c.dataDir, d.dataDir)),
    flows: flowsOf(c),
    provider: text(c.provider, d.provider),
    model: text(c.model, d.model),
    maxActive: int(c.maxActive, d.maxActive, 1),
    pollSeconds: int(c.pollSeconds, d.pollSeconds, 15),
    maxVisits: int(c.maxVisits, d.maxVisits, 1),
    port: int(c.port, d.port, 1024),
    skipLabel: text(c.skipLabel, d.skipLabel),
    openAtLogin: c.openAtLogin === true,
  };
}

/** The flows Sloth works now: not paused, and able to run. */
export const runnable = (c) => c.flows.filter((f) => !f.paused && !flowProblem(f.flow));
/** Ready to work: at least one project with a flow that can run. */
export const isConfigured = (c) => runnable(c).length > 0;

export function load(file) {
  try {
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return normalize({});
  }
}

export function save(file, config) {
  const c = normalize(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(c, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return c;
}

/** Where things live under the data folder. */
export const dirs = (c) => ({
  t3: path.join(c.dataDir, 't3'),
  repos: path.join(c.dataDir, 'repos'),
  state: path.join(c.dataDir, 'state.json'),
  log: path.join(c.dataDir, 'sloth.log'),
});
