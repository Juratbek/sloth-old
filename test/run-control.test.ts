import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cfg } from '../server/config';
import { park, pausedUntil, reap, stop, stopByHand } from '../server/runner/run-control';
import { retryStranded } from '../server/runner/triggers';
import { exitsOf } from '../server/runner/exits';
import { nowSec, setDry } from '../server/runner/log';
import { called, onGh, resetGh } from './gh-mock';
import { resetSpawn } from './child-process-mock';
import { setSnapshot } from '../server/runner/board-snapshot';
import { COLUMNS, alivePid, card, configure, exists, makeSession, read, readLog, ref, runRef, sessionDir, statePath, wipe } from './harness';

vi.mock('../server/runner/gh', () => import('./gh-mock'));
vi.mock('node:child_process', () => import('./child-process-mock'));

/**
 * What `triggers.test.ts` does not already reach through the re-exports: the live-run half of `stop`,
 * the states `reap` deliberately leaves alone, and `pausedUntil` itself. The board-facing behaviour of
 * `park` (blocking in place, the help mentions) is covered there and is not repeated here.
 */

/** Kills are stubbed out so a "live" session can be stopped without taking the test process with it. */
const stubKill = () => vi.spyOn(process, 'kill').mockImplementation(() => true);

/** Well past the budget and the kill grace, on Sloth's own `started` mark. */
const overBudget = () => String(nowSec() - (cfg().budgetMinutes + 20) * 60);

beforeEach(() => {
  configure({ maxActive: 2, maxAlive: 3, maxRetries: 2, budgetMinutes: 60 });
  wipe();
  resetGh();
  resetSpawn();
  setDry(false);
});

describe('stop, on a live issue run', () => {
  it('records how the run was ended, forgets its pid and parks the card with that record', async () => {
    const kill = stubKill();
    try {
      makeSession('issue', 7, {
        pid: '12345',
        'state.json': { state: 'working', step: '4', note: 'writing the tests' },
        'run.log': 'about to open the PR\n',
      });
      onGh(/project item-add/, 'ITEM');

      expect(await stop(runRef('issue', 7), 'stopped from the monitor', 'a human stopped this run.')).toBe(true);

      expect(exists(sessionDir('issue', 7), 'pid')).toBe(false);
      // The run never prints a final report when it is killed, so what it was doing is all there is —
      // recorded, spent on the parking comment below, and forgotten with it.
      expect(exitsOf(sessionDir('issue', 7))).toEqual([]);
      // The whole process group goes, so the run's subagents and servers go with it.
      const signalled = kill.mock.calls.filter(([, sig]) => sig !== 0).map(([pid]) => pid);
      expect(signalled).toContain(12345);
      expect(signalled).toContain(-12345);
      // …and the human gets the reason, the record under it, and the card in needs-help.
      expect(called(/issue comment 7 [\s\S]*a human stopped this run\./)).toHaveLength(1);
      expect(called(/issue comment 7 [\s\S]*stopped by Sloth: stopped from the monitor at step 4 \(writing the tests\)/)).toHaveLength(1);
      expect(called(/item-edit .*opt-help/)).toHaveLength(1);
      expect(readLog().join('\n')).toMatch(/#7 stopped: stopped from the monitor/);
    } finally {
      kill.mockRestore();
    }
  });

  it('signals nothing and touches no card in a dry run', async () => {
    const kill = stubKill();
    try {
      setDry(true);
      makeSession('issue', 7, { pid: '12345', 'state.json': { state: 'working' } });
      expect(await stop(runRef('issue', 7), 'stopped from the monitor', 'why')).toBe(true);
      expect(kill.mock.calls.filter(([, sig]) => sig !== 0)).toHaveLength(0);
      expect(exists(sessionDir('issue', 7), 'pid')).toBe(true);
      expect(called(/issue comment/)).toHaveLength(0);
      expect(readLog().join('\n')).toMatch(/dry-run: would stop issue-7: stopped from the monitor/);
    } finally {
      setDry(false);
      kill.mockRestore();
    }
  });

  it('has nothing to end for a session that was never started', async () => {
    expect(await stop(runRef('issue', 404), 'x', 'y')).toBe(false);
    expect(called(/issue comment/)).toHaveLength(0);
  });
});

describe('stopByHand, the monitor’s Stop', () => {
  it('kills the run and leaves the card and the issue exactly as they are', async () => {
    const kill = stubKill();
    try {
      // The person pressing Stop is looking at the card. It used to be commented on and dragged into
      // needs-help — out of Done, if that is where they had just put it.
      const dir = makeSession('issue', 7, {
        pid: '12345',
        started: String(nowSec() - 600),
        retries: '1',
        'state.json': { state: 'waiting', step: 'Q', note: 'asked what to do' },
        'run.log': 'asked\n',
      });

      expect(await stopByHand(runRef('issue', 7), 'stopped from the monitor')).toBe(true);

      expect(exists(dir, 'pid')).toBe(false);
      expect(called(/issue comment/)).toHaveLength(0);
      expect(called(/project item-(add|edit)/)).toHaveLength(0);
      // Over, not a question still open: it leaves the monitor's needs-help list…
      expect(JSON.parse(read(path.join(dir, 'state.json')))).toMatchObject({ state: 'done', note: 'stopped: stopped from the monitor' });
      // …it is no crash to count or to report, and trigger 2 is kept off the card.
      expect(exists(dir, 'retries')).toBe(false);
      expect(exitsOf(dir)).toEqual([]);
      expect(exists(dir, 'stopped')).toBe(true);
      const logged = readLog().join('\n');
      expect(logged).toMatch(/#7 stopped: stopped from the monitor/);
      expect(logged).toMatch(/booked issue-7: .* not billable \(stopped\)/);
    } finally {
      kill.mockRestore();
    }
  });

  it('leaves the card of a stopped review in Code Review, with no comment', async () => {
    const kill = stubKill();
    try {
      makeSession('approved', 30, { pid: '12345', issue: '12', 'state.json': { state: 'working' } });
      expect(await stopByHand(runRef('approved', 30), 'stopped from the monitor')).toBe(true);
      expect(exists(sessionDir('approved', 30), 'pid')).toBe(false);
      expect(called(/issue comment/)).toHaveLength(0);
      expect(called(/project item-(add|edit)/)).toHaveLength(0);
    } finally {
      kill.mockRestore();
    }
  });

  it('keeps trigger 2 off the card it left in In Progress, until the mark goes', async () => {
    // Out of retries, so what trigger 2 would do with the card is park it — no launch needed to see it act.
    const dir = makeSession('issue', 7, { stopped: '1', retries: '2' });
    const board = [card(7, COLUMNS.inProgress.name)];
    onGh(/project item-add/, 'ITEM');
    await retryStranded(board);
    expect(called(/issue comment 7/)).toHaveLength(0);
    expect(readLog()).toEqual([]);
    // The control: the same card without the mark is a stranded one, and trigger 2 goes for it.
    fs.rmSync(path.join(dir, 'stopped'));
    await retryStranded(board);
    expect(called(/issue comment 7/)).toHaveLength(1);
  });
});

describe('reap, on the runs it leaves alone', () => {
  it('leaves a waiting session past its budget running — it stopped to ask, it is not hung', async () => {
    const kill = stubKill();
    try {
      // A parked session waits `waitHours` for its answer, which is longer than a run's budget: killing
      // it on the budget clock would park every question the moment it was asked.
      makeSession('issue', 5, { pid: '12345', started: overBudget(), 'state.json': { state: 'waiting', step: 'Q', since: nowSec() } });
      makeSession('issue', 6, { pid: '12346', started: overBudget(), 'state.json': { state: 'done', since: nowSec() } });
      await reap();
      const logged = readLog().join('\n');
      expect(logged).not.toMatch(/#5 stopped/);
      expect(logged).not.toMatch(/#6 stopped/);
      expect(exists(sessionDir('issue', 5), 'pid')).toBe(true);
      expect(exists(sessionDir('issue', 6), 'pid')).toBe(true);
      expect(called(/issue comment/)).toHaveLength(0);
    } finally {
      kill.mockRestore();
    }
  });

  it('leaves the app of a dead run that got as far as a preview state alone', async () => {
    // `preview.json` is the session's hand-over and `preview-state.json` the server's record of the
    // tunnel it opened for it: either one means the app is up on purpose and `previews` owns it now.
    makeSession('issue', 1, { pid: '2000000000', 'state.json': { state: 'working' }, 'run.log': 'died\n', 'demo.db': 'sloth_1\n', 'preview-state.json': { url: 'https://x.trycloudflare.com' } });
    await reap();
    expect(exists(sessionDir('issue', 1), 'demo.db')).toBe(true);
    expect(called(/dropdb/)).toHaveLength(0);
  });

  it('still kills a run held open by a wait its own state says nothing about', async () => {
    const kill = stubKill();
    try {
      // With an open wait counted toward the deadline, `now` cancelled on both sides and the condition
      // reduced to a constant: once the wait file existed the run could never be killed. A hung session
      // whose card a human dragged into needs-help — or one whose move to In Progress failed — held its
      // slot for ever, with no `stopped` event, no ledger line and nothing to prune it.
      // Past its budget *and* past the longest a question may honestly stand: `waitHours` is the cap on
      // what an open wait may move the deadline out by, so the run is not held open by it for ever.
      const over = (cfg().budgetMinutes + cfg().waitHours * 60 + 20) * 60;
      makeSession('issue', 8, {
        pid: '12345',
        started: String(nowSec() - over),
        // The wait opened ten minutes after the launch and was never closed: the run says it is working.
        waiting: String(nowSec() - over + 600),
        'state.json': { state: 'working', step: '3' },
        'run.log': 'still going\n',
      });
      setSnapshot([card(8, COLUMNS.needsHelp.name)]);
      onGh(/project item-add/, 'ITEM');
      await reap();
      expect(readLog().join('\n')).toMatch(/#8 stopped: hung past the budget/);
      expect(exists(sessionDir('issue', 8), 'pid')).toBe(false);
    } finally {
      setSnapshot([]);
      kill.mockRestore();
    }
  });

  it('kills a run stopped for the machine past its own budget, so its slot comes back', async () => {
    const kill = stubKill();
    try {
      // The pause term cancelled `now` on both sides of the kill condition exactly as the wait did, and
      // unlike the wait it had no ceiling at all: sustained load that is not Sloth's kept a run stopped for
      // ever, holding its worktree slot with no `stopped` event and no ledger line. A run may be stopped
      // for as long as it was given to work in, and no longer.
      const now = nowSec();
      const over = (cfg().budgetMinutes * 2 + 20) * 60;
      makeSession('issue', 14, {
        pid: '12345',
        started: String(now - over),
        paused: JSON.stringify({ since: now - over + 600, reason: 'machine busy' }),
        'state.json': { state: 'working', step: '3' },
        'run.log': 'stopped\n',
      });
      onGh(/project item-add/, 'ITEM');
      await reap();
      expect(readLog().join('\n')).toMatch(/#14 stopped: hung past the budget/);
      expect(exists(sessionDir('issue', 14), 'pid')).toBe(false);
      // What the client is billed still leaves the whole pause out — only the deadline is capped.
      expect(readLog().join('\n')).toMatch(/booked issue-14: .* not billable \(budget\)/);
    } finally {
      kill.mockRestore();
    }
  });

  it('leaves a run that has just been answered alone, while the board it is judged by still says parked', async () => {
    const kill = stubKill();
    try {
      // A wait is closed by the *board*, and the board is the previous tick's read: for the minutes between
      // a session being answered and the next read, the run says `working` with its wait still open. The
      // wait it really served has to count toward the deadline in that window, or the run is killed minutes
      // after it thanked the developer and carried on — which is what `waiting.ts` exists to prevent.
      const now = nowSec();
      makeSession('issue', 12, {
        pid: '12345',
        started: String(now - 100 * 60),
        waiting: String(now - 90 * 60),
        'state.json': { state: 'working', step: '4', since: now - 120 },
        'run.log': 'thanks — continuing\n',
      });
      setSnapshot([card(12, COLUMNS.needsHelp.name)]);
      await reap();
      expect(readLog().join('\n')).not.toMatch(/#12 stopped/);
      expect(exists(sessionDir('issue', 12), 'pid')).toBe(true);
    } finally {
      setSnapshot([]);
      kill.mockRestore();
    }
  });

  it('skips a session directory with no pid file at all', async () => {
    makeSession('issue', 2, { 'state.json': { state: 'working' }, 'run.log': 'nothing here\n' });
    await reap();
    expect(exitsOf(sessionDir('issue', 2))).toEqual([]);
    expect(readLog()).toEqual([]);
  });
});

describe('stop, on a pid that is not this run’s any more', () => {
  it('ends a run whose pid file predates the boot instead of killing whatever holds that number now', async () => {
    const kill = stubKill();
    try {
      // `reap` has always read a pre-boot pid file as a dead run, but it only runs on a tick, and the Stop
      // button is reachable while the tick chain has not started — a failed state claim, a config that is
      // not configured yet — and in the seconds before the first tick. `killTree` signals a whole group.
      const dir = makeSession('issue', 3, { pid: alivePid(), 'state.json': { state: 'working' } });
      const old = new Date(Date.now() - 400 * 24 * 3600 * 1000);
      fs.utimesSync(path.join(dir, 'pid'), old, old);
      expect(await stop(runRef('issue', 3), 'stopped from the monitor', 'a human stopped this run.')).toBe(false);
      expect(kill.mock.calls.filter(([, sig]) => sig !== 0)).toHaveLength(0);
      expect(called(/issue comment/)).toHaveLength(0);
    } finally {
      kill.mockRestore();
    }
  });
});

describe('pausedUntil', () => {
  it('is zero until a usage limit pauses the watcher, and the deadline after one', async () => {
    expect(pausedUntil()).toBe(0);
    makeSession('issue', 1, { pid: '2000000000', 'run.log': 'Claude AI usage limit reached|123\n' });
    await reap();
    expect(pausedUntil()).toBe(Number(read(statePath('paused_until'))));
    expect(pausedUntil()).toBeGreaterThan(nowSec() + 29 * 60);
    // Which signal said so is in the line: this run had only its log's prose to go on.
    expect(readLog().join('\n')).toMatch(/issue-1 stopped on a usage limit \(matched log text\)/);
  });

  it('says when it was the transcript, not the prose, that named the limit', async () => {
    // The structured signal: the API's own error entry at the end of the run's transcript, where the
    // limit is a `type` and not a sentence — the phrasings the CLI prints are Anthropic's to change.
    const id = 'sess-limit';
    makeSession('issue', 2, { pid: '2000000000', session_id: id, 'run.log': 'the tests pass\n' });
    fs.mkdirSync(cfg().transcriptsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfg().transcriptsDir, `${id}.jsonl`),
      JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error: {"type":"error","error":{"type":"rate_limit_error"}}' }] } }) + '\n',
    );
    await reap();
    expect(pausedUntil()).toBeGreaterThan(nowSec() + 29 * 60);
    expect(readLog().join('\n')).toMatch(/issue-2 stopped on a usage limit \(structured\)/);
  });

  it('reads zero back from an unreadable file rather than a NaN nothing compares against', () => {
    fs.mkdirSync(cfg().stateDir, { recursive: true });
    fs.writeFileSync(path.join(cfg().stateDir, 'paused_until'), 'soon');
    expect(pausedUntil()).toBe(0);
  });
});

describe('park', () => {
  it('forgets the record of the runs once it has been posted, so the next park starts clean', async () => {
    makeSession('issue', 9, { 'exits.json': JSON.stringify([{ at: nowSec(), how: 'the session ended on its own', tail: 'out of time' }]), retries: '2' });
    onGh(/project item-add/, 'ITEM');
    await park(ref(9), 'it broke.', 'the details');
    expect(exists(sessionDir('issue', 9), 'exits.json')).toBe(false);
    expect(exists(sessionDir('issue', 9), 'retries')).toBe(false);
    expect(called(/issue comment 9 [\s\S]*it broke\.[\s\S]*the details/)).toHaveLength(1);
    expect(exists(sessionDir('issue', 9), 'blocked')).toBe(false);
  });
});
