/**
 * The task flow: a graph, and the decisions made on it. No I/O here — `watcher.js` carries them out.
 *
 * A node is a column of the board:
 *   start — where cards wait for Sloth (Todo)
 *   agent — a step an agent session works (In Progress, Code Review, …)
 *   help  — where a card waits for a person; any step sends a card here on a question or when it is stuck,
 *           and the card returns to that step once someone answers
 *   end   — where Sloth lets go of the card (Completed)
 *
 * An edge leaves the start node, or an agent node under the name of an outcome: the session ends its
 * reply with `RESULT: <outcome>` and the card follows the edge of that name.
 */

export const KINDS = ['start', 'agent', 'help', 'end'];

export const IMPLEMENT = `1. Read the issue and its comments: gh issue view {number} --repo {repo} --comments
2. Make that change and nothing else. Follow the repository's own instructions and conventions, and run the checks it has for what you touched.
3. Commit, push your branch and open a pull request whose description contains "Closes {repo}#{number}". Do not merge it and do not move the card.

The result is "done" once the pull request is open.`;

export const REVIEW = `Review only: change no files, push nothing and do not merge.

1. Read the issue and its comments: gh issue view {number} --repo {repo} --comments
2. Read the change: gh pr diff {pr} — and the code around it where you need to.
3. Check that it does what the issue asks, completely and correctly, that it changes nothing unrelated, and that it has no bugs.
4. Post one comment on the pull request starting with "**Sloth review:** passed" or "**Sloth review:** failed", followed by what you found.

The result is "pass" when nothing has to change; otherwise "fail", with what must change written above it.`;

/** The names a board usually gives each node of the default flow. */
const NAMES = {
  todo: ['Todo', 'To do', 'Ready'],
  work: ['In Progress', 'Doing'],
  review: ['Code Review', 'In Review', 'Review'],
  help: ['Sloth needs help', 'Needs help', 'Blocked'],
  done: ['Completed', 'Done'],
};

/**
 * Todo → In Progress → Code Review → Completed, with the review sending work back — on the columns `options`
 * has. A step is a column: one the board has no column for is left out, to be added by hand.
 */
export function defaultFlow(options = []) {
  const column = (id) => {
    const names = NAMES[id].map((n) => n.toLowerCase());
    const hit = options.find((o) => names.includes(o.name.trim().toLowerCase()));
    return hit ? { id: hit.id, name: hit.name } : null;
  };
  const node = (id, kind, name, x, y, extra = {}) => ({ id, kind, name, column: column(id), x, y, ...extra });
  const nodes = [
      node('todo', 'start', 'Todo', 16, 40),
      node('work', 'agent', 'In Progress', 224, 40, { prompt: IMPLEMENT, model: '', worktree: true }),
      node('review', 'agent', 'Code Review', 432, 40, { prompt: REVIEW, model: '', worktree: false }),
      node('done', 'end', 'Completed', 640, 40),
      node('help', 'help', 'Sloth needs help', 224, 196),
  ]
    .filter((n) => n.column)
    .map((n) => ({ ...n, name: n.column.name }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = [
    { from: 'todo', to: 'work', on: '' },
    { from: 'work', to: 'review', on: 'done' },
    { from: 'review', to: 'done', on: 'pass' },
    { from: 'review', to: 'work', on: 'fail' },
  ].filter((e) => ids.has(e.from) && ids.has(e.to));
  return { nodes, edges };
}

/**
 * The model of an agent step, as T3 Code names one: a provider, a model of it, and the model's options —
 * its reasoning effort, say. No model means the project's own default.
 */
function modelOf(n) {
  const model = String(n.model ?? '').trim();
  const options = (Array.isArray(n.options) ? n.options : []).filter((o) => o && o.id && o.value != null && o.value !== '').map((o) => ({ id: String(o.id), value: String(o.value) }));
  return { model, provider: model ? String(n.provider ?? '').trim() : '', options: model ? options : [] };
}

/** A flow as saved or sent by the editor, reduced to what a flow may hold. Says nothing about whether it works — `flowProblem` does. */
export function cleanFlow(flow) {
  if (!flow || !Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) return null;
  const nodes = flow.nodes
    .filter((n) => n && typeof n.id === 'string' && KINDS.includes(n.kind))
    .map((n) => ({
      id: n.id,
      kind: n.kind,
      // A step is called what its column is called.
      name: String(n.column?.name ?? '').trim() || String(n.name ?? '').trim() || n.kind,
      column: n.column?.id ? { id: String(n.column.id), name: String(n.column.name ?? '') } : null,
      x: Math.max(0, Math.round(Number(n.x) || 0)),
      y: Math.max(0, Math.round(Number(n.y) || 0)),
      ...(n.kind === 'agent' ? { prompt: String(n.prompt ?? ''), ...modelOf(n), worktree: n.worktree === true } : {}),
    }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = flow.edges
    .filter((e) => e && ids.has(e.from) && ids.has(e.to))
    .map((e) => ({ from: e.from, to: e.to, on: String(e.on ?? '').trim().toLowerCase() }));
  return { nodes, edges };
}

/** What stops a flow from being run, in words for the person drawing it — or undefined when it can run. */
export function flowProblem(flow) {
  if (!flow?.nodes?.length) return 'The flow is empty.';
  const of = (kind) => flow.nodes.filter((n) => n.kind === kind);
  if (of('start').length !== 1) return 'The flow needs exactly one start step.';
  if (of('help').length !== 1) return 'The flow needs exactly one needs-help step.';
  if (!of('agent').length) return 'The flow needs at least one agent step.';
  if (!of('end').length) return 'The flow needs at least one end step.';
  const columns = new Set();
  for (const n of flow.nodes) {
    if (!n.column) return `“${n.name}” has no column.`;
    if (columns.has(n.column.id)) return `Two steps use the column “${n.column.name}”.`;
    columns.add(n.column.id);
  }
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  for (const n of flow.nodes) {
    const out = flow.edges.filter((e) => e.from === n.id);
    if (n.kind === 'start' && (out.length !== 1 || byId.get(out[0].to).kind !== 'agent')) return `“${n.name}” must lead to exactly one agent step.`;
    if ((n.kind === 'help' || n.kind === 'end') && out.length) return `“${n.name}” cannot lead anywhere.`;
    if (n.kind !== 'agent') continue;
    if (!out.length) return `“${n.name}” leads nowhere.`;
    if (!n.prompt.trim()) return `“${n.name}” has no instructions.`;
    const names = new Set();
    for (const e of out) {
      const to = byId.get(e.to);
      if (!/^[a-z][\w-]*$/.test(e.on) || e.on === 'question') return `An outcome of “${n.name}” needs a one-word name.`;
      if (names.has(e.on)) return `“${n.name}” has two outcomes named “${e.on}”.`;
      if (to.kind !== 'agent' && to.kind !== 'end') return `“${e.on}” of “${n.name}” must lead to an agent step or an end.`;
      names.add(e.on);
    }
  }
  return undefined;
}

export const nodeOf = (flow, id) => flow.nodes.find((n) => n.id === id);
export const startOf = (flow) => flow.nodes.find((n) => n.kind === 'start');
export const helpOf = (flow) => flow.nodes.find((n) => n.kind === 'help');
/** The outcome names an agent step may end with. */
export const outcomes = (flow, id) => flow.edges.filter((e) => e.from === id).map((e) => e.on);

const RUNNING = /^(running|starting|queued|pending|active|busy)$/i;
const FAILED = /fail|error|interrupt|cancel|stop/i;
/** How long a message may go unanswered by its session before Sloth stops waiting for it. */
export const SILENCE_MS = 20 * 60_000;

/** A line without the markdown an agent may wrap a marker in. */
const plain = (line) => line.replace(/[*`_"“”]/g, '').replace(/^[\s>#-]+/, '').trim();

/**
 * What a reply ends with: `{ result }` or `{ question }`, with `pr` when it names a pull request and
 * `body` — the reply without its marker lines. The last marker wins.
 */
export function parseReply(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = {};
  const rest = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = plain(lines[i]);
    let m = /^PR:\s*<?(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)/i.exec(line);
    if (m) {
      out.pr ??= m[1];
      continue;
    }
    if (out.result === undefined && out.question === undefined) {
      m = /^RESULT:\s*([a-z][\w-]*)/i.exec(line);
      if (m) {
        out.result = m[1].toLowerCase();
        continue;
      }
      m = /^QUESTION:\s*(.*)$/i.exec(line);
      if (m) {
        out.question = [m[1], ...rest.splice(0).reverse()].join('\n').trim() || 'The session has a question.';
        continue;
      }
    }
    rest.push(lines[i]);
  }
  out.body = rest.reverse().join('\n').trim();
  return out;
}

/**
 * What to do with a card whose session was just read.
 *
 * @param card   `{ node, seen: { [node]: runId }, sentAt, misses }`
 * @param thread what `T3.show` returned, or undefined when the session could not be read
 * @param flow   the flow the card is on
 * @returns one of
 *   `{ do: 'wait' }`
 *   `{ do: 'help', reason }`       — to the needs-help step
 *   `{ do: 'ask', question }`      — the agent's question, to the needs-help step
 *   `{ do: 'go', to, on, pr, body }` — follow the edge named by the result
 */
export function next(card, thread, flow, now = Date.now()) {
  if (!thread) return (card.misses ?? 0) >= 5 ? { do: 'help', reason: 'Its session can no longer be read.' } : { do: 'wait', missed: true };
  if (thread.pendingRequestCount > 0) return { do: 'help', reason: 'Its session is waiting for an answer in the Sloth app.', pending: true };
  if (thread.activeRunId || RUNNING.test(thread.status ?? '')) return { do: 'wait' };
  if (thread.latestRunId === (card.seen?.[card.node] ?? null)) {
    // Nothing new since the reply already handled: the message sent after it has not started a run yet.
    const silent = card.sentAt && now - Date.parse(card.sentAt) > SILENCE_MS;
    return silent ? { do: 'help', reason: 'Its session stopped answering.' } : { do: 'wait' };
  }
  if (thread.error || FAILED.test(thread.status ?? '')) return { do: 'help', reason: `Its session failed${thread.error ? `: ${String(thread.error).slice(0, 300)}` : '.'}` };

  const reply = thread.replyRunId === thread.latestRunId ? parseReply(thread.reply) : {};
  if (reply.question) return { do: 'ask', question: reply.question };
  const edge = flow.edges.find((e) => e.from === card.node && e.on === reply.result);
  if (edge) return { do: 'go', to: edge.to, on: edge.on, pr: reply.pr, body: reply.body };
  // No reminders: a session that does not say how it ended is a person's to look at.
  return { do: 'help', reason: 'Its session ended without a result.' };
}

/** Which cards waiting in the start column to take now, in the board's order. */
export function pick(cards, tracked, { startColumn, skipLabel, free }) {
  if (free <= 0) return [];
  return cards
    .filter((c) => c.column === startColumn && c.open && !c.labels.includes(skipLabel) && !tracked.has(keyOf(c)))
    .slice(0, free);
}

export const keyOf = (c) => `${c.repo}#${c.number}`;
/** Cards holding a session slot: the ones an agent is on, not the ones waiting for a person. */
export const activeCount = (cards) => Object.values(cards).filter((c) => !c.help).length;
