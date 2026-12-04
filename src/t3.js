import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cleanEnv, killTree, run, spawnArgs, which } from './exec.js';

/**
 * Sloth's own T3 Code: a second server beside the user's, with its own data folder, driven through the
 * `t3` command T3 Code installs. Nothing of T3 Code is bundled or changed, so every T3 Code update
 * arrives here on its own.
 */

/** What `t3.cmd` runs: the desktop app's executable, as Node, on the bundled CLI. */
const LAUNCH_LINE = /^"([^"]+\.exe)"\s+"([^"]+\.mjs)"\s+%\*/m;

/** How to run the `t3` CLI, or undefined when T3 Code is not installed. */
export async function locate() {
  const launcher = (await which('t3')) ?? fallbackLauncher();
  if (!launcher) return undefined;
  if (/\.(cmd|bat)$/i.test(launcher)) {
    try {
      const m = LAUNCH_LINE.exec(fs.readFileSync(launcher, 'utf8'));
      // Straight to the executable: no `cmd.exe` in between to mangle an argument.
      if (m && fs.existsSync(m[1])) return { file: m[1], prefix: [m[2]], env: { ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' }, launcher };
    } catch {
      /* fall through to the launcher itself */
    }
  }
  return { file: launcher, prefix: [], env: {}, launcher };
}

function fallbackLauncher() {
  const file = path.join(os.homedir(), '.t3', 'bin', process.platform === 'win32' ? 't3.cmd' : 't3');
  return fs.existsSync(file) ? file : undefined;
}

export class T3 {
  /** @param {{ file: string, prefix: string[], env: object }} cli @param {{ home: string, port: number, env?: object, log?: (line: string) => void }} o */
  constructor(cli, o) {
    this.cli = cli;
    this.home = o.home;
    this.port = o.port;
    this.extraEnv = o.env ?? {};
    this.log = o.log ?? (() => undefined);
    this.server = undefined;
  }

  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  env() {
    return cleanEnv({ ...this.cli.env, ...this.extraEnv, T3CODE_HOME: this.home });
  }

  /** One CLI call. Free text goes in as `input`, never as an argument. */
  cmd(args, opts = {}) {
    return run(this.cli.file, [...this.cli.prefix, ...args], { timeout: 120_000, ...opts, env: this.env() });
  }

  /** Whether something answers on the port. */
  alive() {
    return new Promise((resolve) => {
      const req = http.get(`${this.origin}/`, { timeout: 2000 }, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
    });
  }

  /** Starts the server unless one already answers on the port, and waits until it does. */
  async start() {
    if (await this.alive()) return;
    fs.mkdirSync(this.home, { recursive: true });
    const s = spawnArgs(this.cli.file, [...this.cli.prefix, 'serve', '--base-dir', this.home, '--port', String(this.port), '--host', '127.0.0.1']);
    const child = spawn(s.file, s.args, { ...s.options, env: this.env(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.server = child;
    const tail = [];
    const keep = (d) => {
      tail.push(String(d));
      if (tail.length > 20) tail.shift();
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let exited = false;
    child.on('exit', (code) => {
      exited = true;
      this.log(`T3 Code server stopped (${code})`);
      if (this.server === child) this.server = undefined;
    });
    child.on('error', (e) => {
      exited = true;
      keep(e.message);
    });
    for (let i = 0; i < 120; i++) {
      if (await this.alive()) return;
      if (exited) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`T3 Code did not start on port ${this.port}. ${tail.join('').trim().slice(-400)}`);
  }

  stop() {
    const child = this.server;
    this.server = undefined;
    if (child?.pid) killTree(child.pid);
  }

  /** A one-time link that signs a browser window in to this server. */
  async pairUrl() {
    const r = await this.cmd(['auth', 'pairing', 'create', '--json', '--ttl', '5m', '--label', 'Sloth', '--base-url', this.origin]);
    const url = r.ok ? parse(r.out)?.pairUrl : undefined;
    if (!url) throw new Error(`Could not sign in to T3 Code: ${r.err || r.out}`);
    return url;
  }

  async addProject(dir, title) {
    const r = await this.cmd(['project', 'add', dir, '--title', title]);
    if (!r.ok && !/already/i.test(r.err + r.out)) throw new Error(`Could not add ${title} to T3 Code: ${r.err || r.out}`);
  }

  /** Starts a thread and returns its id; the agent keeps working after this returns. */
  async startThread({ project, message, title, provider, model, options, base, branch }) {
    const args = ['thread', 'start', project, '-', '--json', '--title', title];
    // With no model named, T3 Code uses the project's own: "New threads → Model" in its settings.
    if (model) args.push('--provider', provider, '--model', model, ...(options ?? []).flatMap((o) => ['--option', `${o.id}=${o.value}`]));
    if (base) args.push('--worktree', base, '--branch', branch);
    const r = await this.cmd(args, { input: message, timeout: 300_000 });
    const id = parse(r.out)?.threadId;
    if (!id) throw new Error(`Could not start a session: ${r.err || r.out}`);
    return id;
  }

  async send(thread, message) {
    const r = await this.cmd(['thread', 'send', thread, '-', '--json'], { input: message });
    if (!r.ok) throw new Error(`Could not message the session: ${r.err || r.out}`);
  }

  /** `{ status, latestRunId, activeRunId, pendingRequestCount, reply, error }` of a thread, or undefined when it cannot be read. */
  async show(thread) {
    const r = await this.cmd(['thread', 'show', thread, '--messages', '6', '--json']);
    const data = parse(r.out);
    if (!data?.thread) return undefined;
    const last = [...(data.messages ?? [])].reverse().find((m) => m.role === 'assistant');
    return {
      status: data.thread.status,
      latestRunId: data.thread.latestRunId ?? null,
      activeRunId: data.thread.activeRunId ?? null,
      pendingRequestCount: data.thread.pendingRequestCount ?? 0,
      reply: last?.text ?? '',
      replyRunId: last?.runId ?? null,
      error: data.error ?? null,
    };
  }
}

/** The JSON a CLI call printed; it may follow a log line or two. */
function parse(out) {
  const at = out.indexOf('{');
  if (at < 0) return undefined;
  try {
    return JSON.parse(out.slice(at));
  } catch {
    return undefined;
  }
}
