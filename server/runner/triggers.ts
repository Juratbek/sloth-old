import fs from 'node:fs';
import path from 'node:path';
import { cfg } from '../config';
import { label } from '../repos';
import { refKey } from '../repo-types';
import { moveCard, pickupOrder, wiredPrs } from './board';
import type { BoardItem, Verdict, WiredPr } from './board';
import { gh } from './gh';
import { isDry, log, remove, write } from './log';
import { APPROVED_LABEL, OWN_BRANCH, headMarker, marker, skipped } from './markers';
import { exitReport, exitsOf, forgetExits } from './exits';
import { park } from './run-control';
import { approvedDir, counter, dirAlive, isBlocked, isStopped, issueAlive, issueDir, triesOn } from './session-dirs';
import { launch, launchApproved } from './spawn';
import { freeIn } from './board';

/**
 * The triggers the board itself pulls: the review a Code Review card gets (4), the relaunch of a stranded
 * one (2) and the pickup column (1). What becomes of a run once it is going — parking, stopping, reaping —
 * is `run-control.ts`, re-exported here so the names every caller and every test already knows keep working.
 */
export { park, pausedUntil, reap, stop, stopByHand } from './run-control';

/**
 * Trigger 4 — the review, and Sloth's first priority: it runs ahead of every other trigger that starts a
 * session, and `launchApproved` is held by the machine alone, never by the session caps. Every Code Review
 * card with an open wired PR — draft or ready — gets `/sloth:review <pr> final` on `models.final`, once per
 * PR head: Sloth's own PR (its session's reviewer loop is not a second opinion) and a human's alike,
 * `Sloth: skip` or not, a GitHub approval or not, a draft or not — the column is the signal.
 * The verdict lands on the PR either way; a pass labels the issue `Fable: approved` and moves the card to
 * Done, where Sloth's part in it ends, and a fail sends it back to In Progress, where trigger 2 relaunches
 * the session on the findings (a rejected skipped card keeps its label, so the human keeps it). The marker
 * of the head keeps it from being reviewed twice. Code Review is the only column read here: a card a person
 * put anywhere else — Done, an Approved column of their own — is theirs, whatever is on its branch, and
 * Sloth neither reviews it nor moves it; putting it back in Code Review is how a person asks for a review.
 * Checks decide the rest: a pending rollup is worth waiting one tick for, a red one on Sloth's own branch
 * belongs to trigger 7, and a red one on a human's PR is reviewed as it stands — nobody else is coming to
 * fix it.
 * At most `maxActive` reviews start in one tick: the machine is read once, before the tick, so the reading
 * `launchApproved` is held by goes stale the moment the first one starts — a Code Review backlog would
 * otherwise become a burst of detached runs no hold could see. The ones that wait are left unmarked, so
 * they keep their turn and go on the next tick, on a fresh reading.
 *
 * A review that dies before it posts a verdict has its head's marker cleared by `reap`, so this trigger
 * gives the head the review it never got. That is right once and wrong for ever: a head whose review dies
 * every time — a model that runs out, a PR too large to read — was reviewed again on every tick, each one
 * a fresh session on `models.final`. `maxRetries + 1` of them is enough to call it: the marker is written
 * so the head is left alone, and the card goes to a human like every other run Sloth gives up on.
 *
 * One actor owns a card at a time. A Code Review card whose implement session is still running was
 * handed over a moment ago — the session is in its last steps — and the review waits for it to end: a
 * review that started meanwhile once rejected the PR and moved the card to In Progress while the session
 * was closing, and the session, which had never seen the verdict, wrote Code Review back over it — a
 * rejected head marked as reviewed, in a column that never launches anything, for good. The wait costs a
 * tick. And the verdict decides where a card lives, not the marker: a Code Review card whose current head
 * already has a verdict on the PR and nobody working on it is put where that verdict says (`heal`), which
 * unsticks a card left behind by any such race, including ones from before this one was closed.
 *
 * With `resolveConflicts` on, an unreviewed Code Review head of Sloth's own that conflicts with its base is
 * trigger 10's first: the round-trip rewrites the head, and a review of the old one would be a second review paid
 * for nothing — and a verdict on a head nobody can merge. The head is left unmarked, so it keeps its turn
 * and is reviewed as soon as it merges. A human's PR and a skipped card are not resolved, so they are
 * reviewed as they are — and so is a head whose round-trip already ran and left it conflicting
 * (`state/conflicts/<pr>-<sha>` with no session on the issue): trigger 10 will not try that head again,
 * and a card nobody reviews and nobody works on would sit in Code Review for good.
 */
export async function reviews(board: BoardItem[]): Promise<void> {
  const col = cfg().statusField.columns;
  const cards = board.filter((i) => i.status === col.codeReview.name);
  const perTick = Math.max(1, cfg().maxActive);
  let started = 0;
  const prs = await wiredPrs(cards);
  for (const { issue, pr, sha, head, checks, mergeable, verdict } of prs) {
    const reviewed = headMarker('approved', pr, sha);
    const card = cards.find((i) => refKey(i) === refKey(issue));
    if (dirAlive(approvedDir(pr))) continue;
    if (fs.existsSync(reviewed)) {
      if (card && verdict && !issueAlive(issue)) await heal(card, prs, pr.number, sha, verdict);
      continue;
    }
    if (cfg().resolveConflicts && mergeable === 'CONFLICTING' && OWN_BRANCH.test(head) && card && !skipped(card) && !fs.existsSync(marker('conflicts', `${pr.number}-${sha}`, pr))) {
      log(`review PR #${pr.number} waits: head ${sha.slice(0, 7)} conflicts with its base, and the conflicts are resolved first`);
      continue;
    }
    if (issueAlive(issue)) {
      log(`review PR #${pr.number} waits: the session on ${label(issue)} is still running`);
      continue;
    }
    if (checks === 'PENDING') {
      log(`review PR #${pr.number} waits for its checks`);
      continue;
    }
    // A red rollup on a branch of Sloth's belongs to trigger 7, which sends the session back to fix it and
    // brings the head round again. Nobody fixes a human's PR: trigger 7 leaves it alone, so leaving it here
    // too meant a Code Review card with one flaky check got no review, no move and not a word about it, for
    // as long as the check stayed red. It is reviewed as it stands instead — the reviewer reads the red
    // check off the PR like any other reader — which keeps the promise that every Code Review card is reviewed.
    if (checks === 'FAILURE') {
      if (OWN_BRANCH.test(head)) continue;
      log(`review PR #${pr.number}: its checks fail, and it is not Sloth's branch to fix — reviewing it as it stands`);
    }
    const tries = triesOn(approvedDir(pr), sha);
    if (tries > cfg().maxRetries) {
      if (!isDry()) write(reviewed, '');
      log(`review PR #${pr.number} given up: it ended without a verdict ${tries} times on ${sha.slice(0, 7)}`);
      await park(issue, `the review of PR #${pr.number} ended without a verdict ${tries} times on ${sha.slice(0, 7)}.`);
      continue;
    }
    // The give-up above is about this head for good; this one only about this tick.
    if (started >= perTick) {
      log(`review PR #${pr.number} waits for the next tick (${perTick} reviews started in this one)`);
      continue;
    }
    if (!launchApproved(pr, issue, sha)) continue;
    started += 1;
    if (!isDry()) write(reviewed, '');
  }
}

/**
 * A Code Review card whose head has its verdict on the PR and no one on it: the card sits where the
 * verdict did not put it. A fail goes back to In Progress, where trigger 2 relaunches the session on the
 * findings; a pass goes on to Done with the label, as the review would have — this is that review,
 * delivered late. Without a Done column a passed card stays where it is, as it does after the review
 * itself. A pass on one of a card's two PRs moves nothing while the other has no verdict yet.
 */
async function heal(card: BoardItem, prs: WiredPr[], pr: number, sha: string, verdict: Verdict): Promise<void> {
  const c = cfg();
  const col = c.statusField.columns;
  const to = verdict === 'failed' ? col.inProgress : col.done;
  if (!to.id) return;
  if (verdict === 'passed' && prs.some((p) => refKey(p.issue) === refKey(card) && p.verdict !== 'passed')) return;
  log(`${label(card)} to ${to.name}: the review of PR #${pr} head ${sha.slice(0, 7)} ${verdict}, and the card was left in ${card.status}`);
  if (!(await moveCard(card, to.id))) return;
  if (isDry() || verdict !== 'passed' || card.labels.includes(APPROVED_LABEL)) return;
  const r = await gh(['issue', 'edit', String(card.number), '--repo', card.repo, '--add-label', APPROVED_LABEL]);
  if (!r.ok) log(`${label(card)} label "${APPROVED_LABEL}" not added: ${r.err.split('\n')[0]}`);
}

/** Trigger 2 — In Progress cards with no live session: a reboot or a usage-limit retry, capped. */
export async function retryStranded(board: BoardItem[]): Promise<void> {
  for (const issue of freeIn(board, cfg().statusField.columns.inProgress.name)) {
    // Blocked is a card parked in place; stopped is one a person stopped from the monitor. Neither is stranded.
    if (issueAlive(issue) || isBlocked(issueDir(issue)) || isStopped(issueDir(issue))) continue;
    const dir = issueDir(issue);
    const retries = counter(dir, 'retries');
    if (retries >= cfg().maxRetries) {
      const runs = exitsOf(dir).length || retries;
      await park(issue, `the run for this issue stopped without finishing ${runs} times in a row.`, exitReport(dir));
      continue;
    }
    if (!(await launch(issue))) break;
    if (!isDry()) write(path.join(issueDir(issue), 'retries'), String(retries + 1));
  }
}

/** Trigger 1 — the watched column, in the board's priority order. A fresh pickup resets the retry counter. */
export async function pickup(board: BoardItem[]): Promise<void> {
  for (const issue of pickupOrder(board, cfg().statusField.columns.pickup.name)) {
    if (issueAlive(issue)) continue;
    if (!(await launch(issue))) break;
    if (!isDry()) {
      remove(path.join(issueDir(issue), 'retries'));
      forgetExits(issueDir(issue));
      // A pickup is a start-over, so the dead run's handoff note goes too — only a retry continues from it.
      // The ledger hears the same: this run took nothing up, so no failed run before it is charged for.
      remove(path.join(issueDir(issue), 'handoff.md'));
      write(path.join(issueDir(issue), 'started_fresh'), '1');
    }
  }
}
