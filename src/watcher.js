import fs from 'node:fs';
import path from 'node:path';
import * as board from './board.js';
import * as prompts from './prompts.js';
import { cleanEnv, run } from './exec.js';
import { dirs, repoOf, runnable } from './config.js';
import { activeCount, helpOf, keyOf, next, nodeOf, pick, startOf } from './flow.js';

/**
 * The loop: for every project with a flow that is not paused, reads its board, takes the project's cards
 * from the flow's start column while there is room, and moves every card it works along the flow as its
 * sessions answer. Sessions are read, never waited on, so the loop can
 * stop and start at any point — what it knows is in `state.json`.
 *
 * A card it works: `{ key, project, repo, number, title, url, itemId, node, help, threads: { [node]: thread },
 * seen: { [node]: runId }, visits: { [node]: n }, pr, sentAt, askedAt, note }`. `node` is the
 * agent step it is on, `project` the project whose flow that step belongs to; `help` is set while it
 * waits for a person in the needs-help column.
 */
export class Watcher {
  /** @param {{ config: () => object, t3: () => import('./t3.js').T3, log: (line: string) => void, changed?: () => void }} o */
  constructor(o) {
    this.config = o.config;
    this.t3 = o.t3;
    this.log = o.log;
    this.changed = o.changed ?? (() => undefined);
    this.state = { cards: {}, projects: {} };
    this.timer = undefined;
    this.busy = false;
    this.lastTick = undefined;
    this.lastError = undefined;
    this.loaded = undefined;
  }

  file() {
    return dirs(this.config()).state;
  }

  load() {
    const file = this.file();
    if (this.loaded === file) return;
    this.loaded = file;
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.state = { cards: s.cards ?? {}, projects: s.projects ?? {} };
    } catch {
      this.state = { cards: {}, projects: {} };
    }
  }

  save() {
    const file = this.file();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.state, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    this.changed();
  }

  start() {
    this.stop();
    const loop = async () => {
      await this.tick();
      this.timer = setTimeout(loop, this.config().pollSeconds * 1000);
    };
    this.timer = setTimeout(loop, 2000);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** What the settings window shows: each card with the name of the step it is on. */
  status() {
    this.load();
    const flows = new Map(this.config().flows.map((f) => [f.project, f]));
    const cards = Object.values(this.state.cards).map((c) => {
      const f = flows.get(c.project);
      return {
        number: c.number,
        title: c.title,
        url: c.url,
        help: !!c.help,
        note: c.note,
        project: c.project,
        step: (f && (c.help ? helpOf(f.flow) : nodeOf(f.flow, c.node))?.name) ?? '',
      };
    });
    return { lastTick: this.lastTick, lastError: this.lastError, cards };
  }

  async tick() {
    const config = this.config();
    const flows = runnable(config);
    if (this.busy || !flows.length) return;
    this.busy = true;
    const errors = [];
    try {
      this.load();
      // A card whose project has no flow any more is let go of, where it is.
      const kept = new Set(config.flows.map((f) => f.project));
      for (const card of Object.values(this.state.cards)) if (!kept.has(card.project)) this.forget(card, 'its project has no flow any more, forgotten');
      // The cards of a paused flow stay where they are, and hold no room meanwhile.
      this.live = new Set(flows.map((f) => f.project));
      // Two projects may share a board: it is read once a pass.
      this.read = new Map();
      for (const f of flows) {
        // Everything below works one project: the settings, with its board and its flow in them.
        const c = { ...config, project: f.project, board: f.board, flow: f.flow };
        try {
          await this.work(c);
        } catch (e) {
          errors.push(`${f.project}: ${e.message}`);
          this.log(`${f.project}: ${e.message}`);
        }
      }
    } finally {
      this.lastError = errors.join(' · ') || undefined;
      this.lastTick = new Date().toISOString();
      this.busy = false;
      this.changed();
    }
  }

  /** One project, one pass: every card of it Sloth works moves a step, then new cards are taken while there is room. */
  async work(c) {
    if (!this.read.has(c.board.id)) this.read.set(c.board.id, await board.cards(c.board));
    const repo = repoOf(c.project);
    const cards = this.read.get(c.board.id).filter((x) => x.repo.toLowerCase() === repo);
    const byKey = new Map(cards.map((x) => [keyOf(x), x]));
    for (const card of Object.values(this.state.cards)) {
      if (card.project !== c.project) continue;
      try {
        await this.advance(card, byKey.get(card.key), c);
      } catch (e) {
        this.log(`${card.key}: ${e.message}`);
      }
    }
    // Room is counted over all projects.
    const waiting = pick(cards, new Set(Object.keys(this.state.cards)), {
      startColumn: startOf(c.flow).column.id,
      skipLabel: c.skipLabel,
      free: c.maxActive - activeCount(Object.values(this.state.cards).filter((card) => this.live.has(card.project))),
    });
    for (const item of waiting) await this.begin(item, c);
  }

  forget(card, why) {
    this.log(`${card.key}: ${why}`);
    delete this.state.cards[card.key];
    this.save();
  }

  /** One tracked card, one step. `item` is the card as the board has it now. */
  async advance(card, item, c) {
    const flow = c.flow;
    const node = nodeOf(flow, card.node);
    const ours = new Set(flow.nodes.filter((n) => n.kind === 'agent' || n.kind === 'help').map((n) => n.column.id));
    // Off Sloth's columns — back to the start to begin again, or away for good — or its step left the flow.
    if (!node || node.kind !== 'agent' || !item || !item.open || item.labels.includes(c.skipLabel) || !ours.has(item.column)) {
      this.forget(card, "no longer Sloth's, forgotten");
      return;
    }
    card.itemId = item.itemId;
    if (card.help) return this.waitForPerson(card, item, node, c);

    const session = card.threads[node.id];
    const thread = await this.t3().show(session);
    const step = next(card, thread, flow);
    if (step.do === 'wait') {
      card.misses = step.missed ? (card.misses ?? 0) + 1 : 0;
      return;
    }
    card.misses = 0;
    if (thread && !step.pending) card.seen[node.id] = thread.latestRunId;

    if (step.do === 'ask') {
      await this.help(card, c, step.question, 'question');
    } else if (step.do === 'help') {
      await this.help(card, c, step.reason, step.pending ? 'pending' : 'stuck');
    } else if (step.do === 'go') {
      if (step.pr) card.pr = step.pr;
      const to = nodeOf(flow, step.to);
      if (to.kind === 'end') {
        await board.move(c.board, card.itemId, to.column);
        this.forget(card, `${node.name}: ${step.on} → ${to.name}`);
        return;
      }
      this.log(`${card.key}: ${node.name}: ${step.on} → ${to.name}`);
      await this.enter(card, to, c, { from: node, body: step.body });
    }
    this.save();
  }

  /** Puts a card on an agent step: its column, and its session there — a new one, or the one it had, told why the card is back. */
  async enter(card, node, c, came) {
    const visits = (card.visits[node.id] ?? 0) + 1;
    if (visits > c.maxVisits) {
      await this.help(card, c, `It came to “${node.name}” ${c.maxVisits} times and is still not through.`, 'stuck');
      return;
    }
    await board.move(c.board, card.itemId, node.column);
    card.visits[node.id] = visits;
    card.node = node.id;
    const session = card.threads[node.id];
    if (session) {
      await this.say(card, session, prompts.back(c.flow, node, came.from, came.body));
      return;
    }
    const base = await this.repo(card.repo, c);
    const start = (model) =>
      this.t3().startThread({
        project: this.state.projects[card.repo],
        message: prompts.first(c.flow, node, card),
        title: `#${card.number} ${node.name}: ${card.title}`.slice(0, 80),
        ...model,
        base: node.worktree ? base : undefined,
        branch: `sloth/${card.number}-${Date.now().toString(36).slice(-5)}`,
      });
    // A step that names no model runs on the project's own; a project that has none set, on Sloth's default.
    card.threads[node.id] = node.model
      ? await start({ provider: node.provider || c.provider, model: node.model, options: node.options })
      : await start({}).catch(() => start({ provider: c.provider, model: c.model }));
    card.seen[node.id] = null;
    card.sentAt = new Date().toISOString();
  }

  async say(card, thread, message) {
    await this.t3().send(thread, message);
    card.sentAt = new Date().toISOString();
  }

  /** Hands a card to a person: a comment saying why, and the card in the needs-help column. */
  async help(card, c, reason, kind) {
    const at = helpOf(c.flow);
    card.help = kind;
    card.note = reason;
    card.askedAt = new Date().toISOString();
    const how =
      kind === 'pending'
        ? 'Answer it there and Sloth carries on.'
        : card.threads[card.node]
          ? `Reply here, or move the card back to ${nodeOf(c.flow, card.node).column.name}, and Sloth carries on.`
          : `Move the card back to ${startOf(c.flow).column.name} to try again.`;
    await board.comment(card.repo, card.number, `${kind === 'question' ? 'I need an answer to go on.' : 'I need help with this card.'}\n\n${reason}\n\n${how}`);
    await board.move(c.board, card.itemId, at.column);
    this.log(`${card.key}: → ${at.name} (${reason.split('\n')[0].slice(0, 120)})`);
  }

  /** A card waiting for a person: it goes on when someone answers on the issue or in the session, or moves the card back. */
  async waitForPerson(card, item, node, c) {
    const session = card.threads[node.id];
    if (!session) return; // never started: only moving it back to the start retries, and that forgets it above
    const movedBack = item.column !== helpOf(c.flow).column.id;
    let message;
    if (card.help === 'pending') {
      const thread = await this.t3().show(session);
      if (!movedBack && (!thread || thread.pendingRequestCount > 0)) return;
    } else {
      const answers = await board.answers(card.repo, card.number, card.askedAt);
      if (!answers.length && !movedBack) return;
      message = answers.length ? prompts.answered(c.flow, node, answers) : prompts.resumed(c.flow, node);
    }
    card.help = undefined;
    card.note = undefined;
    card.visits = { [node.id]: 1 };
    if (message) await this.say(card, session, message);
    if (item.column !== node.column.id) await board.move(c.board, card.itemId, node.column);
    this.log(`${card.key}: answered → ${node.name}`);
    this.save();
  }

  /** Takes a card from the start column onto the first step of the flow. */
  async begin(item, c) {
    const first = nodeOf(c.flow, c.flow.edges.find((e) => e.from === startOf(c.flow).id).to);
    const card = { key: keyOf(item), project: c.project, repo: item.repo, number: item.number, title: item.title, url: item.url, itemId: item.itemId, node: first.id, threads: {}, seen: {}, visits: {}, startedAt: new Date().toISOString() };
    this.state.cards[card.key] = card;
    try {
      await this.enter(card, first, c);
      this.log(`${card.key}: started → ${first.name}`);
    } catch (e) {
      this.log(`${card.key}: ${e.message}`);
      await this.help(card, c, `I could not start: ${e.message}`, 'stuck').catch((x) => this.log(`${card.key}: ${x.message}`));
    }
    this.save();
  }

  /** The checkout of a repository under the data folder — cloned and added to T3 Code on first use. Returns the branch to start work from. */
  async repo(repo, c) {
    const dir = path.join(dirs(c).repos, repo.split('/')[1]);
    const env = cleanEnv(board.ghEnv());
    if (!fs.existsSync(path.join(dir, '.git'))) {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      this.log(`${repo}: cloning into ${dir}`);
      const r = await board.gh(['repo', 'clone', repo, dir], 20 * 60_000);
      if (!r.ok) throw new Error(`could not clone ${repo}: ${r.err.split('\n').pop()}`);
    } else {
      await run('git', ['-C', dir, 'fetch', 'origin', '--prune'], { timeout: 5 * 60_000, env });
    }
    if (this.state.projects[repo] !== dir) {
      await this.t3().addProject(dir, repo.split('/')[1]);
      this.state.projects[repo] = dir;
    }
    const head = await run('git', ['-C', dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { env });
    return head.ok && head.out ? head.out : 'origin/main';
  }
}
