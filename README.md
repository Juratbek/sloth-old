# Sloth

Sloth works a GitHub project board for you. It takes cards from one column, has an agent work each one, and
moves the card along a flow you draw:

```
Todo → In Progress → Code Review → Completed
            ↕              ↕
        Sloth needs help
```

It is a thin layer beside [T3 Code](https://t3.codes): Sloth runs its own T3 Code server, with its own data
folder, and drives it through the `t3` command. Nothing of T3 Code is bundled or changed, so every T3 Code
update arrives on its own — and Sloth's sessions never show up in the T3 Code you use yourself.

## What you need

- **T3 Code**, opened once, with a provider signed in.
- **Git** and the **GitHub CLI**, signed in: `gh auth login`, then `gh auth setup-git`.
- A GitHub Projects board with a Status field.

## Using it

The window is Sloth's T3 Code — every card's sessions are there to watch or step into. Add your project to
it, open **Settings → Projects**, pick the project, and under **Flow** pick its board. A flow starts paused:
switch it to Working when it looks right. Closing the window leaves Sloth working in the tray; **Quit** in
the tray stops it.

- **A flow per project** — each project has its own flow and its own pause switch. A flow works the cards of
  its project's repository on the board it names; projects may share a board.
- **Settings → Limits** — how many cards are worked at once, and when a person is asked.

- **Data folder** — repositories, worktrees and sessions live here. Put it on any disk.
- **Cards at once** — how many cards agents work at the same time. Cards waiting for a person do not count.
- A card labelled `Sloth: skip` is left alone.

## The flow

The flow is a graph on the project's page in Settings. A box is a column of the board:

| Type | What it is |
| --- | --- |
| Start | Where cards wait for Sloth. |
| Agent step | A step an agent session works: its instructions, its model, and whether it gets its own worktree. |
| Needs help | Where a card waits for a person. Any step sends a card here when its session has a question or is stuck; it returns to that step when someone answers on the issue or moves the card back. |
| End | Where Sloth lets go of the card. |

An arrow leaving an agent step is an **outcome**. The session ends its reply with `RESULT: <outcome>` and the
card follows the arrow of that name — so a review step with `pass → Completed` and `fail → In Progress` is
all it takes to send failed work back. Add a step (QA, say) by adding a box and pointing arrows at it.

In a step's instructions, `{repo}` `{number}` `{title}` `{url}` and `{pr}` stand for the card and its pull request.

## Developing

```
pnpm install
pnpm start      # run the app
pnpm test       # the flow's decisions, no I/O
pnpm dist       # Windows installer in dist/
```

- `src/flow.js` — the graph and every decision on it; pure.
- `src/watcher.js` — the loop that carries the decisions out.
- `src/t3.js`, `src/board.js` — T3 Code and GitHub, through their CLIs.
- `src/main.js` — the Electron shell.
- `src/inject.cjs`, `ui/project.js`, `ui/flow.js` — a project's Flow section in T3 Code's settings, with the flow editor.
- `ui/page.js` — the Limits page in T3 Code's settings.
