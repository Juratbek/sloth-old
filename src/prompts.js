import { outcomes } from './flow.js';

/**
 * What Sloth says to the agents. A step's own instructions come from the flow; Sloth puts the card above
 * them and, below, the lines a reply must end with — which are the step's outcomes in the flow.
 */

const fill = (text, c) => text.replace(/\{(repo|number|title|url|pr)\}/g, (_m, k) => String(c[k] ?? `<no ${k} yet>`));

/** How a reply has to end for Sloth to know where the card goes next. */
export function ending(flow, node) {
  return `If you cannot go on without a decision only a person can make, do not guess: stop and end your last message with
QUESTION: <what you need to know>

Otherwise end your last message with exactly one of these lines:
${outcomes(flow, node.id).map((o) => `RESULT: ${o}`).join('\n')}
If you opened a pull request in this step, put this line just above it:
PR: <pull request url>`;
}

/** The first message of a step's session. */
export const first = (flow, node, c) => `You are Sloth, working the step "${node.name}" of a card on a project board, on your own. Nobody is watching this session, so never wait for approval.

Card: ${c.repo}#${c.number} — ${c.title}
${c.url}${c.pr ? `\nPull request: ${c.pr}` : ''}

${fill(node.prompt, c).trim()}

${ending(flow, node)}`;

/** The card is on this step again: what the step it came from said. */
export const back = (flow, node, from, body) => `The card is back with you from the step "${from.name}", which said:

${body || '(nothing)'}

Do your step again from there.

${ending(flow, node)}`;

export const answered = (flow, node, answers) => `People answered on the issue:

${answers.map((a) => `@${a.author}: ${a.body}`).join('\n\n')}

Carry on from there.

${ending(flow, node)}`;

export const resumed = (flow, node) => `The card was moved back for you to carry on. Use your best judgement on anything still open.

${ending(flow, node)}`;
