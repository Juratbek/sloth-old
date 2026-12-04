import { spawn } from 'node:child_process';

/** Environment variables a child must never inherit from a T3 Code or Claude Code session Sloth was started inside. */
const INHERITED = /^(CLAUDE|T3CODE|ANTHROPIC)/;

/** The environment Sloth's children run in: ours, minus another agent session's variables, plus `extra`. */
export function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!INHERITED.test(k)) env[k] = v;
  return { ...env, ...extra };
}

const isBatch = (cmd) => process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
/** One argument for a `cmd.exe /c` line. Free text never goes through here — it is sent on stdin. */
const quote = (a) => (/^[\w.:\\/=@#-]+$/.test(a) ? a : `"${a.replace(/"/g, '')}"`);

/** How to spawn `cmd args…`: directly, or through `cmd.exe` for a Windows batch launcher such as `t3.cmd`. */
export function spawnArgs(cmd, args) {
  if (!isBatch(cmd)) return { file: cmd, args, options: {} };
  const line = [quote(cmd), ...args.map(quote)].join(' ');
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

/**
 * Runs a command to its end. Never throws: `ok` is false on a non-zero exit, a spawn error or a timeout,
 * and `err` says which. `input` is written to stdin.
 */
export function run(cmd, args = [], { timeout = 60_000, env, cwd, input } = {}) {
  return new Promise((resolve) => {
    const s = spawnArgs(cmd, args);
    let child;
    try {
      child = spawn(s.file, s.args, { ...s.options, env: env ?? cleanEnv(), cwd, windowsHide: true });
    } catch (e) {
      resolve({ ok: false, code: -1, out: '', err: String(e.message ?? e) });
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ ok: false, code: -1, out, err: `${err}\ntimed out after ${Math.round(timeout / 1000)}s`.trim() });
    }, timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => finish({ ok: false, code: -1, out, err: e.code === 'ENOENT' ? `${cmd} was not found` : e.message }));
    child.on('close', (code) => finish({ ok: code === 0, code: code ?? -1, out: out.trim(), err: err.trim() }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

/** Kills a process and everything it started — on Windows a batch launcher's real work is a grandchild. */
export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
}

/** The full path of a command on PATH, or undefined. */
export async function which(cmd) {
  const r = await run(process.platform === 'win32' ? 'where' : 'which', [cmd], { timeout: 10_000 });
  return r.ok ? r.out.split(/\r?\n/)[0].trim() : undefined;
}
