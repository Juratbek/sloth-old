import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv, run } from './exec.js';

/** The GitHub side: a Projects board and its issues, through the `gh` CLI the user is already signed in to. */

/** The marker on everything Sloth writes on an issue, so it never mistakes its own words for an answer. */
export const SLOTH = '**Sloth:**';

/**
 * Where `gh` keeps its sign-in. Normally its own default; a machine that ran the first Sloth has a
 * separate sign-in under `~/.sloth/gh`, used when the default one does not exist.
 */
export function ghConfigDir() {
  if (process.env.GH_CONFIG_DIR) return process.env.GH_CONFIG_DIR;
  const usual = process.platform === 'win32' ? path.join(process.env.APPDATA ?? '', 'GitHub CLI') : path.join(os.homedir(), '.config', 'gh');
  const old = path.join(os.homedir(), '.sloth', 'gh');
  return !fs.existsSync(path.join(usual, 'hosts.yml')) && fs.existsSync(path.join(old, 'hosts.yml')) ? old : undefined;
}

/** What `gh`, and anything that calls `gh`, needs in its environment. */
export function ghEnv() {
  const dir = ghConfigDir();
  return dir ? { GH_CONFIG_DIR: dir } : {};
}

/** `gh …`, retried once — the API fails often enough for one retry to pay for itself. */
export async function gh(args, timeout = 60_000) {
  const opts = { timeout, env: cleanEnv(ghEnv()) };
  const first = await run('gh', args, opts);
  if (first.ok || /was not found/.test(first.err)) return first;
  await new Promise((r) => setTimeout(r, 1500));
  return run('gh', args, opts);
}

async function graphql(query, variables = []) {
  const r = await gh(['api', 'graphql', '-f', `query=${query}`, ...variables]);
  if (!r.ok) throw new Error(r.err.split('\n')[0] || 'GitHub did not answer');
  const parsed = JSON.parse(r.out);
  if (parsed.errors?.length) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  return parsed.data;
}

/** The account `gh` is signed in as, or undefined. */
export async function login() {
  const r = await gh(['api', 'user', '--jq', '.login'], 20_000);
  return r.ok ? r.out : undefined;
}

const PROJECT = 'id number title url closed owner { ... on User { login } ... on Organization { login } }';

/** Every open board the account can see: its own and its organizations'. */
export async function projects() {
  const data = await graphql(`query { viewer {
    projectsV2(first: 50) { nodes { ${PROJECT} } }
    organizations(first: 20) { nodes { projectsV2(first: 50) { nodes { ${PROJECT} } } } }
  } }`);
  const all = [...(data.viewer.projectsV2?.nodes ?? []), ...(data.viewer.organizations?.nodes ?? []).flatMap((o) => o?.projectsV2?.nodes ?? [])];
  const seen = new Set();
  return all
    .filter((p) => p && !p.closed && !seen.has(p.id) && seen.add(p.id))
    .map((p) => ({ id: p.id, number: p.number, title: p.title, url: p.url, owner: p.owner?.login ?? '' }));
}

/** A board's Status field: `{ fieldId, options: [{ id, name }] }`, or undefined when it has none. */
export async function statusField(projectId) {
  const data = await graphql(
    `query($id: ID!) { node(id: $id) { ... on ProjectV2 {
      fields(first: 40) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } }
    } } }`,
    ['-F', `id=${projectId}`],
  );
  const field = (data.node?.fields?.nodes ?? []).find((f) => f?.name === 'Status');
  return field ? { fieldId: field.id, options: field.options } : undefined;
}

const ITEMS = `query($id: ID!, $after: String) { node(id: $id) { ... on ProjectV2 {
  items(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } }
      content { ... on Issue { number title state url repository { nameWithOwner } labels(first: 20) { nodes { name } } } }
    }
  }
} } }`;

/** Every issue card on the board: `{ itemId, repo, number, title, url, open, column, labels }`. `column` is the Status option's id. */
export async function cards(board) {
  const out = [];
  let after;
  for (let page = 0; page < 30; page++) {
    const data = await graphql(ITEMS, ['-F', `id=${board.id}`, ...(after ? ['-F', `after=${after}`] : [])]);
    const items = data.node?.items;
    for (const n of items?.nodes ?? []) {
      const c = n?.content;
      if (!c?.number) continue;
      out.push({
        itemId: n.id,
        repo: c.repository.nameWithOwner,
        number: c.number,
        title: c.title,
        url: c.url,
        open: c.state === 'OPEN',
        column: n.fieldValueByName?.optionId ?? null,
        labels: (c.labels?.nodes ?? []).map((l) => l.name),
      });
    }
    if (!items?.pageInfo?.hasNextPage) break;
    after = items.pageInfo.endCursor;
  }
  return out;
}

/** Moves a card to a column: `{ id, name }` of a Status option. */
export async function move(board, itemId, column) {
  const r = await gh(['project', 'item-edit', '--project-id', board.id, '--id', itemId, '--field-id', board.fieldId, '--single-select-option-id', column.id]);
  if (!r.ok) throw new Error(`Could not move the card to ${column.name}: ${r.err.split('\n')[0]}`);
}

/** A comment from Sloth on an issue. The body goes through a file: no quoting to get wrong. */
export async function comment(repo, number, body) {
  const file = path.join(os.tmpdir(), `sloth-comment-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(file, `${SLOTH} ${body}`);
  try {
    const r = await gh(['issue', 'comment', String(number), '--repo', repo, '--body-file', file]);
    return r.ok;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** What people wrote on an issue after `since` (ISO time) — Sloth's own comments left out. */
export async function answers(repo, number, since) {
  const r = await gh(['api', `repos/${repo}/issues/${number}/comments?since=${encodeURIComponent(since)}&per_page=100`]);
  if (!r.ok) return [];
  let list;
  try {
    list = JSON.parse(r.out);
  } catch {
    return [];
  }
  return list
    .filter((c) => c.created_at > since && !String(c.body ?? '').trimStart().startsWith('**Sloth'))
    .map((c) => ({ author: c.user?.login ?? 'someone', body: String(c.body ?? '').trim(), at: c.created_at }));
}
