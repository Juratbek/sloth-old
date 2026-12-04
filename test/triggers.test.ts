import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cfg } from '../server/config';
import { nowSec, setDry } from '../server/runner/log';
import { park, pickup, reap, retryStranded, reviews, stop } from '../server/runner/triggers';
import { exitsOf } from '../server/runner/exits';
import { qaVerdicts } from '../server/runner/qa';
import { sampleMachine, setReaders } from '../server/runner/machine';
import { resetSpawn, spawned } from './child-process-mock';
import { called, fail, onGh, resetGh } from './gh-mock';
import { bootedAt } from '../server/runner/session-dirs';
import { COLUMNS, alivePid, calmMachine, card, configure, exists, makeSession, read, readLog, ref, runRef, runnerRoot, sessionDir, statePath, wipe } from './harness';

vi.mock('../server/runner/gh', () => import('./gh-mock'));
vi.mock('node:child_process', () => import('./child-process-mock'));

const wired = (prs: Record<number, { pr: number; sha: string; head: string; draft?: boolean; approved?: boolean; checks?: string; mergeable?: string; verdict?: 'passed' | 'failed' }[]>) =>
  onGh(/api graphql .*closedByPullRequestsReferences/, {
    data: {
      repository: Object.fromEntries(
        Object.entries(prs).map(([issue, list]) => [
          `i${issue}`,
          {
            closedByPullRequestsReferences: {
              nodes: list.map((p) => ({
                number: p.pr,
                state: 'OPEN',
                isDraft: !!p.draft,
                headRefOid: p.sha,
                headRefName: p.head,
                mergeable: p.mergeable ?? 'MERGEABLE',
                reviewDecision: p.approved ? 'APPROVED' : null,
                ...(p.checks ? { commits: { nodes: [{ commit: { statusCheckRollup: { state: p.checks } } }] } } : {}),
                // What `/sloth:review … final` posted on this head, as the server reads it off the PR.
                ...(p.verdict ? { reviews: { nodes: [{ body: `**Sloth:**\nReview: **${p.verdict}** — 8/10.`, commit: { oid: p.sha } }] } } : {}),
              })),
            },
          },
        ]),
      ),
    },
  });

const launches = () => spawned.map((s) => s.args[1]);

beforeEach(() => {
  configure({ maxActive: 2, maxAlive: 3, maxRetries: 2, budgetMinutes: 60 });
  wipe();
  resetGh();
  resetSpawn();
  setDry(false);
});

describe('pickup (trigger 1)', () => {
  it('launches the watched column in board order, assigned or not, and moves the cards to In Progress', async () => {
    onGh(/project item-add/, 'ITEM');
    makeSession('issue', 5, { retries: '1', 'exits.json': [{ at: 1, how: 'x', tail: '' }] });
    // A closed issue whose card was left in the column is not work: it used to be picked up like any
    // other, spending a slot and an hour of billable session time on a duplicate somebody had closed.
    await pickup([card(5, 'Todo'), card(6, 'Todo', { labels: ['Sloth: skip'] }), card(7, 'Backlog'), card(8, 'Todo', { assignees: ['bob'] }), card(9, 'Todo', { closed: true })]);
    expect(launches()).toEqual(['/sloth:implement 5', '/sloth:implement 8']);
    // A fresh pickup starts the count over: no retries, no record of old runs; the log opens with a run header.
    expect(exists(sessionDir('issue', 5), 'retries')).toBe(false);
    expect(exists(sessionDir('issue', 5), 'exits.json')).toBe(false);
    expect(read(path.join(sessionDir('issue', 5), 'run.log'))).toMatch(/^=== sloth run .* · fable ===\n$/);
    expect(called(/item-edit .*opt-wip/)).toHaveLength(2);
    expect(spawned[0].options.env.SLOTH_ISSUE).toBe('5');
    expect(spawned[0].options.env.SLOTH_COL_CODE_REVIEW_ID).toBe(COLUMNS.codeReview.id);
    // The default: an orchestrator on Fable, the implementor subagent on Opus.
    expect(spawned[0].args).toContain('fable');
    expect(spawned[0].options.env.SLOTH_ORCHESTRATOR).toBe('1');
    expect(spawned[0].options.env.SLOTH_IMPLEMENTOR_MODEL).toBe('opus');
  });
  it('runs one plain session on the implement model with the orchestrator off', async () => {
    configure({ orchestrator: false });
    onGh(/project item-add/, 'ITEM');
    await pickup([card(5, 'Todo')]);
    const [s] = spawned;
    expect(s.args[s.args.indexOf('--model') + 1]).toBe('opus');
    expect(s.options.env.SLOTH_ORCHESTRATOR).toBe('0');
  });
  it('holds a family to the configured version: the alias goes to Claude Code as it is, the version beside it', async () => {
    configure({ modelVersions: { fable: 'claude-fable-5-1', opus: 'claude-opus-5' } });
    onGh(/project item-add/, 'ITEM');
    await pickup([card(5, 'Todo')]);
    const [s] = spawned;
    expect(s.args[s.args.indexOf('--model') + 1]).toBe('fable');
    expect(s.options.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('claude-fable-5-1');
    // The implementor subagent is asked for as `opus` — the only way a subagent can be — and runs as Opus 5.
    expect(s.options.env.SLOTH_IMPLEMENTOR_MODEL).toBe('opus');
    expect(s.options.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-5');
    expect(read(path.join(sessionDir('issue', 5), 'run.log'))).toMatch(/ · fable \(claude-fable-5-1\) ===\n$/);
  });
  it('starts an orchestrator on its own model and names the implementor model', async () => {
    configure({ orchestrator: true, models: { orchestrator: 'fable', implement: 'sonnet' } });
    onGh(/project item-add/, 'ITEM');
    await pickup([card(5, 'Todo')]);
    const [s] = spawned;
    expect(s.args[s.args.indexOf('--model') + 1]).toBe('fable');
    expect(s.options.env.SLOTH_ORCHESTRATOR).toBe('1');
    expect(s.options.env.SLOTH_IMPLEMENTOR_MODEL).toBe('sonnet');
    expect(s.options.env.SLOTH_MODEL).toBe('fable');
    expect(exists(sessionDir('issue', 5), 'pid')).toBe(true);
    expect(exists(sessionDir('issue', 5), 'session_id')).toBe(true);
  });
  it('takes the highest priority first, unprioritised cards last', async () => {
    await pickup([card(5, 'Todo'), card(6, 'Todo', { priority: 2 }), card(7, 'Todo', { priority: 0 })]);
    expect(launches()).toEqual(['/sloth:implement 7', '/sloth:implement 6', '/sloth:implement 5']);
  });
  it('stops at the session caps and skips a card whose session is alive', async () => {
    makeSession('issue', 1, { pid: alivePid(), 'state.json': { state: 'working' } });
    makeSession('issue', 2, { pid: alivePid(), 'state.json': { state: 'working' } });
    await pickup([card(1, 'Todo'), card(3, 'Todo')]);
    expect(launches()).toEqual([]);
    expect(readLog().at(-1)).toMatch(/#3 queued \(slots full\)/);
  });
  it('a waiting session counts against maxAlive only', async () => {
    makeSession('issue', 1, { pid: alivePid(), 'state.json': { state: 'waiting' } });
    await pickup([card(3, 'Todo')]);
    expect(launches()).toEqual(['/sloth:implement 3']);
  });
  it('resets the retry counter and clears the previous run', async () => {
    makeSession('issue', 3, { retries: '2', blocked: '1', 'state.json': { state: 'done' }, 'inbox/1.md': 'old', 'handoff.md': 'next: old note' });
    await pickup([card(3, 'Todo')]);
    expect(exists(sessionDir('issue', 3), 'retries')).toBe(false);
    expect(exists(sessionDir('issue', 3), 'blocked')).toBe(false);
    expect(exists(sessionDir('issue', 3), 'inbox', '1.md')).toBe(false);
    // A pickup is a start-over: the dead run's handoff note must not steer the fresh session.
    expect(exists(sessionDir('issue', 3), 'handoff.md')).toBe(false);
  });
  it('launches nothing while the runner checkout is not there yet — a comment\'s order comes this way too', async () => {
    fs.rmSync(path.join(runnerRoot(), '.git'), { recursive: true, force: true });
    await pickup([card(5, 'Todo')]);
    expect(launches()).toEqual([]);
    expect(readLog().join('\n')).toContain(`#5 queued (no checkout of acme/widgets at ${runnerRoot()} yet)`);
  });

  it('only logs in a dry run', async () => {
    setDry(true);
    await pickup([card(3, 'Todo')]);
    expect(launches()).toEqual([]);
    expect(called(/project/)).toHaveLength(0);
    expect(readLog().at(-1)).toMatch(/dry-run: would launch #3/);
  });
});

describe('retryStranded (trigger 2)', () => {
  it('relaunches an In Progress card with no live session and counts the retry', async () => {
    makeSession('issue', 4, { 'handoff.md': 'next: fix the failing check' });
    await retryStranded([card(4, 'In Progress')]);
    expect(launches()).toEqual(['/sloth:implement 4']);
    expect(read(path.join(sessionDir('issue', 4), 'retries'))).toBe('1');
    // The relaunch keeps the dead run's handoff note — it is how the new run continues instead of re-deriving.
    expect(read(path.join(sessionDir('issue', 4), 'handoff.md'))).toBe('next: fix the failing check');
  });
  it('parks the card after maxRetries relaunches in a row', async () => {
    makeSession('issue', 4, { retries: '2' });
    await retryStranded([card(4, 'In Progress')]);
    expect(launches()).toEqual([]);
    expect(called(/issue comment 4 .*stopped without finishing 2 times/)).toHaveLength(1);
    expect(called(/item-edit .*opt-help/)).toHaveLength(1);
    expect(exists(sessionDir('issue', 4), 'retries')).toBe(false);
  });
  it('leaves a blocked card alone', async () => {
    makeSession('issue', 4, { blocked: '1' });
    await retryStranded([card(4, 'In Progress')]);
    expect(launches()).toEqual([]);
  });
  it('tells the human how every run ended when it parks, then forgets the record', async () => {
    const exits = [
      { at: 1_000_000, how: 'the session ended on its own', step: '4', note: 'running the tester', tail: 'Out of time.\nDone: the API. Left: the UI.' },
      { at: 1_003_600, how: 'the session ended on its own', step: '2', note: 'reading the issue', tail: '' },
    ];
    makeSession('issue', 4, { retries: '2', 'exits.json': exits });
    await retryStranded([card(4, 'In Progress')]);
    const [c] = called(/issue comment 4 /);
    expect(c.line).toMatch(/stopped without finishing 2 times/);
    expect(c.line).toContain('Run 1 of 2 — the session ended on its own at step 4 (running the tester), 1970-01-12 13:46 UTC');
    expect(c.line).toContain('Done: the API. Left: the UI.');
    expect(c.line).toContain('Run 2 of 2 — the session ended on its own at step 2 (reading the issue)');
    expect(c.line).toContain('printed nothing');
    expect(exists(sessionDir('issue', 4), 'exits.json')).toBe(false);
  });
  it('counts the recorded runs when they outnumber the relaunches', async () => {
    makeSession('issue', 4, { retries: '2', 'exits.json': [{ at: 1, how: 'x', tail: '' }, { at: 2, how: 'x', tail: '' }, { at: 3, how: 'x', tail: '' }] });
    await retryStranded([card(4, 'In Progress')]);
    expect(called(/issue comment 4 .*stopped without finishing 3 times/)).toHaveLength(1);
  });
});

describe('qaVerdicts (handoff)', () => {
  it('a failed verdict clears the issue run leftovers, the handoff note among them', async () => {
    onGh(/project item-add/, 'ITEM');
    makeSession('qa', 7, { verdict: 'failed', sha: 'abcdef1' });
    makeSession('issue', 7, { retries: '1', blocked: '1', 'handoff.md': 'next: stale note' });
    await qaVerdicts();
    expect(called(/item-edit .*opt-wip/)).toHaveLength(1);
    expect(exists(sessionDir('issue', 7), 'retries')).toBe(false);
    expect(exists(sessionDir('issue', 7), 'blocked')).toBe(false);
    // The fresh implement run works from the QA findings on the issue, not the dead run's note.
    expect(exists(sessionDir('issue', 7), 'handoff.md')).toBe(false);
    expect(exists(sessionDir('qa', 7), 'handled')).toBe(true);
  });
});

describe('park', () => {
  it('blocks in place when no needs-help column is configured', async () => {
    configure({ statusField: { id: 'PVTSSF_1', columns: { ...COLUMNS, needsHelp: { id: '', name: '' } } } });
    await park(ref(9), 'it broke.');
    expect(called(/item-edit/)).toHaveLength(0);
    expect(exists(sessionDir('issue', 9), 'blocked')).toBe(true);
  });
  it('parks in place when the card cannot be moved, keeping the count so nothing relaunches it', async () => {
    makeSession('issue', 9, { retries: '2' });
    onGh(/project item-add/, 'ITEM');
    onGh(/project item-edit/, fail('HTTP 502'));
    await park(ref(9), 'it broke.');
    // Left in In Progress with the count cleared, trigger 2 picks it straight back up and parks it again
    // `maxRetries` later — the same comment over and over, and nothing escalating.
    expect(exists(sessionDir('issue', 9), 'blocked')).toBe(true);
    expect(readLog().join('\n')).toMatch(/#9 parked in place \(the card could not be moved\)/);
    await retryStranded([card(9, 'In Progress')]);
    expect(launches()).toEqual([]);
  });
  it('mentions the help logins', async () => {
    configure({ helpLogins: ['dana'] });
    await park(ref(9), 'it broke.');
    expect(called(/issue comment 9 [\s\S]*cc @dana$/)).toHaveLength(1);
  });
});

describe('reviews (trigger 4)', () => {
  it("reviews every Code Review card's PR once per head — Sloth's own, a human's, skipped, GitHub-approved or a draft — on the final model", async () => {
    wired({
      1: [{ pr: 10, sha: 'aaa', head: 'sloth/issue-1-fix' }],
      2: [{ pr: 11, sha: 'bbb', head: 'feature/x', approved: true }],
      3: [{ pr: 12, sha: 'ccc', head: 'sloth/issue-3-y' }],
      4: [{ pr: 13, sha: 'ddd', head: 'wip', draft: true }],
    });
    const board = [card(1, 'Code Review'), card(2, 'Code Review'), card(3, 'Code Review', { labels: ['Sloth: skip'] }), card(4, 'Code Review')];
    // Four reviews in the one tick: the per-tick cap is `maxActive`, and this test is about the heads.
    configure({ maxActive: 4 });
    // A leftover final state from the previous head's run must not follow the new run into `reap`.
    makeSession('approved', 10, { 'state.json': { state: 'done' } });
    await reviews(board);
    expect(launches()).toEqual(['/sloth:review 10 final', '/sloth:review 11 final', '/sloth:review 12 final', '/sloth:review 13 final']);
    expect(spawned[0].options.env.SLOTH_PR).toBe('10');
    expect(spawned[0].args).toContain('fable');
    expect(read(path.join(sessionDir('approved', 10), 'issue'))).toBe('1');
    expect(exists(sessionDir('approved', 10), 'state.json')).toBe(false);
    expect(exists(statePath('approved', '10-aaa'))).toBe(true);
    expect(called(/item-edit/)).toHaveLength(0);
    resetSpawn();
    await reviews(board);
    expect(launches()).toEqual([]);
  });
  it('starts at most maxActive reviews in a tick, marks none of the rest, and takes them next tick', async () => {
    configure({ maxActive: 2 });
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'a' }], 2: [{ pr: 11, sha: 'bbb', head: 'b' }], 3: [{ pr: 12, sha: 'ccc', head: 'c' }] });
    const board = [card(1, 'Code Review'), card(2, 'Code Review'), card(3, 'Code Review')];
    await reviews(board);
    expect(launches()).toEqual(['/sloth:review 10 final', '/sloth:review 11 final']);
    // The one that waited kept its turn: no marker, so the next tick — on a fresh machine reading — takes it.
    expect(exists(statePath('approved', '12-ccc'))).toBe(false);
    expect(readLog().at(-1)).toMatch(/review PR #12 waits for the next tick \(2 reviews started in this one\)/);
    resetSpawn();
    await reviews(board);
    expect(launches()).toEqual(['/sloth:review 12 final']);
    expect(exists(statePath('approved', '12-ccc'))).toBe(true);
  });
  it('starts with every slot taken — the caps hold the builds, not the review — but not on a loaded machine', async () => {
    for (const n of [1, 2, 3]) makeSession('issue', n, { pid: alivePid() });
    wired({ 5: [{ pr: 10, sha: 'aaa', head: 'x' }] });
    await reviews([card(5, 'Code Review')]);
    expect(launches()).toEqual(['/sloth:review 10 final']);
    expect(exists(statePath('approved', '10-aaa'))).toBe(true);
    // The three builds are still alive, so a pickup keeps waiting where the review did not.
    resetSpawn();
    await pickup([card(6, 'Todo')]);
    expect(launches()).toEqual([]);
    expect(readLog().at(-1)).toMatch(/#6 queued \(slots full\)/);
    setReaders({ memoryFree: () => 7, cpuTimes: () => ({ idle: 0, total: 0 }), diskTimes: () => ({ busy: {}, total: 0 }), windowMs: 0 });
    await sampleMachine();
    resetGh();
    wired({ 7: [{ pr: 11, sha: 'bbb', head: 'y' }] });
    await reviews([card(7, 'Code Review')]);
    expect(launches()).toEqual([]);
    expect(exists(statePath('approved', '11-bbb'))).toBe(false);
    expect(readLog().at(-1)).toMatch(/review PR #11 queued \(machine busy: 7% memory free, under 10%\)/);
    calmMachine();
    await sampleMachine();
  });
  it('runs on models.final, and marks nothing in a dry run', async () => {
    configure({ models: { final: 'sonnet' } });
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'feature/x' }] });
    setDry(true);
    await reviews([card(1, 'Code Review')]);
    expect(exists(statePath('approved', '10-aaa'))).toBe(false);
    expect(readLog().at(-1)).toMatch(/dry-run: would review PR #10 \(issue #1\) on sonnet/);
  });
  it('waits out a pending check, leaves a red one of its own to trigger 7, and reviews a human’s red PR as it stands', async () => {
    wired({
      1: [{ pr: 10, sha: 'aaa', head: 'x', checks: 'PENDING' }],
      2: [{ pr: 11, sha: 'bbb', head: 'sloth/issue-2-fix', checks: 'FAILURE' }],
      3: [{ pr: 12, sha: 'ccc', head: 'y', checks: 'FAILURE' }],
    });
    await reviews([card(1, 'Code Review'), card(2, 'Code Review'), card(3, 'Code Review')]);
    // Nobody but Sloth fixes a human's PR, so leaving it here left the card unreviewed, unmoved and unlogged.
    expect(launches()).toEqual(['/sloth:review 12 final']);
    expect(exists(statePath('approved', '10-aaa'))).toBe(false);
    expect(exists(statePath('approved', '11-bbb'))).toBe(false);
    expect(exists(statePath('approved', '12-ccc'))).toBe(true);
    expect(readLog().join('\n')).toMatch(/review PR #10 waits for its checks/);
    expect(readLog().join('\n')).toMatch(/review PR #12: its checks fail, and it is not Sloth's branch to fix/);
  });
  it('never touches a card outside Code Review — in Done or in a column people run by hand — whatever is on its branch', async () => {
    // A card a person dragged to Approved or Done with a head Sloth never reviewed used to be taken back
    // to Code Review, reviewed and moved again. Those columns are people's: nothing is read off the card,
    // no label changes, nothing moves and no review starts.
    fs.mkdirSync(statePath('approved'), { recursive: true });
    fs.writeFileSync(statePath('approved', '10-old'), '');
    wired({
      1: [{ pr: 10, sha: 'new', head: 'x' }],
      2: [{ pr: 11, sha: 'bbb', head: 'sloth/issue-2-x' }],
      3: [{ pr: 12, sha: 'ccc', head: 'y', verdict: 'failed' }],
    });
    await reviews([card(1, 'Approved', { labels: ['Fable: approved'] }), card(2, 'Done', { labels: ['Fable: approved'] }), card(3, 'Done')]);
    expect(launches()).toEqual([]);
    expect(called(/graphql|item-add|item-edit|issue edit/)).toHaveLength(0);
    expect(readLog().join('\n')).not.toMatch(/back to Code Review/);
  });
  it('reviews a card a person put back in Code Review, and only then', async () => {
    wired({ 1: [{ pr: 10, sha: 'new', head: 'x' }] });
    await reviews([card(1, 'Done', { labels: ['Fable: approved'] })]);
    expect(launches()).toEqual([]);
    await reviews([card(1, 'Code Review', { labels: ['Fable: approved'] })]);
    expect(launches()).toEqual(['/sloth:review 10 final']);
    // The label is the review's to set by its verdict; the server moves and unlabels nothing ahead of it.
    expect(called(/item-edit|issue edit/)).toHaveLength(0);
  });
  it('counts the reviews of one head that died without a verdict, and gives the head up after maxRetries', async () => {
    configure({ maxRetries: 2 });
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'x' }] });
    const board = [card(1, 'Code Review')];
    // Each round is a review that died: `reap` clears the head's marker, so the trigger comes straight back.
    for (const round of [1, 2, 3]) {
      resetSpawn();
      await reviews(board);
      expect(launches()).toEqual(['/sloth:review 10 final']);
      expect(read(path.join(sessionDir('approved', 10), 'retries'))).toBe(String(round));
      fs.rmSync(statePath('approved', '10-aaa'), { force: true });
    }
    resetSpawn();
    await reviews(board);
    expect(launches()).toEqual([]);
    expect(exists(statePath('approved', '10-aaa'))).toBe(true);
    expect(readLog().join('\n')).toMatch(/review PR #10 given up: it ended without a verdict 3 times on aaa/);
    expect(called(/item-edit .*opt-help/)).toHaveLength(1);
  });

  it('starts the count over when the PR is pushed to — a new head is a new review', async () => {
    configure({ maxRetries: 2 });
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'x' }] });
    await reviews([card(1, 'Code Review')]);
    expect(read(path.join(sessionDir('approved', 10), 'retries'))).toBe('1');
    resetGh();
    resetSpawn();
    wired({ 1: [{ pr: 10, sha: 'bbb', head: 'x' }] });
    await reviews([card(1, 'Code Review')]);
    expect(launches()).toEqual(['/sloth:review 10 final']);
    expect(read(path.join(sessionDir('approved', 10), 'retries'))).toBe('1');
  });

  it('waits for the session that wrote the PR to end before reviewing its Code Review card', async () => {
    // The card was handed over a moment ago and the session is in its last steps: a review started now
    // could reject the PR and move the card while the session, never having seen the verdict, writes
    // Code Review back over it — one owner per card, so the review goes next tick.
    makeSession('issue', 1, { pid: alivePid() });
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'sloth/issue-1-x' }] });
    const board = [card(1, 'Code Review')];
    await reviews(board);
    expect(launches()).toEqual([]);
    expect(exists(statePath('approved', '10-aaa'))).toBe(false);
    expect(readLog().at(-1)).toMatch(/review PR #10 waits: the session on #1 is still running/);
    fs.rmSync(path.join(sessionDir('issue', 1), 'pid'));
    await reviews(board);
    expect(launches()).toEqual(['/sloth:review 10 final']);
  });
  it('puts a Code Review card whose head already has a verdict where the verdict says, when nobody is on it', async () => {
    fs.mkdirSync(statePath('approved'), { recursive: true });
    for (const m of ['10-aaa', '11-bbb', '12-ccc', '13-ddd', '14-eee']) fs.writeFileSync(statePath('approved', m), '');
    makeSession('issue', 3, { pid: alivePid() });
    onGh(/project item-add/, 'ITEM');
    wired({
      1: [{ pr: 10, sha: 'aaa', head: 'x', verdict: 'failed' }],
      2: [{ pr: 11, sha: 'bbb', head: 'y', verdict: 'passed' }],
      3: [{ pr: 12, sha: 'ccc', head: 'sloth/issue-3-z', verdict: 'failed' }],
      4: [{ pr: 13, sha: 'ddd', head: 'w' }],
      5: [{ pr: 14, sha: 'eee', head: 'v', verdict: 'failed' }],
    });
    // 1: rejected, overwritten back to Code Review — the race — goes to In Progress; 2: passed but never
    // moved — goes on to Done with the label; 3: a session is on it, which moves the card itself; 4: no
    // verdict on the head, nothing to say; 5: a card in Done is a person's now, whatever its verdict says.
    const board = [card(1, 'Code Review'), card(2, 'Code Review'), card(3, 'Code Review'), card(4, 'Code Review'), card(5, 'Done', { labels: ['Fable: approved'] })];
    await reviews(board);
    expect(launches()).toEqual([]);
    expect(called(/item-edit/).map((c) => c.line.match(/--single-select-option-id (\S+)/)![1])).toEqual(['opt-wip', 'opt-done']);
    expect(called(/issue edit 2 .*--add-label Fable: approved/)).toHaveLength(1);
    expect(called(/issue edit 1 /)).toHaveLength(0);
    expect(readLog().join('\n')).toMatch(/#1 to In Progress: the review of PR #10 head aaa failed, and the card was left in Code Review/);
    expect(readLog().join('\n')).toMatch(/#2 to Done: the review of PR #11 head bbb passed, and the card was left in Code Review/);
  });
  it('heals nothing in a dry run beyond the log, and leaves a passed card in Code Review without a Done column', async () => {
    fs.mkdirSync(statePath('approved'), { recursive: true });
    fs.writeFileSync(statePath('approved', '10-aaa'), '');
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'x', verdict: 'passed' }] });
    configure({ statusField: { id: 'PVTSSF_1', columns: { ...COLUMNS, done: { id: '', name: '' } } } });
    await reviews([card(1, 'Code Review')]);
    expect(called(/item-edit|issue edit/)).toHaveLength(0);
    configure({});
    resetGh();
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'x', verdict: 'passed' }] });
    setDry(true);
    await reviews([card(1, 'Code Review')]);
    expect(called(/item-edit|issue edit/)).toHaveLength(0);
    expect(readLog().at(-1)).toMatch(/dry-run: would move #1 to opt-done/);
  });

  it('waits for a conflicting head of its own to be resolved when resolveConflicts is on — not a human\'s, a skipped card\'s, or one already tried', async () => {
    configure({ resolveConflicts: true, maxActive: 4 });
    fs.mkdirSync(statePath('conflicts'), { recursive: true });
    fs.writeFileSync(statePath('conflicts', '13-ddd'), '');
    wired({
      1: [{ pr: 10, sha: 'aaa', head: 'sloth/issue-1-x', mergeable: 'CONFLICTING' }],
      2: [{ pr: 11, sha: 'bbb', head: 'feature/x', mergeable: 'CONFLICTING' }],
      3: [{ pr: 12, sha: 'ccc', head: 'sloth/issue-3-x', mergeable: 'CONFLICTING' }],
      4: [{ pr: 13, sha: 'ddd', head: 'sloth/issue-4-x', mergeable: 'CONFLICTING' }],
    });
    await reviews([card(1, 'Code Review'), card(2, 'Code Review'), card(3, 'Code Review', { labels: ['Sloth: skip'] }), card(4, 'Code Review')]);
    expect(launches()).toEqual(['/sloth:review 11 final', '/sloth:review 12 final', '/sloth:review 13 final']);
    expect(exists(statePath('approved', '10-aaa'))).toBe(false);
    expect(readLog().some((l) => /review PR #10 waits: head aaa conflicts with its base/.test(l))).toBe(true);
    // The setting off, a conflicting head is reviewed as it is.
    configure({ resolveConflicts: false, maxActive: 4 });
    resetSpawn();
    await reviews([card(1, 'Code Review')]);
    expect(launches()).toEqual(['/sloth:review 10 final']);
  });

  it('still reviews Code Review without a Done column, and tells the session where a pass goes when there is one', async () => {
    configure({ statusField: { id: 'PVTSSF_1', columns: { ...COLUMNS, done: { id: '', name: '' } } } });
    wired({ 1: [{ pr: 10, sha: 'aaa', head: 'x' }] });
    await reviews([card(1, 'Code Review'), card(2, 'Approved')]);
    expect(launches()).toEqual(['/sloth:review 10 final']);
    expect(spawned[0].options.env.SLOTH_COL_DONE_ID).toBe('');
    // The Approved column is none of Sloth's: a session is not even told it exists as a role.
    expect(spawned[0].options.env.SLOTH_COL_APPROVED_ID).toBeUndefined();
    configure({});
    resetGh();
    resetSpawn();
    wired({ 1: [{ pr: 10, sha: 'bbb', head: 'x' }] });
    await reviews([card(1, 'Code Review')]);
    expect(spawned[0].options.env.SLOTH_COL_DONE_ID).toBe('opt-done');
    expect(spawned[0].options.env.SLOTH_COL_DONE_NAME).toBe('Done');
  });
});

describe('reap', () => {
  it('forgets a dead session and pauses the watcher after a usage-limit exit', async () => {
    makeSession('issue', 1, { pid: '2000000000', 'run.log': 'working…\nClaude AI usage limit reached|123\n' });
    makeSession('review', 5, { pid: '2000000000', 'state.json': { state: 'done' }, 'run.log': 'all good\n' });
    fs.mkdirSync(statePath('reviewed'), { recursive: true });
    fs.writeFileSync(statePath('reviewed', '5-abc'), '');
    await reap();
    expect(exists(sessionDir('issue', 1), 'pid')).toBe(false);
    expect(exists(sessionDir('review', 5), 'pid')).toBe(false);
    expect(Number(read(statePath('paused_until')))).toBeGreaterThan(Date.now() / 1000 + 1700);
    // The review finished before it died, so its head stays reviewed.
    expect(exists(statePath('reviewed', '5-abc'))).toBe(true);
  });
  it('clears the retry count of a run that reached done, and keeps a working or waiting one’s', async () => {
    // `retries` counts relaunches that finished nothing. A card that comes back from a failing review is
    // relaunched and counted too, so three honest round-trips used to park it saying the run "stopped
    // without finishing 2 times in a row" — with no record of any run to show for it.
    makeSession('issue', 1, { pid: '2000000000', retries: '2', 'state.json': { state: 'done' }, 'run.log': 'PR pushed\n' });
    makeSession('issue', 2, { pid: '2000000000', retries: '2', 'state.json': { state: 'waiting' }, 'run.log': 'asked\n' });
    makeSession('issue', 3, { pid: '2000000000', retries: '2', 'state.json': { state: 'working' }, 'run.log': 'died\n' });
    await reap();
    expect(exists(sessionDir('issue', 1), 'retries')).toBe(false);
    expect(read(path.join(sessionDir('issue', 2), 'retries'))).toBe('2');
    expect(read(path.join(sessionDir('issue', 3), 'retries'))).toBe('2');
  });
  it('records how a working issue run ended, from its state and its last output', async () => {
    const log = '=== sloth run 2026-08-29T10:00:00.000Z · opus ===\nfirst run: usage limit reached\n=== sloth run 2026-08-29T11:00:00.000Z · opus ===\nOut of time. Left: the UI.\n';
    makeSession('issue', 1, { pid: '2000000000', 'state.json': { state: 'working', step: '4', note: 'running the tester' }, 'run.log': log });
    makeSession('issue', 2, { pid: '2000000000', 'state.json': { state: 'done' }, 'run.log': 'all done\n' });
    makeSession('review', 5, { pid: '2000000000', 'run.log': 'died\n' });
    await reap();
    expect(exists(statePath('paused_until'))).toBe(false); // the limit line belongs to the previous run
    expect(exitsOf(sessionDir('issue', 1))).toMatchObject([{ how: 'the session ended on its own', step: '4', note: 'running the tester', tail: 'Out of time. Left: the UI.' }]);
    expect(exitsOf(sessionDir('issue', 2))).toEqual([]);
    expect(exitsOf(sessionDir('review', 5))).toEqual([]);
    const logged = readLog().join('\n');
    expect(logged).toMatch(/issue-1 ended without finishing — the session ended on its own at step 4 \(running the tester\)/);
    expect(logged).toMatch(/review-5 ended without a verdict — the head will be reviewed again/);
  });
  it('cleans up the servers, database and worktree of a run that died mid-way, working or on the limit', async () => {
    fs.mkdirSync(path.join(configure().worktreesDir, 'issue-1'), { recursive: true });
    // Two databases, one per line, like the pid files beside it — a project skill that seeds a shadow
    // writes both. The file used to go to `dropdb` whole, which dropped neither and leaked both.
    makeSession('issue', 1, { pid: '2000000000', 'state.json': { state: 'working', servers: 'running' }, 'run.log': 'died\n', 'dev.pid': '2000000001\n', 'redis.pid': '2000000002\n', 'demo.db': 'sloth_1\nsloth_1_shadow\n' });
    makeSession('issue', 2, { pid: '2000000000', 'run.log': 'Claude AI usage limit reached|123\n', 'demo.db': 'sloth_2\n' });
    makeSession('qa', 3, { pid: '2000000000', 'run.log': 'usage limit reached\n', 'demo.db': 'sloth_qa_3\n' });
    await reap();
    for (const n of [1, 2]) {
      expect(exists(sessionDir('issue', n), 'demo.db')).toBe(false);
      expect(exists(sessionDir('issue', n), 'dev.pid')).toBe(false);
      expect(exists(sessionDir('issue', n), 'redis.pid')).toBe(false);
    }
    expect(exists(sessionDir('qa', 3), 'demo.db')).toBe(false);
    expect(called(/dropdb --if-exists sloth_1$/)).toHaveLength(1);
    expect(called(/dropdb --if-exists sloth_1_shadow$/)).toHaveLength(1);
    expect(called(/dropdb --if-exists sloth_2$/)).toHaveLength(1);
    expect(called(/dropdb --if-exists sloth_qa_3$/)).toHaveLength(1);
    expect(called(/worktree remove .*issue-1 --force/)).toHaveLength(1);
  });
  it('leaves the app of a dead run that handed a preview over to the preview trigger', async () => {
    makeSession('issue', 1, { pid: '2000000000', 'state.json': { state: 'working' }, 'run.log': 'died\n', 'demo.db': 'sloth_1\n', 'preview.json': { url: 'http://localhost:3000' } });
    makeSession('issue', 2, { pid: '2000000000', 'state.json': { state: 'done', servers: 'preview' }, 'run.log': 'done\n', 'demo.db': 'sloth_2\n' });
    await reap();
    expect(exists(sessionDir('issue', 1), 'demo.db')).toBe(true);
    expect(exists(sessionDir('issue', 2), 'demo.db')).toBe(true);
    expect(called(/dropdb/)).toHaveLength(0);
  });
  it('drops the review marker when a review died on the limit, so the head is reviewed again', async () => {
    makeSession('review', 5, { pid: '2000000000', 'run.log': 'usage limit reached\n' });
    fs.mkdirSync(statePath('reviewed'), { recursive: true });
    fs.writeFileSync(statePath('reviewed', '5-abc'), '');
    await reap();
    expect(exists(statePath('reviewed', '5-abc'))).toBe(false);
  });
  it('drops the review marker when a review died without a verdict, and keeps a finished review’s', async () => {
    makeSession('review', 5, { pid: '2000000000', 'run.log': 'died mid-run\n' });
    makeSession('review', 6, { pid: '2000000000', 'state.json': { state: 'done' }, 'run.log': 'verdict posted\n' });
    fs.mkdirSync(statePath('reviewed'), { recursive: true });
    fs.writeFileSync(statePath('reviewed', '5-abc'), '');
    fs.writeFileSync(statePath('reviewed', '6-def'), '');
    await reap();
    expect(exists(statePath('reviewed', '5-abc'))).toBe(false);
    expect(exists(statePath('reviewed', '6-def'))).toBe(true);
    expect(exists(statePath('paused_until'))).toBe(false);
  });
  it('keeps the marker of a review that ended still working when its verdict is on the PR, and drops it when none is', async () => {
    // The review command has no teardown to speak of: a run that skipped `set_state done` used to read as
    // one that died, its marker went, and the same head was reviewed again — six passes on one PR.
    makeSession('approved', 30, { pid: '2000000000', sha: 'abc', issue: '12', 'run.log': 'verdict posted\n' });
    makeSession('approved', 31, { pid: '2000000000', sha: 'def', issue: '13', 'run.log': 'died mid-run\n' });
    fs.mkdirSync(statePath('approved'), { recursive: true });
    fs.writeFileSync(statePath('approved', '30-abc'), '');
    fs.writeFileSync(statePath('approved', '31-def'), '');
    onGh(/pullRequest\(number: 30\)/, { data: { repository: { pullRequest: { reviews: { nodes: [{ body: '**Sloth:**\nReview: **passed** — 9/10', commit: { oid: 'abc' } }] } } } } });
    // A verdict on an older head, and a human's review on this one, are not this run's verdict.
    onGh(/pullRequest\(number: 31\)/, { data: { repository: { pullRequest: { reviews: { nodes: [{ body: '**Sloth:**\nReview: **passed** — 9/10', commit: { oid: 'old' } }, { body: 'LGTM', commit: { oid: 'def' } }] } } } } });
    await reap();
    expect(exists(statePath('approved', '30-abc'))).toBe(true);
    expect(exists(statePath('approved', '31-def'))).toBe(false);
    expect(readLog().join('\n')).toMatch(/review PR #30 ended without marking itself done, but its verdict \(passed\) is on the PR — head abc stays reviewed/);
    expect(readLog().join('\n')).toMatch(/approved-31 ended without a verdict — the head will be reviewed again/);
  });
  it('parks the issue behind a review that hung past its budget, so its card does not sit in Code Review', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      // `launchApproved` writes the issue beside the run; the head keeps its marker, so nothing here
      // would ever review it again and the card would wait in Code Review for a push that never comes.
      makeSession('approved', 30, { pid: '12345', issue: '12', started: '1', 'state.json': { state: 'working', since: nowSec() } });
      fs.mkdirSync(statePath('approved'), { recursive: true });
      fs.writeFileSync(statePath('approved', '30-abc'), '');
      onGh(/project item-add/, 'ITEM');
      await reap();
      expect(exists(statePath('approved', '30-abc'))).toBe(true);
      expect(called(/issue comment 12 [\s\S]*the review of PR #30 was stopped: hung past the budget\./)).toHaveLength(1);
      expect(called(/item-edit .*opt-help/)).toHaveLength(1);
    } finally {
      kill.mockRestore();
    }
  });
  it('does not signal the pids of a run whose servers went down with the machine', async () => {
    // Liveness probes fail, so the run reads as dead and is swept; the teardown's own signals are recorded.
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) throw new Error('ESRCH');
      return true;
    });
    try {
      makeSession('issue', 1, { pid: '2000000000', 'state.json': { state: 'working' }, 'run.log': 'died\n', 'dev.pid': '4242\n', 'redis.pid': '4243\n' });
      // `dev.pid` predates the last boot: 4242 is whatever the kernel handed the number to since, and
      // signalling its process group is signalling a stranger's. `redis.pid` is this boot's and is not.
      const before = new Date((bootedAt() - 60) * 1000);
      fs.utimesSync(path.join(sessionDir('issue', 1), 'dev.pid'), before, before);
      await reap();
      const signalled = kill.mock.calls.filter(([, sig]) => sig !== 0).map(([pid]) => pid);
      expect(signalled).not.toContain(4242);
      expect(signalled).not.toContain(-4242);
      expect(signalled).toContain(4243);
      expect(readLog().join('\n')).toMatch(/issue-1: dev\.pid was written before the last boot/);
    } finally {
      kill.mockRestore();
    }
  });
  it('kills a run past its budget however often the session has rewritten its own state', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      // The plugin's `set_state` defaults `since` to now on every call, so a session that changes step
      // every few minutes used to push its own deadline back for ever and was never killed — only one
      // hung inside a single step ever was. `started` is Sloth's own mark and the session cannot move it.
      const budget = (cfg().budgetMinutes + 10) * 60;
      makeSession('issue', 3, { pid: '12345', started: String(nowSec() - budget), 'state.json': { state: 'working', step: '5', since: nowSec() - 30 } });
      // Well inside its budget, whatever step it is on: this one keeps running.
      makeSession('issue', 4, { pid: '12346', started: String(nowSec() - 60), 'state.json': { state: 'working', step: '2', since: nowSec() - 60 } });
      onGh(/project item-add/, 'ITEM');
      await reap();
      const logged = readLog().join('\n');
      expect(logged).toMatch(/#3 stopped: hung past the budget/);
      expect(logged).not.toMatch(/#4 stopped/);
    } finally {
      kill.mockRestore();
    }
  });
  it('does not count the time a run spent waiting for an answer, and gives it 30 minutes after one', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const budget = (cfg().budgetMinutes + 10) * 60;
      // Launched 70 minutes ago, but 20 of them parked on a question: 50 of its own, inside the budget.
      makeSession('issue', 3, { pid: '12345', started: String(nowSec() - budget), waiting_total: String(20 * 60), 'state.json': { state: 'working', step: '3', since: nowSec() - 30 } });
      // The same, still parked when the server last looked: the open wait is credited when it ends.
      makeSession('issue', 4, { pid: '12346', started: String(nowSec() - budget), waiting: String(nowSec() - 20 * 60), 'state.json': { state: 'working', step: '3', since: nowSec() - 30 } });
      // Two hours in, one minute since its answer: the session gave itself 30 minutes, so the server allows them.
      makeSession('issue', 5, { pid: '12347', started: String(nowSec() - 120 * 60), waiting_total: '600', answered: String(nowSec() - 60), 'state.json': { state: 'working', step: '4', since: nowSec() - 60 } });
      // …and 36 minutes since its answer, the floor and the grace are both spent.
      makeSession('issue', 6, { pid: '12348', started: String(nowSec() - 120 * 60), waiting_total: '600', answered: String(nowSec() - 36 * 60), 'state.json': { state: 'working', step: '4', since: nowSec() - 60 } });
      onGh(/project item-add/, 'ITEM');
      await reap();
      const logged = readLog().join('\n');
      expect(logged).not.toMatch(/#3 stopped/);
      expect(logged).not.toMatch(/#4 stopped/);
      expect(logged).not.toMatch(/#5 stopped/);
      expect(logged).toMatch(/#6 stopped: hung past the budget/);
      expect(exists(sessionDir('issue', 4), 'waiting')).toBe(false);
      expect(Number(read(path.join(sessionDir('issue', 4), 'waiting_total')))).toBeGreaterThanOrEqual(20 * 60);
      expect(exists(sessionDir('issue', 4), 'answered')).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });
  it('starts the waiting ledger when it sees a run parked, and a new launch forgets it', async () => {
    makeSession('issue', 7, { pid: alivePid(), started: String(nowSec() - 10), 'state.json': { state: 'waiting', step: '2', since: nowSec() } });
    await reap();
    expect(exists(sessionDir('issue', 7), 'waiting')).toBe(true);
    await reap();
    expect(exists(sessionDir('issue', 7), 'waiting')).toBe(true); // one open wait, not one per tick
  });
  it('drops the QA head marker when a hung QA run is killed, and keeps a hung review’s', async () => {
    // Kills are stubbed out so the "live" hung sessions can be killed without taking the test down with them.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      makeSession('qa', 9, { pid: '12345', started: '1', 'state.json': { state: 'working', since: nowSec() } });
      makeSession('review', 5, { pid: '12346', started: '1', 'state.json': { state: 'working', since: nowSec() } });
      fs.mkdirSync(statePath('qa'), { recursive: true });
      fs.writeFileSync(statePath('qa', '9-abc'), '');
      fs.mkdirSync(statePath('reviewed'), { recursive: true });
      fs.writeFileSync(statePath('reviewed', '5-abc'), '');
      await reap();
      expect(exists(statePath('qa', '9-abc'))).toBe(false);
      expect(exists(statePath('reviewed', '5-abc'))).toBe(true);
      const logged = readLog().join('\n');
      expect(logged).toMatch(/QA #9 stopped: hung past the budget/);
      expect(logged).toMatch(/QA #9 will be tested again/);
    } finally {
      kill.mockRestore();
    }
  });
});

describe('stop', () => {
  it('ends a parked run whose process is gone: cleaned up, marked done, card untouched', async () => {
    makeSession('issue', 7, { pid: '2000000000', 'state.json': { state: 'waiting', step: 'Q' }, 'preview.json': '{}' });
    expect(await stop(runRef('issue', 7), 'from the monitor', 'why')).toBe(true);
    expect(JSON.parse(read(path.join(sessionDir('issue', 7), 'state.json')))).toMatchObject({ state: 'done' });
    expect(exists(sessionDir('issue', 7), 'preview.json')).toBe(false);
    expect(called(/item-edit/)).toHaveLength(0);
  });
  it('parks the issue behind a review stopped from the monitor: nothing will review that head again', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      makeSession('approved', 30, { pid: '12345', issue: '12', 'state.json': { state: 'working' } });
      onGh(/project item-add/, 'ITEM');
      expect(await stop(runRef('approved', 30), 'stopped from the monitor', 'why')).toBe(true);
      expect(called(/issue comment 12 [\s\S]*the review of PR #30 was stopped: stopped from the monitor\./)).toHaveLength(1);
      expect(called(/item-edit .*opt-help/)).toHaveLength(1);
    } finally {
      kill.mockRestore();
    }
  });
  it('leaves the card where it is when the run records no issue, and says so', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      makeSession('review', 8, { pid: '12345' });
      expect(await stop(runRef('review', 8), 'stopped from the monitor', 'why')).toBe(true);
      expect(called(/issue comment/)).toHaveLength(0);
      expect(readLog().at(-1)).toMatch(/review PR #8: no issue recorded beside the run/);
    } finally {
      kill.mockRestore();
    }
  });
  it('has nothing to end for a dead working run or a dead review', async () => {
    makeSession('issue', 7, { pid: '2000000000', 'state.json': { state: 'working' } });
    makeSession('review', 8, { pid: '2000000000' });
    expect(await stop(runRef('issue', 7), 'x', 'y')).toBe(false);
    expect(await stop(runRef('review', 8), 'x', 'y')).toBe(false);
  });
});
