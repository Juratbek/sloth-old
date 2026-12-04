import fs from 'node:fs';
import path from 'node:path';
import { cfg } from '../config';
import type { HoursEnding } from '../hours-types';
import { label } from '../repos';
import type { IssueRef } from '../repo-types';
import { moveCard } from './board';
import { cleanup, cleanupRun } from './cleanup';
import { exitReport, forgetExits, recordExit } from './exits';
import { comment } from './gh';
import { bookRun } from './hours';
import { killTree } from './kill';
import { isDry, log, nowSec, remove, write } from './log';
import { helpMentions, notify } from './notify';
import { forgetPause, resumeRun } from './pressure';
import { dirAlive, dirOf, issueDir, issueOfRun, pidOf, runName, stateOf } from './session-dirs';
import type { RunRef } from './session-dirs';
import { forgetWaiting } from './waiting';

/**
 * The two ways a run is taken out of Sloth's hands: `park`, which hands the card to a human with a comment
 * and the needs-help column, and the stops — Sloth's own (`stop`, which parks), a person's from the monitor
 * (`stopByHand`) and the one that follows a card a person took (`letGo`), neither of which touches the card.
 * When each is called is `run-control.ts`, which re-exports these under the names every caller knows.
 */

/** The reason `reap` stops a hung run with — the one stop the ledger books as `budget` rather than `stopped`. */
export const BUDGET_REASON = 'hung past the budget';

/**
 * Hands the issue to a human: one comment, then the needs-help column. Every way Sloth gives a run up comes
 * through here — the budget, too many relaunches, a PR closed unmerged — so this is where the `stopped`
 * webhook event is raised. A stop a person asked for is not one of them (`stopByHand`). `details` is markdown under the reason — the record of
 * how each run ended (`exits.ts`), so the human learns why without opening the logs; the record is
 * forgotten once it is posted.
 */
export async function park(issue: IssueRef, reason: string, details = ''): Promise<void> {
  const c = cfg();
  const cc = helpMentions();
  const body = `${c.botPrefix} ${reason} A developer needs to look at it: answer in this thread and Sloth continues, or move the card back to **${c.statusField.columns.pickup.name}** to start over.${details ? `\n\n${details}` : ''}${cc ? `\n\ncc ${cc}` : ''}`;
  if (isDry()) {
    log(`dry-run: would park ${label(issue)} — ${reason}`);
    return;
  }
  await comment(issue.repo, issue.number, body);
  const option = c.statusField.columns.needsHelp.id;
  // A move GitHub refused leaves the card in In Progress with its count cleared, where trigger 2 picks
  // it straight back up and parks it again `maxRetries` later — the same comment over and over, and
  // nothing ever escalating. It is parked where it stands instead, exactly as a board with no needs-help
  // column is: trigger 2 leaves a blocked card alone, trigger 6 still relaunches it on an answer, and
  // the marker goes with the next `launch`.
  if (!option || !(await moveCard(issue, option))) {
    write(path.join(issueDir(issue), 'blocked'), '1');
    log(`${label(issue)} parked in place (${option ? 'the card could not be moved' : 'no needs-help column configured'})`);
  }
  remove(path.join(issueDir(issue), 'retries'));
  forgetExits(issueDir(issue));
  await notify('stopped', { issue, text: `Sloth stopped work on ${label(issue)}: ${reason}` });
}

/** What a stop does with the card once the run is gone. */
interface After {
  /** The comment the card is parked with. Without one the card is not touched and nothing is written on the issue. */
  why?: string;
  /** What the ledger books the run as, when the caller knows better than "a kill is never billed". */
  as?: HoursEnding;
  /** Leaves the `stopped` mark, so trigger 2 does not start a card left in In Progress again. */
  hold?: boolean;
}

/**
 * Ends one session because Sloth gave up on it — the budget, mostly. A live one loses its whole process
 * group — the `claude` run and everything it started — and its pid is forgotten so nothing reaps it twice;
 * an issue's run is then cleaned up and its card parked with `why` as the comment (left in In Progress,
 * trigger 2 would only start it again), a review keeps its "already reviewed this head" marker so the next
 * push gets a fresh one — and, since nothing will ever review that head again, the issue behind the PR is
 * parked rather than left sitting in Code Review with no verdict and nobody on it. A parked issue run whose
 * process is already gone is ended too: cleaned up and marked done, so it leaves the needs-help list; its
 * card stays where it is, and an answer on the issue starts a new run as before. Returns false when there
 * was nothing to end.
 */
export const stop = (r: RunRef, reason: string, why: string): Promise<boolean> => end(r, reason, { why });

/**
 * The monitor's Stop: the same kill and the same clean-up, and nothing else. The person who pressed it is
 * looking at the card already — a comment telling them a developer needs to look at it, and the card
 * dragged into needs-help out of whatever column they had just put it in, is Sloth arguing with the one
 * decision that was not its own. The card stays where it stands and the issue gets no comment; an issue's
 * run is marked `stopped` so trigger 2 leaves a card still in In Progress alone, and a review's head keeps
 * its marker as before. Moving the card to the pickup column, an `@sloth` order, or an answer on a card in
 * needs-help starts Sloth on it again.
 */
export const stopByHand = (r: RunRef, reason: string): Promise<boolean> => end(r, reason, { hold: true });

/**
 * Ends a run whose card a person has taken (`taken`, in `run-control.ts`): no comment, no move and no mark — the card is
 * theirs now, in a column that is not Sloth's or under a label that says so.
 */
export const letGo = (r: RunRef, reason: string, as: HoursEnding): Promise<boolean> => end(r, reason, { as });

async function end(r: RunRef, reason: string, after: After): Promise<boolean> {
  const dir = dirOf(r);
  const pid = pidOf(dir);
  const name = runName(r);
  const issue: IssueRef = { repo: r.repo, number: r.target };
  // `dirAlive`, not the bare pid check: a pid file written before the last boot names whatever holds that
  // number now — an editor, a shell — and `killTree` signals a whole process group. `reap` has always known
  // that, but it only runs on a tick, and the monitor's Stop is reachable while the tick chain has not
  // started (no state claim, a config that is not configured yet) or in the seconds before the first one.
  if (!dirAlive(dir)) {
    const state = stateOf(dir);
    if (r.kind !== 'issue' || state.state !== 'waiting') return false;
    if (isDry()) {
      log(`dry-run: would end parked ${name}: ${reason}`);
      return true;
    }
    // A pid file still here means `reap` has not booked this run yet — it stopped to ask, and is billed as
    // such. Reap takes the file with the booking, so a run it already booked is not booked a second time.
    if (fs.existsSync(path.join(dir, 'pid'))) {
      bookRun(r, dir, 'waiting');
      remove(path.join(dir, 'pid'));
      forgetPause(dir);
      forgetWaiting(dir);
    }
    await cleanup(issue);
    write(path.join(dir, 'state.json'), JSON.stringify({ ...state, state: 'done', since: nowSec(), note: `parked run ended: ${reason}` }));
    log(`${label(issue)} parked run ended: ${reason}`);
    return true;
  }
  if (isDry()) {
    log(`dry-run: would stop ${name}: ${reason}`);
    return true;
  }
  const parks = after.why !== undefined;
  // What the run was doing when it was killed is all the human will get: it never prints a final report.
  // Only for the park comment — a stop that parks nothing has nobody to tell, and is not a crash to count.
  if (r.kind === 'issue' && parks) recordExit(dir, `stopped by Sloth: ${reason}`);
  // A killed run's hours are not billed, whoever killed it: the budget is Sloth's own failing, and a stop
  // from the monitor is the human's call. Booked while `pid` and the pause files are still there.
  bookRun(r, dir, after.as ?? (reason === BUDGET_REASON ? 'budget' : 'stopped'));
  // A run paused for the machine's sake is stopped cold: it has to be woken to act on the signal.
  resumeRun(dir);
  // Detached, so the run leads its own group — and on Windows a tree `taskkill` walks (`kill.ts`): either
  // way its subagents, servers and browser go with it.
  await killTree(pid!);
  remove(path.join(dir, 'pid'));
  if (r.kind === 'qa' || r.kind === 'smoke') {
    // Its app and worktree are its own; the card stays in QA and the head keeps its marker, like a stopped
    // review — except a budget kill, where `reap` drops the marker so the sweep tests the card again.
    // A killed run's database may hold a mutation it never finished: the stack warms the slot tainted,
    // so the next test of the card reseeds instead of trusting it. A smoke test has no card and no
    // marker: stopped, it is over, and the next scheduled one runs when it is due.
    await cleanupRun(r, true);
    log(`${r.kind === 'qa' ? `QA ${label(issue)}` : `smoke test ${r.target}`} stopped: ${reason}`);
    return true;
  }
  if (r.kind !== 'issue') {
    log(`review PR #${r.target} stopped: ${reason}`);
    // A person's stop leaves the card in Code Review: the head keeps its marker, the next push is reviewed.
    if (!parks) return true;
    // The issue the PR is wired to, written beside the run by `launchApproved`; an older run has none.
    const wired = issueOfRun(r, dir);
    if (wired) await park(wired, `the review of PR #${r.target} was stopped: ${reason}.`);
    else log(`review PR #${r.target}: no issue recorded beside the run — its card is left where it is`);
    return true;
  }
  await cleanup(issue, true);
  log(`${label(issue)} stopped: ${reason}`);
  if (parks) {
    await park(issue, after.why!, exitReport(dir));
    return true;
  }
  // Nothing on the issue and nothing on the board. The run reads as over rather than as a question still
  // open (a run stopped while `waiting` would otherwise sit in the monitor's needs-help list), and the
  // count of crashes in a row does not include a run a person ended.
  remove(path.join(dir, 'retries'));
  forgetExits(dir);
  if (after.hold) write(path.join(dir, 'stopped'), '1');
  write(path.join(dir, 'state.json'), JSON.stringify({ ...stateOf(dir), state: 'done', since: nowSec(), note: `stopped: ${reason}` }));
  return true;
}
