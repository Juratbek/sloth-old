import fs from 'node:fs';
import path from 'node:path';
import { SKIP_LABEL, skipped } from '../board-types';
import { cfg } from '../config';
import type { HoursEnding } from '../hours-types';
import { label } from '../repos';
import { refKey } from '../repo-types';
import { reviewVerdict } from './board';
import type { BoardItem } from './board';
import { cleanup, cleanupRun, keepWarm } from './cleanup';
import { workedColumns } from './columns';
import { exitLine, recordExit } from './exits';
import { bookRun, budgetOf, KILL_GRACE } from './hours';
import { usageLimit } from './limits';
import { isDry, log, nowSec, readFile, readNumber, remove, write } from './log';
import { MARKERS, markerFiles, statePath } from './markers';
import { notify } from './notify';
import { forgetPause, pausedForDeadline } from './pressure';
import { dirAlive, dirOf, isStopped, launchedAt, predatesBoot, runDirs, runName, stateOf } from './session-dirs';
import type { RunRef } from './session-dirs';
import { BUDGET_REASON, letGo, stop } from './stop';
import { ANSWER_MINUTES, answeredAt, forgetWaiting, trackWaiting, waitedForDeadline } from './waiting';

/**
 * A run's life after it has started: the reaping every tick opens with — forgetting the dead, killing the
 * hung, cleaning up what either left behind — and the question every board read asks of the runs still
 * there, whether their card is still Sloth's (`taken`). `triggers.ts` is about what the *board* asks Sloth
 * to start; this is about what happens to a session once it is Sloth's. How a run is ended, and the `park`
 * every bad ending goes through, are `stop.ts`, re-exported here under the names every caller knows.
 */
export { BUDGET_REASON, park, stop, stopByHand } from './stop';

const LIMIT_PAUSE = 30 * 60; // how long the whole watcher sleeps after a usage-limit exit

export const pausedUntil = () => readNumber(statePath('paused_until'));

/**
 * What a run that died before its own teardown leaves behind: its dev server, Redis and database, all
 * still up and holding the machine's memory and disk. An implement run or a QA test is cleaned up like
 * the session itself would have; a review starts nothing and has nothing to leave. An implement run
 * that ended with `preview.json` written is not swept — that app was handed over on purpose, and
 * `previews` tunnels it or, with previews off, cleans it up itself.
 */
async function sweepDead(r: RunRef): Promise<void> {
  if (isDry()) {
    log(`dry-run: would sweep up what ${runName(r)} left running`);
    return;
  }
  if (r.kind === 'qa' || r.kind === 'smoke') {
    await cleanupRun(r);
    return;
  }
  if (r.kind !== 'issue') return;
  const dir = dirOf(r);
  if (fs.existsSync(path.join(dir, 'preview.json')) || fs.existsSync(path.join(dir, 'preview-state.json'))) return;
  await cleanup({ repo: r.repo, number: r.target });
}

/**
 * Whether a review run that ended still `working` did in fact finish: its verdict is on the PR, for the
 * head it was started on (`launchApproved` writes that beside the run). The review command has no
 * teardown of its own to speak of, and a run that skipped `set_state done` used to read as "died without
 * a verdict": `reap` dropped the head's marker and trigger 4 reviewed the same commit again — six passes
 * in half an hour on one PR, then a park for "no verdict". The PR is the record that cannot be skipped, so it is asked first.
 */
async function verdictPosted(r: RunRef, dir: string): Promise<boolean> {
  if (r.kind !== 'approved') return false;
  const sha = (readFile(path.join(dir, 'sha')) ?? '').trim();
  if (!sha) return false;
  const verdict = await reviewVerdict({ repo: r.repo, number: r.target }, sha);
  if (!verdict) return false;
  log(`review PR #${r.target} ended without marking itself done, but its verdict (${verdict}) is on the PR — head ${sha.slice(0, 7)} stays reviewed`);
  return true;
}

/** The head markers of a run that ended without a verdict go, so the head is looked at again. */
const dropMarkers = (r: RunRef): void => {
  if (r.kind === 'issue') return;
  if (isDry()) {
    log(`dry-run: would let the head of ${runName(r)} be looked at again`);
    return;
  }
  for (const f of markerFiles(r.kind, { repo: r.repo, number: r.target })) remove(statePath(MARKERS[r.kind], f));
};

/**
 * Forgets dead sessions, notices usage-limit exits, kills and cleans up hung ones. An issue run that died
 * while still `working` finished nothing: how it ended is recorded before trigger 2 relaunches it and
 * `launch` wipes its state, so the comment that finally parks the card can say what each run got to. One
 * that reached `done` finished, so it clears `retries` — the count is of crashes in a row, and a card that
 * comes back from a failing review is not one.
 * A review that died the same way posted no verdict, but `launchApproved` already marked its head as
 * reviewed — the marker goes, so trigger 4 gives the head the review it never got. A hung QA run is
 * killed with no verdict either, so its head marker goes the same way — `launchQa` counts the retry, and
 * the sweep gives the card up once they run out, instead of stranding it in QA with a head it never tested.
 */
export async function reap(): Promise<void> {
  for (const r of runDirs()) {
    const { kind, target, dir, name } = r;
    const pidFile = path.join(dir, 'pid');
    if (!fs.existsSync(pidFile)) continue;
    if (!dirAlive(dir)) {
      const limit = usageLimit(dir);
      const { state, step } = stateOf(dir);
      // The run's hours are booked before its files go: how it ended decides whether they are billed. A
      // run `done` at the question step (`Q`) asked and gave up when `waitHours` passed with no answer.
      // Only the two states the skill defines count as finished: anything else a session wrote is a run
      // that ended working — never billed on a word nobody defined.
      const said = state === 'done' || state === 'waiting';
      const finished = said || (!limit && (await verdictPosted(r, dir)));
      const ending: HoursEnding = limit ? 'usageLimit' : state === 'done' ? (step === 'Q' ? 'noResponse' : 'done') : state === 'waiting' ? 'waiting' : finished ? 'verdict' : predatesBoot(pidFile) ? 'rebooted' : 'died';
      bookRun(r, dir, ending);
      // A dry tick booked nothing, so it forgets nothing: the real tick after it books the run once.
      if (!isDry()) {
        remove(pidFile);
        forgetPause(dir);
        forgetWaiting(dir);
      }
      if (!limit) {
        if (!finished) {
          if (kind === 'issue') {
            const how = 'the session ended on its own';
            log(`${name} ended without finishing — ${isDry() ? how : exitLine(recordExit(dir, how))}`);
          } else {
            dropMarkers(r);
            log(`${name} ended without a verdict — ${kind === 'qa' ? 'the card will be tested again' : kind === 'smoke' ? 'the next scheduled smoke test runs as planned' : 'the head will be reviewed again'}`);
          }
          await sweepDead(r);
          // A run that finished on its own terms left its stack running for its slot — under the
          // warm-slots contract the session no longer kills its servers, so it moves to the slot here.
        } else {
          // …and it ends the crash count, which is what `retries` is: "relaunched without finishing, N
          // times in a row". A review that sends the card back to In Progress is not a crash, but trigger
          // 2 relaunches it and counts it all the same — three honest review round-trips on one issue used
          // to park the card saying the run "stopped without finishing 2 times in a row", with no exits to
          // show for it. Only `done` counts as finished: `waiting` is a run that stopped to ask.
          if (kind === 'issue' && stateOf(dir).state === 'done' && !isDry()) remove(path.join(dir, 'retries'));
          await keepWarm(r);
        }
        continue;
      }
      // Which of the two signals fired is in the line: the transcript's own error entry, or the CLI's prose.
      log(`${name} stopped on a usage limit (${limit}) — pausing ${LIMIT_PAUSE / 60} min, card untouched`);
      if (!isDry()) write(statePath('paused_until'), String(nowSec() + LIMIT_PAUSE));
      await notify('usageLimit', {
        issue: kind === 'issue' ? { repo: r.repo, number: target } : undefined,
        text: `${name} stopped on a Claude usage limit — Sloth waits ${LIMIT_PAUSE / 60} minutes, the card keeps its place`,
      });
      dropMarkers(r);
      await sweepDead(r);
      continue;
    }
    // An issue run's card is the board's word on whether it is parked; a review or QA run never parks.
    trackWaiting(dir, kind === 'issue' ? { repo: r.repo, number: target } : undefined);
    const budget = budgetOf(kind) * 60;
    // The time a run spent paused for the machine, or parked waiting for an answer, is not its own: the
    // budget clock stands still meanwhile. And a run that got its answer keeps the skill's promise — the
    // session gives itself `max(remaining, 30 min)` then, so the server allows no less.
    const deadline = Math.max(launchedAt(dir) + pausedForDeadline(dir, budget) + waitedForDeadline(dir) + budget, answeredAt(dir) + ANSWER_MINUTES * 60);
    if ((stateOf(dir).state ?? 'working') !== 'working' || nowSec() <= deadline + KILL_GRACE) continue;
    const stopped = await stop(r, BUDGET_REASON, 'the run for this issue hung past its time budget and was stopped by Sloth.');
    // A hang is not a verdict: the head's marker goes so the sweep tests the card again, `retries` allowing.
    if (stopped && kind === 'qa' && !isDry()) {
      dropMarkers(r);
      log(`QA ${label({ repo: r.repo, number: target })} will be tested again`);
    }
  }
}

/** How long a working run's card must have stood out of Sloth's hands before the run is ended. */
export const GRACE = 120;

/** Why this card is a person's now, or undefined when it is still Sloth's. */
function whose(card: BoardItem): string | undefined {
  if (skipped(card)) return `it is labelled "${SKIP_LABEL}"`;
  if (card.status && !workedColumns().includes(card.status)) return `it is in ${card.status}, which is not one of Sloth's columns`;
  return undefined;
}

/**
 * A card a person took while Sloth's session on it was still there. Every launch asks whose the card is —
 * the column, the `Sloth: skip` label — but nothing asked again once the run was going: a session that had
 * stopped to ask kept its process, its worktree slot and its place in the monitor for `waitHours` after
 * the answer had been given the short way, by dragging the card to Done. Two of those held two of three
 * slots for an hour while the pickup column queued behind them, and the monitor showed Sloth working on
 * cards that stood in Completed.
 *
 * So the board is asked every tick: a run whose card stands outside the columns Sloth works, or carries
 * `Sloth: skip`, is ended without a word (`letGo`) — the card is where its owner put it. A run that is
 * `waiting` goes at once and is booked as the question it asked; so does a parked one whose process is
 * already gone, which would otherwise sit in the needs-help list for good. A run that is working gets
 * `GRACE` first: a session may have moved the card itself on somebody's order ("@sloth move it to
 * Planning") and be seconds from ending on its own terms. A card missing from the board, or with no
 * status at all, says nothing about whose it is and ends nothing.
 *
 * The same pass lifts the `stopped` mark a monitor Stop leaves: it keeps trigger 2 off a card left in In
 * Progress, and a card seen anywhere else has been moved on by a person — when it comes back to In
 * Progress, from a failed review say, it is Sloth's to work again.
 */
export async function taken(board: BoardItem[]): Promise<void> {
  const inProgress = cfg().statusField.columns.inProgress.name;
  const cards = new Map(board.map((i) => [refKey(i), i]));
  for (const r of runDirs()) {
    if (r.kind !== 'issue') continue;
    const card = cards.get(refKey({ repo: r.repo, number: r.target }));
    if (!card) continue;
    if (isStopped(r.dir) && card.status !== inProgress && !isDry()) remove(path.join(r.dir, 'stopped'));
    const mark = path.join(r.dir, 'taken');
    const waiting = stateOf(r.dir).state === 'waiting';
    const why = dirAlive(r.dir) || waiting ? whose(card) : undefined;
    if (!why) {
      if (!isDry()) remove(mark);
      continue;
    }
    const since = readNumber(mark);
    if (!waiting && (!since || nowSec() - since < GRACE)) {
      if (!since && !isDry()) write(mark, String(nowSec()));
      continue;
    }
    if ((await letGo(r, `a person took the card — ${why}`, waiting ? 'waiting' : 'stopped')) && !isDry()) remove(mark);
  }
}
