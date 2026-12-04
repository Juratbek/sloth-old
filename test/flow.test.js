import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SILENCE_MS, activeCount, cleanFlow, defaultFlow, flowProblem, next, parseReply, pick } from '../src/flow.js';
import { isConfigured, normalize, repoOf, runnable } from '../src/config.js';
import { spawnArgs } from '../src/exec.js';
import { first } from '../src/prompts.js';

const OPTIONS = [
  { id: '1', name: 'Todo' },
  { id: '2', name: 'In progress' },
  { id: '3', name: 'Sloth needs help' },
  { id: '4', name: 'Code Review' },
  { id: '5', name: 'Completed' },
  { id: '6', name: 'QA' },
];
const flow = defaultFlow(OPTIONS);
const done = (reply, extra = {}) => ({ status: 'completed', latestRunId: 'r2', activeRunId: null, pendingRequestCount: 0, reply, replyRunId: 'r2', error: null, ...extra });
const card = (extra = {}) => ({ node: 'work', seen: { work: 'r1', review: 'r1' }, ...extra });

test('a reply ends with a result or a question, and may name a pull request', () => {
  assert.deepEqual(parseReply('Opened it.\n\nPR: https://github.com/a/b/pull/12\nRESULT: done'), { result: 'done', pr: 'https://github.com/a/b/pull/12', body: 'Opened it.' });
  assert.equal(parseReply('**RESULT:** `pass`').result, 'pass');
  assert.equal(parseReply('- RESULT: "Fail"').result, 'fail');
  assert.deepEqual(parseReply('Hm.\nQUESTION: which colour?\nRed or blue.'), { question: 'which colour?\nRed or blue.', body: 'Hm.' });
  assert.deepEqual(parseReply('The result: all fine'), { body: 'The result: all fine' });
});

test('the last marker of a reply wins', () => {
  const r = parseReply('QUESTION: a?\nNever mind.\nRESULT: done');
  assert.equal(r.result, 'done');
  assert.equal(r.question, undefined);
});

test('the usual flow is laid out on the columns a board has, and can run', () => {
  assert.equal(flow.nodes.find((n) => n.id === 'work').column.id, '2');
  assert.equal(flowProblem(flow), undefined);
  assert.match(flowProblem(defaultFlow([])), /empty/);
  // A step is a column: the board's name for it is the step's, and one with no column is left out.
  const some = defaultFlow([{ id: '1', name: 'To do' }, { id: '2', name: 'Doing' }]);
  assert.deepEqual(some.nodes.map((n) => n.name), ['To do', 'Doing']);
  assert.deepEqual(some.edges, [{ from: 'todo', to: 'work', on: '' }]);
  assert.equal(cleanFlow({ nodes: [{ id: 'a', kind: 'end', name: 'Old name', column: { id: '5', name: 'Completed' } }], edges: [] }).nodes[0].name, 'Completed');
  // A step's model is a provider, a model and its options; without a model, the project's default.
  const step = (extra) => cleanFlow({ nodes: [{ id: 'a', kind: 'agent', column: { id: '2', name: 'Doing' }, ...extra }], edges: [] }).nodes[0];
  assert.deepEqual([step({}).model, step({}).provider, step({}).options], ['', '', []]);
  assert.deepEqual(step({ provider: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }, { id: 'x', value: '' }] }).options, [{ id: 'effort', value: 'high' }]);
  assert.deepEqual(step({ provider: 'claudeAgent', options: [{ id: 'effort', value: 'high' }] }).options, []);
});

test('a flow that cannot run says why', () => {
  const edit = (change) => {
    const f = cleanFlow(flow);
    change(f);
    return flowProblem(f);
  };
  assert.match(edit((f) => (f.nodes = f.nodes.filter((n) => n.kind !== 'help'))), /needs-help/);
  assert.match(edit((f) => (f.nodes.find((n) => n.id === 'done').column = { id: '1', name: 'Todo' })), /Two steps/);
  assert.match(edit((f) => (f.edges = f.edges.filter((e) => e.from !== 'review'))), /leads nowhere/);
  assert.match(edit((f) => f.edges.push({ from: 'review', to: 'done', on: 'pass' })), /two outcomes/);
  assert.match(edit((f) => (f.edges.find((e) => e.on === 'done').on = '')), /one-word name/);
  assert.match(edit((f) => (f.edges.find((e) => e.on === 'fail').to = 'help')), /agent step or an end/);
  assert.match(edit((f) => (f.nodes.find((n) => n.id === 'work').prompt = ' ')), /no instructions/);
});

test('a flow may have more steps than the usual one', () => {
  const f = cleanFlow(flow);
  f.nodes.push({ id: 'qa', kind: 'agent', name: 'QA', column: { id: '6', name: 'QA' }, x: 0, y: 0, prompt: 'Test it.', model: '', worktree: false });
  f.edges.find((e) => e.on === 'pass').to = 'qa';
  f.edges.push({ from: 'qa', to: 'done', on: 'pass' }, { from: 'qa', to: 'work', on: 'fail' });
  assert.equal(flowProblem(f), undefined);
  assert.deepEqual(next(card({ node: 'qa', seen: {} }), done('Broken.\nRESULT: fail'), f), { do: 'go', to: 'work', on: 'fail', pr: undefined, body: 'Broken.' });
});

test('a working session is waited on', () => {
  assert.equal(next(card(), { ...done(''), status: 'running', activeRunId: 'r2' }, flow).do, 'wait');
  assert.equal(next(card({ seen: { work: 'r2' } }), done('RESULT: done'), flow).do, 'wait');
});

test('a result takes the card along the edge of that name', () => {
  assert.deepEqual(next(card(), done('PR: https://github.com/a/b/pull/1\nRESULT: done'), flow), { do: 'go', to: 'review', on: 'done', pr: 'https://github.com/a/b/pull/1', body: '' });
  assert.equal(next(card({ node: 'review' }), done('RESULT: pass'), flow).to, 'done');
  assert.equal(next(card({ node: 'review' }), done('No test.\nRESULT: fail'), flow).to, 'work');
  assert.deepEqual(next(card(), done('QUESTION: which?'), flow), { do: 'ask', question: 'which?' });
});

test('a reply without a result the step has needs help', () => {
  assert.equal(next(card(), done('All done!'), flow).do, 'help');
  assert.equal(next(card(), done('RESULT: pass'), flow).do, 'help');
  assert.equal(next(card(), done('RESULT: done', { replyRunId: 'r1' }), flow).do, 'help');
});

test('a session that fails, asks in the app, vanishes or goes silent needs help', () => {
  assert.equal(next(card(), done('', { status: 'failed' }), flow).do, 'help');
  assert.equal(next(card(), done('', { error: 'boom' }), flow).do, 'help');
  assert.equal(next(card(), done('', { pendingRequestCount: 1 }), flow).pending, true);
  assert.equal(next(card({ misses: 1 }), undefined, flow).do, 'wait');
  assert.equal(next(card({ misses: 5 }), undefined, flow).do, 'help');
  const sentAt = new Date(1000).toISOString();
  assert.equal(next(card({ seen: { work: 'r2' }, sentAt }), done(''), flow, 1000 + SILENCE_MS + 1).do, 'help');
  assert.equal(next(card({ seen: { work: 'r2' }, sentAt }), done(''), flow, 2000).do, 'wait');
});

test('only open, unskipped, untracked cards of the start column are taken, up to the room there is', () => {
  const c = (n, extra = {}) => ({ repo: 'a/b', number: n, column: '1', open: true, labels: [], ...extra });
  const cards = [c(1), c(2, { labels: ['Sloth: skip'] }), c(3, { open: false }), c(4, { column: 'x' }), c(5), c(6)];
  const got = pick(cards, new Set(['a/b#1']), { startColumn: '1', skipLabel: 'Sloth: skip', free: 1 });
  assert.deepEqual(got.map((x) => x.number), [5]);
  assert.deepEqual(pick(cards, new Set(), { startColumn: '1', skipLabel: 'Sloth: skip', free: 0 }), []);
});

test('cards waiting for a person hold no slot', () => {
  assert.equal(activeCount({ a: { node: 'work' }, b: { node: 'review' }, c: { node: 'work', help: 'question' } }), 2);
});

test('a step is told the card, its instructions and the results it may end with', () => {
  const text = first(flow, flow.nodes.find((n) => n.id === 'review'), { repo: 'a/b', number: 7, title: 'T', url: 'u', pr: 'https://github.com/a/b/pull/9' });
  assert.match(text, /Card: a\/b#7 — T/);
  assert.match(text, /gh pr diff https:\/\/github\.com\/a\/b\/pull\/9/);
  assert.match(text, /RESULT: pass\nRESULT: fail/);
  assert.match(text, /QUESTION: </);
});

const board = (id) => ({ id, fieldId: 'f', title: id });
const of = (name, extra = {}) => ({ project: `github.com/Acme/${name}`, board: board('b'), flow, ...extra });

test('settings fall back to defaults, and Sloth is ready only with a flow that runs', () => {
  const c = normalize({ maxActive: 0, pollSeconds: 'x', flows: [of('a', { flow: defaultFlow([]) })] });
  assert.equal(c.maxActive, 2);
  assert.equal(c.pollSeconds, 60);
  assert.equal(isConfigured(c), false);
  assert.equal(isConfigured(normalize({ flows: [of('a')] })), true);
});

test('a project has one flow, on a board projects may share, paused and resumed on its own', () => {
  const c = normalize({ flows: [of('a'), of('b', { paused: true }), of('A'), of('c', { flow: defaultFlow([]) }), of('d', { board: null }), { ...of('e'), project: 'D:/code/e' }] });
  assert.deepEqual(c.flows.map((f) => f.project), ['github.com/acme/a', 'github.com/acme/b', 'github.com/acme/c']);
  assert.deepEqual(runnable(c).map((f) => repoOf(f.project)), ['acme/a']);
  // Settings from when one switch paused everything, and a flow was switched on or off.
  assert.deepEqual(normalize({ paused: true, flows: [of('a')] }).flows.map((f) => f.paused), [true]);
  assert.deepEqual(normalize({ flows: [of('a', { enabled: false }), of('b')] }).flows.map((f) => f.paused), [true, false]);
});

test('a batch launcher is run through cmd with its arguments quoted', { skip: process.platform !== 'win32' }, () => {
  const s = spawnArgs('C:\\x y\\t3.cmd', ['thread', 'show', 'mcp:1', '--title', 'a "b" c']);
  assert.equal(s.args.at(-1), '""C:\\x y\\t3.cmd" thread show mcp:1 --title "a b c""');
  assert.deepEqual(spawnArgs('gh', ['a b']).args, ['a b']);
});
