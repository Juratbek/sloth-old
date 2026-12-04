import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nowSec, setDry } from '../server/runner/log';
import { GRACE, taken } from '../server/runner/run-control';
import { called, resetGh } from './gh-mock';
import { resetSpawn } from './child-process-mock';
import { COLUMNS, card, configure, exists, makeSession, read, readLog, sessionDir, wipe } from './harness';

vi.mock('../server/runner/gh', () => import('./gh-mock'));
vi.mock('node:child_process', () => import('./child-process-mock'));

/**
 * Kills are stubbed out, which also makes every pid read as alive. That a run was ended is read off its
 * pid file, not off the signal: on Windows the tree is taken down by `taskkill`, not `process.kill`.
 */
const stubKill = () => vi.spyOn(process, 'kill').mockImplementation(() => true);
const killed = (kill: ReturnType<typeof stubKill>) => kill.mock.calls.filter(([, sig]) => sig !== 0).map(([pid]) => pid);
const started = () => String(nowSec() - 600);
const stateOf = (n: number) => JSON.parse(read(path.join(sessionDir('issue', n), 'state.json')));

beforeEach(() => {
  configure({ maxActive: 2, maxAlive: 3, maxRetries: 2, budgetMinutes: 60 });
  wipe();
  resetGh();
  resetSpawn();
  setDry(false);
});

describe('taken, on a run that is waiting for an answer', () => {
  it('ends it at once when its card was moved to a column that is not Sloth’s, without a word', async () => {
    const kill = stubKill();
    try {
      // The answer given the short way: the card dragged to Done. The session used to wait `waitHours`
      // for a comment all the same, holding its slot, and the monitor showed Sloth on a finished card.
      const dir = makeSession('issue', 5, { pid: '12345', started: started(), 'state.json': { state: 'waiting', step: 'Q', since: nowSec() - 60 } });
      await taken([card(5, COLUMNS.done.name)]);
      expect(exists(dir, 'pid')).toBe(false);
      expect(stateOf(5)).toMatchObject({ state: 'done' });
      expect(called(/issue comment/)).toHaveLength(0);
      expect(called(/project item-(add|edit)/)).toHaveLength(0);
      // Not a card for trigger 2 to be kept off: it is not in In Progress, and it is not Sloth's.
      expect(exists(dir, 'stopped')).toBe(false);
      const logged = readLog().join('\n');
      expect(logged).toMatch(/#5 stopped: a person took the card — it is in Done, which is not one of Sloth's columns/);
      // It asked its question and got its answer: billed as any run that stopped to ask.
      expect(logged).toMatch(/booked issue-5: .* — billable \(waiting\)/);
    } finally {
      kill.mockRestore();
    }
  });

  it('ends it in a column Sloth has no role for, and under the skip label wherever the card stands', async () => {
    const kill = stubKill();
    try {
      makeSession('issue', 5, { pid: '12345', started: started(), 'state.json': { state: 'waiting', step: 'Q' } });
      makeSession('issue', 6, { pid: '12346', started: started(), 'state.json': { state: 'waiting', step: 'Q' } });
      await taken([card(5, 'Approved'), card(6, COLUMNS.needsHelp.name, { labels: ['Sloth: skip'] })]);
      expect(exists(sessionDir('issue', 5), 'pid')).toBe(false);
      expect(exists(sessionDir('issue', 6), 'pid')).toBe(false);
      expect(readLog().join('\n')).toMatch(/#6 stopped: a person took the card — it is labelled "Sloth: skip"/);
      expect(called(/issue comment/)).toHaveLength(0);
    } finally {
      kill.mockRestore();
    }
  });

  it('takes a parked run whose process is gone off the needs-help list', async () => {
    const dir = makeSession('issue', 7, { pid: '2000000000', 'state.json': { state: 'waiting', step: 'Q' } });
    await taken([card(7, COLUMNS.done.name)]);
    expect(stateOf(7)).toMatchObject({ state: 'done' });
    expect(exists(dir, 'pid')).toBe(false);
    expect(called(/issue comment/)).toHaveLength(0);
    expect(called(/project item-(add|edit)/)).toHaveLength(0);
  });
});

describe('taken, on a run that is working', () => {
  it('notes the card first and ends the run only once it has stood there past the grace', async () => {
    const kill = stubKill();
    try {
      // A session may have moved the card itself, on an order, and be seconds from ending on its own.
      const dir = makeSession('issue', 6, { pid: '12345', started: started(), 'state.json': { state: 'working', step: '3' } });
      const board = [card(6, COLUMNS.done.name)];
      await taken(board);
      expect(exists(dir, 'pid')).toBe(true);
      expect(Number(read(path.join(dir, 'taken')))).toBeGreaterThan(nowSec() - 5);
      await taken(board);
      expect(exists(dir, 'pid')).toBe(true);

      fs.writeFileSync(path.join(dir, 'taken'), String(nowSec() - GRACE - 1));
      await taken(board);
      expect(exists(dir, 'pid')).toBe(false);
      expect(exists(dir, 'taken')).toBe(false);
      expect(called(/issue comment/)).toHaveLength(0);
      expect(called(/project item-(add|edit)/)).toHaveLength(0);
      // A run a person cut short is not billed, like one stopped from the monitor.
      expect(readLog().join('\n')).toMatch(/booked issue-6: .* not billable \(stopped\)/);
    } finally {
      kill.mockRestore();
    }
  });

  it('forgets the sighting when the card is back in one of Sloth’s columns', async () => {
    const kill = stubKill();
    try {
      const dir = makeSession('issue', 6, { pid: '12345', taken: String(nowSec() - GRACE - 1), 'state.json': { state: 'working' } });
      await taken([card(6, COLUMNS.inProgress.name)]);
      expect(exists(dir, 'pid')).toBe(true);
      expect(exists(dir, 'taken')).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });
});

describe('taken, on the runs it leaves alone', () => {
  it('ends nothing on a card in Sloth’s columns, missing from the board, or with no status', async () => {
    const kill = stubKill();
    try {
      for (const n of [1, 2, 3, 4, 5, 6]) makeSession('issue', n, { pid: String(12340 + n), 'state.json': { state: 'waiting', step: 'Q' } });
      // A review's card passes through Done as a matter of course; it is not an issue run and not asked about.
      makeSession('approved', 30, { pid: '12399', issue: '9', 'state.json': { state: 'working' } });
      await taken([
        card(1, COLUMNS.pickup.name),
        card(2, COLUMNS.inProgress.name),
        card(3, COLUMNS.needsHelp.name),
        card(4, COLUMNS.codeReview.name),
        card(5, ''),
        card(9, COLUMNS.done.name),
      ]);
      expect(killed(kill)).toEqual([]);
      for (const n of [1, 2, 3, 4, 5, 6]) expect(exists(sessionDir('issue', n), 'pid')).toBe(true);
      expect(readLog()).toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });

  it('signals nothing and writes nothing on a dry tick', async () => {
    const kill = stubKill();
    try {
      setDry(true);
      const waiting = makeSession('issue', 5, { pid: '12345', 'state.json': { state: 'waiting', step: 'Q' } });
      const working = makeSession('issue', 6, { pid: '12346', stopped: '1', 'state.json': { state: 'working' } });
      await taken([card(5, COLUMNS.done.name), card(6, COLUMNS.done.name)]);
      expect(killed(kill)).toEqual([]);
      expect(exists(waiting, 'pid')).toBe(true);
      expect(exists(working, 'taken')).toBe(false);
      expect(exists(working, 'stopped')).toBe(true);
      expect(readLog().join('\n')).toMatch(/dry-run: would stop issue-5: a person took the card/);
    } finally {
      setDry(false);
      kill.mockRestore();
    }
  });
});

describe('taken, on the mark a monitor Stop left', () => {
  it('keeps it while the card stands in In Progress and lifts it once a person has moved the card on', async () => {
    const dir = makeSession('issue', 8, { stopped: '1', 'state.json': { state: 'done' } });
    await taken([card(8, COLUMNS.inProgress.name)]);
    expect(exists(dir, 'stopped')).toBe(true);
    // Back from a failed review, say, the card is a stranded one again and trigger 2 may have it.
    await taken([card(8, COLUMNS.codeReview.name)]);
    expect(exists(dir, 'stopped')).toBe(false);
  });
});
