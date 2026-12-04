import os from 'node:os';
import path from 'node:path';
import { cfg } from '../config';
import { EXTRA_DIRS } from '../install';
import { providerEnv, versionEnv } from '../models';
import { primaryRepo, repoRoot, repos } from '../repos';
import { requiredStack } from '../stack-detect';
import { ASSETS_BRANCH } from './browser';
import { knownColumns } from './columns';
import { nowSec } from './log';
import { helpMentions } from './notify';
import { slotWorktree } from './slots';

/**
 * Everything a session learns about the world before it starts: the board and its columns, the team,
 * the models, the budget, the repositories. The commands read these and never hard-code an id —
 * `plugin/README.md` is the contract. Split out of `spawn.ts`, which does the starting.
 */

export const APPEND_PROMPT =
  'You run as a Sloth session; the SLOTH_* environment variables describe the board, the session directory and the time budget.';

/** cron / launchd-style bare PATHs miss homebrew (and the keg-only stack tools); a Sloth started from a shell keeps its own. */
const PATH_EXTRA = [...EXTRA_DIRS, path.join(os.homedir(), '.local/bin')];

export interface Target {
  /** The repository the session works in — the issue's, or the PR's for a review; the first one when it has neither. */
  repo?: string;
  issue?: number;
  /** The issue's own repository when it differs from `repo` — a review of a PR that closes an issue elsewhere. */
  issueRepo?: string;
  pr?: number;
  /** A status reply to a comment on a line of the PR's diff: the answer goes into that review thread. */
  reviewComment?: number;
}

/** What differs between the kinds of run: the budget, and the worktree slot the run leased (a review has none). */
export interface SessionExtras {
  budgetMinutes?: number;
  /** The slot `leaseSlot` gave the run — `slot-<n>`; its worktree is the one of the run's repository in it. */
  worktree?: string;
  /** The slot's warm stack was inherited (`warm.ts`): servers and database are already up. */
  warm?: boolean;
  /** And it last served this very issue at this very head — a retry reuses it untouched. */
  warmSame?: boolean;
  /** A smoke test's own number, the branch it qualifies (resolved, never empty) and the exact head the server pinned. */
  smoke?: { run: number; branch: string; sha: string };
}

/** What a session is told about every repository: where its checkout is and where its worktree in this slot goes. */
const reposEnv = (slot: string) => JSON.stringify(repos().map((r) => ({ slug: r.slug, note: r.note, root: r.root, ...(slot ? { worktree: slotWorktree(slot, r.slug) } : {}) })));

export function sessionEnv(dir: string, target: Target, model: string, chrome: boolean, extras: SessionExtras = {}): NodeJS.ProcessEnv {
  const c = cfg();
  const col = c.statusField.columns;
  const start = nowSec();
  const budget = extras.budgetMinutes ?? c.budgetMinutes;
  const slot = extras.worktree ?? '';
  const repo = target.repo || primaryRepo();
  return {
    ...process.env,
    PATH: [...new Set([...(process.env.PATH ?? '').split(path.delimiter), ...PATH_EXTRA])].filter(Boolean).join(path.delimiter),
    // The version each alias is held to, for this session and its subagents alike. Before the routing:
    // another provider maps the same aliases onto its own models, and there its mapping is the one that works.
    ...versionEnv(c.modelVersions),
    // A model that is not Anthropic's is reached by pointing Claude Code at its provider (`models.ts`);
    // for Anthropic's own this is empty and the session keeps the machine's Claude Code credentials.
    ...providerEnv(model, process.env),
    SLOTH_SESSION_DIR: dir,
    ...(slot ? { SLOTH_WORKTREE: slotWorktree(slot, repo), SLOTH_SLOT: slot } : {}),
    // The warm-slot contract (`warm.ts`): `SLOTH_WARM_SLOTS` tells the session whether to leave its
    // stack running at teardown, the other two what it inherited and how much of the boot to skip.
    SLOTH_WARM_SLOTS: c.warmSlots ? '1' : '0',
    ...(extras.warm ? { SLOTH_WARM: '1' } : {}),
    ...(extras.warmSame ? { SLOTH_WARM_SAME: '1' } : {}),
    SLOTH_SCREENSHOTS_DIR: path.join(dir, 'screenshots'),
    SLOTH_ASSETS_BRANCH: ASSETS_BRANCH,
    ...(target.issue ? { SLOTH_ISSUE: String(target.issue) } : {}),
    ...(target.pr ? { SLOTH_PR: String(target.pr) } : {}),
    ...(target.reviewComment ? { SLOTH_REVIEW_COMMENT: String(target.reviewComment) } : {}),
    SLOTH_REPO: repo,
    SLOTH_ISSUE_REPO: target.issueRepo ?? repo,
    SLOTH_REPOS: reposEnv(slot),
    // Which kind of board, and the local API a session reads and moves cards through on one that is not GitHub's (`board-api.ts`).
    SLOTH_BOARD: c.project.provider,
    SLOTH_BOARD_API: `http://127.0.0.1:${c.port}/api/board`,
    SLOTH_PROJECT_ID: c.project.id,
    SLOTH_PROJECT_NUMBER: String(c.project.number),
    SLOTH_PROJECT_OWNER: c.project.owner,
    SLOTH_STATUS_FIELD_ID: c.statusField.id,
    SLOTH_COL_PICKUP_ID: col.pickup.id,
    SLOTH_COL_PICKUP_NAME: col.pickup.name,
    SLOTH_COL_IN_PROGRESS_ID: col.inProgress.id,
    SLOTH_COL_IN_PROGRESS_NAME: col.inProgress.name,
    SLOTH_COL_NEEDS_HELP_ID: col.needsHelp.id,
    SLOTH_COL_NEEDS_HELP_NAME: col.needsHelp.name,
    SLOTH_COL_CODE_REVIEW_ID: col.codeReview.id,
    SLOTH_COL_CODE_REVIEW_NAME: col.codeReview.name,
    SLOTH_COL_QA_ID: col.qa.id,
    SLOTH_COL_QA_NAME: col.qa.name,
    SLOTH_COL_DONE_ID: col.done.id,
    SLOTH_COL_DONE_NAME: col.done.name,
    SLOTH_QA_BRANCH: c.qa.branch,
    // A smoke test gets the branch as resolved; any other session sees the setting as it is.
    SLOTH_SMOKE_BRANCH: extras.smoke?.branch ?? c.smoke.branch,
    ...(extras.smoke ? { SLOTH_SMOKE_RUN: String(extras.smoke.run), SLOTH_SMOKE_SHA: extras.smoke.sha } : {}),
    SLOTH_COLUMNS: JSON.stringify(knownColumns()),
    SLOTH_RUNNER_ROOT: repoRoot(repo),
    SLOTH_WORKTREES_DIR: c.worktreesDir,
    SLOTH_ADMIN_LOGIN: c.roles.admin,
    SLOTH_DEVELOPER_LOGINS: c.roles.developers.join(' '),
    SLOTH_TESTER_LOGINS: c.roles.testers.join(' '),
    SLOTH_MODEL: model,
    SLOTH_ORCHESTRATOR: c.orchestrator ? '1' : '0',
    SLOTH_IMPLEMENTOR_MODEL: c.models.implement,
    SLOTH_TESTER_MODEL: c.models.tester,
    SLOTH_REVIEWER_MODEL: c.models.reviewer,
    SLOTH_CHROME: chrome ? '1' : '0',
    SLOTH_E2E: c.e2e ? '1' : '0',
    SLOTH_E2E_MODEL: c.models.e2e,
    SLOTH_PREVIEW_HOURS: String(c.previewHours),
    SLOTH_STACK: requiredStack(c.stack, repoRoot(repo)).join(' '),
    SLOTH_START: String(start),
    SLOTH_DEADLINE: String(start + budget * 60),
    SLOTH_BUDGET_MIN: String(budget),
    SLOTH_WAIT_HOURS: String(c.waitHours),
    SLOTH_REVIEW_ROUNDS: String(c.reviewRounds),
    SLOTH_BOT_PREFIX: c.botPrefix,
    SLOTH_MENTION: c.mention,
    SLOTH_HELP_MENTIONS: helpMentions(),
  };
}
