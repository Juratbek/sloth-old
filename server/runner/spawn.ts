import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { writeAtomic } from '../atomic';
import { PLUGIN_DIR, cfg } from '../config';
import { label, primaryRepo, repoRoot } from '../repos';
import type { IssueRef, PrRef } from '../repo-types';
import { announce } from './announce';
import { moveCard } from './board';
import { mcpConfig } from './browser';
import { runHeader } from './exits';
import { run } from './gh';
import { isDry, log, readFile, remove, write } from './log';
import { cleanup } from './cleanup';
import { statePath } from './markers';
import { stopPreview } from './preview';
import { APPEND_PROMPT, sessionEnv, type SessionExtras, type Target } from './session-env';
import { approvedDir, approvedRef, issueDir, issueRef, runName, slotsFull, statusDir, triesOn } from './session-dirs';
import { machineHold } from './machine';
import { forgetPause } from './pressure';
import { forgetWaiting } from './waiting';
import { leaseSlot, releaseSlot } from './slots';
import { claimWarm, warmOf } from './warm';

/** Why nothing may start right now: every slot taken, or the machine too loaded to take one more run. */
export const held = (): string | undefined => (slotsFull() ? 'slots full' : machineHold());
export const noSlot = (what: string): false => (log(`${what} queued (no free worktree slot)`), false);

const trusted = new Set<string>();
/** Claude Code exits silently in an untrusted directory, so headless runs need the flag pre-set. */
export function ensureTrust(root: string): void {
  if (trusted.has(root)) return;
  trusted.add(root);
  const file = path.join(os.homedir(), '.claude.json');
  let data: { projects?: Record<string, Record<string, unknown>> } = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* first run — start from an empty object */
  }
  const projects = (data.projects ??= {});
  if (projects[root]?.hasTrustDialogAccepted === true) return;
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.sloth-backup`);
  projects[root] = { ...(projects[root] ?? {}), hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
  // Claude Code's own file, not Sloth's: truncating it and dying mid-write would leave every session on
  // this machine without its settings, hence the backup above and the atomic replace here.
  writeAtomic(file, JSON.stringify(data, null, 2));
  log(`trusted ${root} for Claude Code`);
}

/** The checkout of the run's repository has to be there — a launch without one fails its fetch, and says so late. */
export const checkoutMissing = (repo: string): string | undefined => (fs.existsSync(path.join(repoRoot(repo), '.git')) ? undefined : `no checkout of ${repo} at ${repoRoot(repo)} yet`);

/**
 * Starts a detached `claude -p` run that survives a Sloth restart. `bookDir` holds Sloth's own pid /
 * session_id files; `sessionDir` is what the session itself works in (they differ only for a status
 * reply, which reads the issue's previous run directory but must not overwrite its pid). `model` is
 * the one configured for the agent (`models` in the config). `chrome` attaches the Claude in Chrome
 * extension — only implement sessions need a browser, and its tools cost context. Exported for the
 * stack install session (`stack-session.ts`), which is no board run but starts `claude` the same way.
 * The run's working directory is the checkout of `target.repo` — the first repository's for a run with none.
 */
interface StartOptions {
  model: string;
  chrome?: boolean;
  /** Extra environment on top of `sessionEnv` — the stack install session names what it has to install. */
  env?: NodeJS.ProcessEnv;
  extras?: SessionExtras; // the run's budget and the worktree slot it leased — a review has neither
}
export function start(bookDir: string, sessionDir: string, prompt: string, target: Target, logFile: string, options: StartOptions): void {
  const c = cfg();
  const { model, chrome = false, extras } = options;
  const root = repoRoot(target.repo || primaryRepo());
  // A status reply borrows the issue's directory read-only — it must not conjure one that never ran.
  if (bookDir === sessionDir) fs.mkdirSync(path.join(sessionDir, 'inbox'), { recursive: true });
  fs.mkdirSync(bookDir, { recursive: true });
  fs.mkdirSync(c.worktreesDir, { recursive: true });
  ensureTrust(root);
  const sessionId = randomUUID();
  write(path.join(bookDir, 'session_id'), sessionId);
  // No browser at all unless one was asked for and this machine has Chrome: the session then knows it has none.
  const mcp = chrome ? mcpConfig(bookDir, path.join(sessionDir, 'screenshots')) : undefined;
  // One header per run: the log keeps every attempt, and `lastRun` finds where the newest one begins.
  // An alias held to a version says so: `latest-models.ts` reads what the bare alias ran as off these.
  const version = c.modelVersions[model];
  fs.appendFileSync(logFile, runHeader(version ? `${model} (${version})` : model));
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(
    'claude',
    ['-p', prompt, '--plugin-dir', PLUGIN_DIR, '--session-id', sessionId, '--model', model,
      '--no-chrome', ...(mcp ? ['--mcp-config', mcp] : []),
      '--dangerously-skip-permissions', '--append-system-prompt', APPEND_PROMPT],
    { cwd: root, detached: true, stdio: ['ignore', fd, fd], env: { ...sessionEnv(sessionDir, target, model, !!mcp, extras), ...options.env } },
  );
  fs.closeSync(fd);
  const pid = child.pid;
  if (pid) {
    write(path.join(bookDir, 'pid'), String(pid));
    // When this run began, in Sloth's hand. The session writes its own `state.json` and rewrites `since`
    // at every step; this it never touches, so the time budget has something it cannot move (`launchedAt`).
    const startedAt = Math.floor(Date.now() / 1000);
    write(path.join(bookDir, 'started'), String(startedAt));
    // The same mark once more where the session cannot reach it, with the pid that ties it to this run:
    // `launchedAt` trusts this one first, so a `started` rewritten in the session's directory bills nothing.
    write(statePath('started', path.basename(bookDir)), `${pid} ${startedAt}`);
    // …and when it ended, to the second, for the hours ledger: the tick that reaps it may be minutes behind.
    // Only while this is still the run in `pid` — a relaunch after a kill must not inherit the old exit.
    remove(path.join(bookDir, 'exited'));
    child.on('exit', () => {
      if (readFile(path.join(bookDir, 'pid'))?.trim() === String(pid)) write(path.join(bookDir, 'exited'), String(Math.floor(Date.now() / 1000)));
    });
  } else log(`${prompt.split(' ')[0]} did not start: claude could not be spawned — the previous run's files are left as they were`);
  child.unref();
  // A run on an issue tells the issue where to watch it; a status reply borrows the directory and is
  // not a run of its own (`bookDir` differs), and the stack install has no issue.
  if (target.issue && bookDir === sessionDir) void announce({ repo: target.issueRepo ?? target.repo ?? primaryRepo(), number: target.issue }, sessionId, prompt, model);
}

/** Trigger 1 / 2 / 3: implement an issue. A fresh run clears the previous run's state and inbox. */
export async function launch(issue: IssueRef, order?: string): Promise<boolean> {
  const dir = issueDir(issue);
  const ref = issueRef(issue);
  const why = held() ?? checkoutMissing(issue.repo);
  if (why) {
    log(`${label(issue)} queued (${why})`);
    return false;
  }
  if (isDry()) {
    log(`dry-run: would launch ${label(issue)}${order ? ` (${order.slice(0, 120)})` : ''}`);
    return true;
  }
  // One environment per issue: a preview of the previous run makes way for the new one, and a crashed
  // run's leftovers go too — stopPreview alone skips a run that never wrote preview.json.
  await stopPreview(issue, 'a new session starts on the issue');
  await cleanup(issue);
  const slot = await leaseSlot(ref);
  if (!slot) return noSlot(label(issue));
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });
  remove(path.join(dir, 'state.json'));
  remove(path.join(dir, 'blocked'));
  remove(path.join(dir, 'stopped'));
  // `handoff.md` stays on purpose: it is the dead run's note to the run launched here, and a retry that
  // reads it continues where the last one stopped instead of re-deriving everything. A fresh start —
  // pickup, a QA fail — removes it before calling launch.
  forgetPause(dir);
  forgetWaiting(dir);
  for (const f of fs.readdirSync(path.join(dir, 'inbox'))) remove(path.join(dir, 'inbox', f));
  // Without this fetch the session branches off whatever the runner checkout last saw: work already
  // merged is done again, and `warmOf` below cannot tell whether the slot's stack is on the current head.
  // A launch that cannot fetch is abandoned rather than started wrong — the slot goes back, no retry is
  // spent (the callers stop on `false` before counting one), the card is still in its column, and the next tick tries again.
  const root = repoRoot(issue.repo);
  const fetched = await run('git', ['-C', root, 'fetch', '-q', 'origin'], { timeout: 120_000 });
  if (!fetched.ok) {
    await releaseSlot(ref);
    log(`${label(issue)} not launched: git fetch origin failed — ${fetched.err.split('\n')[0]}`);
    return false;
  }
  // From here the run starts. A start-over ordered before this launch (a QA fail) becomes this run's own
  // mark, read by the ledger when it is booked: a run that took nothing up continues no failed run before
  // it. Consumed only now, past the fetch that can still abandon the launch — an order consumed by a launch
  // that never started would be lost, and the run that did start would be charged for work it threw away.
  // A pickup writes the mark itself, after the launch.
  if (fs.existsSync(path.join(dir, 'fresh'))) {
    write(path.join(dir, 'started_fresh'), '1');
    remove(path.join(dir, 'fresh'));
  } else remove(path.join(dir, 'started_fresh'));
  // `moveCard` says why it failed; the run still starts, because the card being in the wrong column is a
  // smaller wrong than nobody working the issue. Trigger 2 sees the session and leaves it alone.
  if (!(await moveCard(issue, cfg().statusField.columns.inProgress.id))) {
    log(`${label(issue)} could not be moved to ${cfg().statusField.columns.inProgress.name} — launching anyway`);
  }
  // The slot may hold a warm stack (`warm.ts`). "Same head" for an implement run means the branch the
  // stack last served has not moved on the remote — the fetch above just made that answerable; a branch
  // that was never pushed resolves to nothing and counts as new work, which only costs a reseed.
  let head: string | undefined;
  const w = warmOf(slot);
  if (w?.run === runName(ref) && w.branch) {
    const r = await run('git', ['-C', root, 'rev-parse', `origin/${w.branch}`], { timeout: 30_000 });
    if (r.ok) head = r.out.trim();
  }
  const warm = await claimWarm(ref, slot, head);
  const { models, orchestrator, chrome } = cfg();
  // An orchestrator session runs on its own model and hands the coding to an implementor subagent on `models.implement`.
  const model = orchestrator ? models.orchestrator : models.implement;
  log(`launch ${label(issue)} on ${model}${orchestrator ? ` (orchestrator, implementor on ${models.implement})` : ''}${order ? ` (${order.slice(0, 120)})` : ''}`);
  start(dir, dir, `/sloth:implement ${issue.number}${order ? ` ${order}` : ''}`, { repo: issue.repo, issue: issue.number }, path.join(dir, 'run.log'), { model, chrome, extras: { worktree: slot, warm: !!warm, warmSame: warm?.same } });
  return true;
}

/**
 * Trigger 4: the review of one PR version — `/sloth:review <pr> final` on `models.final`: the verdict is
 * always posted on the PR; a pass labels the wired issue `Fable: approved` and moves its card to Done,
 * a fail removes that label and sends the card back to In Progress. The review is Sloth's first priority:
 * it is held by the machine alone, never by the session caps — a card in Code Review is work that is done
 * and waiting, and a short read-only look must not queue behind the hour-long sessions that build. It
 * still counts as a session, so those queue behind it instead.
 *
 * The head under review is written beside the run and a run that ended without a verdict counts against
 * `retries` — reset when the PR is pushed to, since a new head is a new review. `reap` clears the head's
 * marker so trigger 4 comes straight back; without a count that pair is a loop, and one PR was reviewed
 * seven times in a day on the same commit.
 */
export function launchApproved(pr: PrRef, issue: IssueRef, sha: string): boolean {
  const c = cfg();
  const why = machineHold();
  if (why) {
    log(`review PR #${pr.number} queued (${why})`);
    return false;
  }
  if (isDry()) {
    log(`dry-run: would review PR #${pr.number} (issue ${label(issue)}) on ${c.models.final}`);
    return true;
  }
  log(`review PR #${pr.number} (issue ${label(issue)}) on ${c.models.final}`);
  const dir = approvedDir(pr);
  const retries = triesOn(dir, sha);
  write(path.join(dir, 'sha'), sha);
  write(path.join(dir, 'retries'), String(retries + 1));
  // The previous run's final state must not speak for this one: `reap` reads `working` as "died without
  // a verdict" and clears the head's marker, which a leftover `done` would mask.
  remove(path.join(dir, 'state.json'));
  // The directory is named after the PR; the issue it belongs to is only known here, and the monitor
  // needs it to roll this run's cost up under the issue — with its repository when that is not the PR's.
  write(path.join(dir, 'issue'), String(issue.number));
  write(path.join(dir, 'issue_repo'), issue.repo);
  start(dir, dir, `/sloth:review ${pr.number} final`, { repo: pr.repo, pr: pr.number, issue: issue.number, issueRepo: issue.repo }, path.join(dir, 'run.log'), { model: c.models.final });
  return true;
}

/**
 * Trigger 3, no session running and no order: answer the question where it was asked — the issue, or
 * the PR wired to it (`pr`). The reply reads the issue's own session directory, so it can say what the
 * last run did, and books its own pid under `state/status/` so it cannot overwrite that run's.
 *
 * Held like every other launch. A reply is short and read-only, but it is a `claude` process all the
 * same: three questions in one tick used to be three more of them however full the slots were and
 * however little memory was left — the one promise the README makes about a loaded machine is that
 * "nothing new starts either". False when it is held, so the comment is left unseen and answered on a
 * later tick instead of dropped.
 */
export function statusReply(issue: IssueRef, commentId: string, pr?: PrRef, review = false): boolean {
  const on = pr ? `PR #${pr.number}${review ? ' (review thread)' : ''}` : label(issue);
  const why = held();
  if (why) {
    log(`${label(issue)} status reply for comment ${commentId} queued (${why})`);
    return false;
  }
  if (isDry()) {
    log(`dry-run: would answer status comment ${commentId} on ${on}`);
    return true;
  }
  log(`${label(issue)} status reply for comment ${commentId} on ${on}`);
  // Review comments are numbered apart from the conversation's, so their books get their own name.
  const target: Target = { repo: pr?.repo ?? issue.repo, issue: issue.number, issueRepo: issue.repo, pr: pr?.number, ...(review ? { reviewComment: Number(commentId) } : {}) };
  start(statusDir(issue, review ? `review-${commentId}` : commentId), issueDir(issue), `/sloth:status ${issue.number} ${commentId}`, target, path.join(cfg().stateDir, 'status.log'), { model: cfg().models.status });
  return true;
}

/** Tests and the stack session: the review run's own bookkeeping name, for a log line. */
export const approvedName = (pr: PrRef) => runName(approvedRef(pr));
