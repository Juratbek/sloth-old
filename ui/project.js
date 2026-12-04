/**
 * Runs inside Sloth's T3 Code window, in a world of its own, and adds one section to a project's page in
 * T3 Code's settings: Flow — the GitHub board whose cards of this project Sloth works, whether it is working
 * or paused, and the flow as a map.
 *
 * T3 Code itself is untouched. The section is plain elements put after one of T3 Code's own sections, drawn
 * with Sloth's styles on T3 Code's colours; if the page ever changes shape so that there is nowhere to put
 * it, it is simply not there.
 */
(() => {
  if (window.slothProject) return;
  window.slothProject = true;

  const call = window.sloth.call;
  const PAGE = '[data-workspace-area="settings"] [data-settings-page-scroll]';
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const clean = (e) => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const SVG = 'http://www.w3.org/2000/svg';
  const GROW = '<path d="M15 3h6v6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/><path d="M9 21H3v-6"/>';
  const SHRINK = '<path d="m14 10 7-7"/><path d="M20 10h-6V4"/><path d="m3 21 7-7"/><path d="M4 14h6v6"/>';
  const KIND = { start: 'Start — where cards wait for Sloth', agent: 'Agent step — a session works the card', help: 'Needs help — where a card waits for a person', end: 'End — where Sloth lets go of the card' };
  const repoOf = (project) => /^github\.com\/([^/\s]+\/[^/\s]+)$/.exec(project.toLowerCase())?.[1] ?? null;

  let config = null;
  /** Every GitHub project the account can see: asked for once. */
  let boards;
  /** The Status field of each board looked at: `{ fieldId, options, flow }` — `flow` being the usual one on its columns. */
  const fields = new Map();
  /** The section showing: `{ project, root, refresh }`. */
  let view = null;
  let queued = false;

  /**
   * The providers T3 Code has ready, with their models — asked of T3 Code's server the way its own page
   * asks: one message on its socket. If that ever stops working, no models are offered and a step keeps
   * the project's default.
   */
  let catalog;
  function providersOf() {
    catalog ??= new Promise((resolve) => {
      const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n / 2))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?orchestrationProtocol=2`);
      const done = (list) => {
        clearTimeout(timer);
        if (!list.length) catalog = undefined; // asked again next time
        resolve(list);
        ws.close();
      };
      const timer = setTimeout(() => done([]), 8000);
      let text = '';
      ws.onopen = () => ws.send(JSON.stringify({ _tag: 'Request', id: 0, tag: 'subscribeServerConfig', payload: {}, traceId: hex(32), spanId: hex(16), sampled: false, headers: [] }));
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        // A long message may come in parts: the first is marked, the rest follow.
        text = e.data.startsWith('\x1e') ? e.data.slice(1) : text + e.data;
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }
        text = '';
        const list = message?.values?.[0]?.config?.providers;
        if (!Array.isArray(list)) return;
        done(
          list
            .filter((p) => p.enabled && p.status === 'ready' && p.models?.length)
            .map((p) => ({
              id: p.instanceId,
              name: p.displayName,
              models: p.models.map((m) => ({ id: m.slug, name: m.name, option: m.capabilities?.optionDescriptors?.find((o) => o.type === 'select' && o.options?.length) })),
            })),
        );
      };
      ws.onerror = ws.onclose = () => done([]);
    });
    return catalog;
  }

  async function fieldOf(id) {
    if (!fields.has(id)) {
      const field = await call('columns', id).catch(() => null);
      if (!field) return null;
      fields.set(id, field);
    }
    return fields.get(id);
  }

  const row = (title, hint, control) => {
    const h = el('h3', { textContent: title });
    const p = el('p', { textContent: hint });
    return { node: el('div', { className: 'row' }, el('div', {}, h, p), el('div', { className: 'ctl' }, control)), h, p };
  };

  function build(project) {
    const me = { project, refresh: () => undefined };
    const alive = () => view === me;
    const flowOf = () => config?.flows.find((f) => f.project === project);

    const open = el('button', { className: 'ghost', textContent: 'Open board on GitHub', hidden: true });
    const remove = el('button', { className: 'ghost danger', textContent: 'Remove flow', hidden: true });
    const head = el('div', { className: 'head inline' }, el('h2', { textContent: 'Flow' }), open, remove);
    const note = el('p', { className: 'empty', hidden: true });
    const say = (text) => {
      note.hidden = !text;
      note.textContent = text ?? '';
    };

    if (!repoOf(project)) {
      say('Sloth works the cards of a GitHub repository, and this project has none.');
      me.root = el('div', { className: 'sloth' }, el('section', {}, head, el('div', { className: 'card' }, note)));
      return me;
    }

    const board = el('select', { ariaLabel: 'GitHub project' }, el('option', { value: '', textContent: 'Loading…' }));
    const boardRow = row('Board', 'The GitHub project whose cards of this repository Sloth works. Its Status columns become the steps.', board);
    const working = el('button', { className: 'switch', role: 'switch', ariaChecked: 'false', ariaLabel: 'Working' }, el('i'));
    const stateLabel = el('span', { className: 'tag' });
    const workRow = row('Status', '', working);
    working.before(stateLabel);
    workRow.node.hidden = true;

    const state = el('span');
    const reset = el('button', { className: 'ghost', textContent: 'Reset' });
    // A step is a column of the board: adding one is picking a column that is not on the map yet.
    const addStep = el('select', { className: 'ghost', ariaLabel: 'Add step' });
    const drawAdd = () => {
      const left = editor.unused();
      addStep.replaceChildren(el('option', { value: '', textContent: '+ Add step' }), ...left.map((o) => el('option', { value: o.id, textContent: o.name })));
      addStep.disabled = !left.length;
      addStep.title = left.length ? 'Put a column of the board on the map' : 'Every column of the board is on the map';
    };
    const glyph = document.createElementNS(SVG, 'svg');
    glyph.setAttribute('viewBox', '0 0 24 24');
    const full = el('button', { className: 'ghost icon' }, glyph);
    const canvas = el('div', { className: 'canvas' });
    const dashed = el('i', { className: 'dashed' });
    const map = el(
      'div',
      { className: 'card map', hidden: true },
      el('div', { className: 'bar' }, el('span', { textContent: 'Drag a step to move it. Drag its dot onto another step to connect them.' }), state, reset, addStep, full),
      canvas,
      el('div', { className: 'legend' }, el('span', {}, el('i'), 'Outcome'), el('span', {}, dashed, 'Question or stuck — back once answered')),
    );

    // The selected step is edited in the map's own card, under the map — as T3 Code shows a selected environment.
    const stepTitle = el('h3');
    const stepKind = el('p');
    const deleteStep = el('button', { className: 'ghost danger', textContent: 'Delete step' });
    const panel = el('div', { className: 'rows' });
    const stepGlyph = el('span', { className: 'glyph' });
    const step = el('div', { className: 'detail', hidden: true }, el('div', { className: 'detail-head' }, stepGlyph, el('div', {}, stepTitle, stepKind), deleteStep), panel);
    map.append(step);

    me.root = el('div', { className: 'sloth' }, el('section', {}, head, el('div', { className: 'card inline' }, boardRow.node, workRow.node, note), map));

    let timer;
    const editor = window.createFlowEditor({
      canvas,
      panel,
      onChange: () => {
        drawAdd();
        clearTimeout(timer);
        timer = setTimeout(saveFlow, 500);
      },
      onSelect: (s) => {
        step.hidden = !s;
        if (!s) return;
        stepTitle.textContent = s.name || 'Step';
        stepKind.textContent = KIND[s.kind] ?? '';
        const glyph = canvas.querySelector('.box.selected .icon svg');
        if (glyph) stepGlyph.replaceChildren(glyph.cloneNode(true));
      },
    });

    /** Saves the map as soon as it can run; until then says what is missing, and the flow last saved stays in use. */
    async function saveFlow() {
      const f = flowOf();
      if (!f || !alive()) return;
      const flow = editor.get();
      const wrong = await call('check', flow);
      state.className = wrong ? 'warn' : '';
      if (wrong) {
        state.textContent = `Not saved: ${wrong}`;
        return;
      }
      config = (await call('setFlow', project, { board: f.board, flow })).config;
      state.textContent = 'Saved';
    }

    /** The parts that follow what Sloth is doing: working or paused, and how many cards. */
    function drawState(status) {
      const f = flowOf();
      open.hidden = !f?.board.url;
      remove.hidden = !f;
      workRow.node.hidden = !f;
      if (!f) return;
      const s = status?.flows.find((x) => x.project === project);
      const cards = (status?.cards ?? []).filter((c) => c.project === project);
      const waiting = cards.filter((c) => c.help).length;
      working.ariaChecked = String(!f.paused);
      stateLabel.textContent = f.paused ? 'Paused' : 'Working';
      workRow.p.textContent = f.paused
        ? 'Sloth takes no cards of this project and moves none while its flow is paused. Sessions already running carry on.'
        : s?.problem
          ? `Not working yet: ${s.problem}`
          : `Sloth takes this project's cards from the start column. ${cards.length - waiting} in progress${waiting ? `, ${waiting} waiting for a person` : ''}.`;
    }

    function drawBoards() {
      const f = flowOf();
      const list = (boards ?? []).map((b) => ({ id: b.id, name: `${b.owner} / ${b.title}` }));
      if (f && !list.some((o) => o.id === f.board.id)) list.unshift({ id: f.board.id, name: `${f.board.owner} / ${f.board.title}` });
      board.replaceChildren(...[{ id: '', name: boards ? 'No board' : 'Loading…' }, ...list].map((o) => el('option', { value: o.id, textContent: o.name })));
      board.value = f?.board.id ?? '';
    }

    /** Draws the flow anew: its board, and its map from what is saved. */
    async function drawFlow() {
      const f = flowOf();
      drawBoards();
      drawState(await call('status'));
      map.hidden = !f;
      if (!f) {
        step.hidden = true;
        return;
      }
      const field = await fieldOf(f.board.id);
      if (!alive() || flowOf() !== f) return;
      editor.set(f.flow, field?.options ?? f.flow.nodes.map((n) => n.column).filter(Boolean));
      drawAdd();
      state.textContent = '';
      if (!field) say('Could not read this board’s columns from GitHub just now.');
    }

    board.addEventListener('change', async () => {
      const b = boards?.find((x) => x.id === board.value);
      say('');
      if (!b) {
        board.value = flowOf()?.board.id ?? '';
        return;
      }
      const field = await fieldOf(b.id);
      if (!field) {
        say('That GitHub project has no Status field, so there are no columns to work on.');
        board.value = flowOf()?.board.id ?? '';
        return;
      }
      config = (await call('setFlow', project, { board: { id: b.id, number: b.number, owner: b.owner, title: b.title, url: b.url, fieldId: field.fieldId }, flow: field.flow })).config;
      if (!alive()) return;
      await drawFlow();
      // A board whose columns have names Sloth does not know starts with part of the usual flow, or none of it.
      const wrong = await call('check', field.flow);
      if (wrong && alive()) say(`${wrong} Put the board’s columns on the map with “+ Add step”, give each its type, and connect them.`);
    });
    working.addEventListener('click', async () => {
      const f = flowOf();
      if (!f) return;
      await call('pause', project, !f.paused);
      await me.refresh();
    });
    open.addEventListener('click', () => call('openBoard', project));
    remove.addEventListener('click', async () => {
      config = (await call('removeFlow', project)).config;
      say('');
      if (alive()) await drawFlow();
    });
    reset.addEventListener('click', async () => {
      const field = await fieldOf(flowOf()?.board.id);
      if (!field) return;
      editor.set(field.flow, field.options);
      drawAdd();
      saveFlow();
    });
    addStep.addEventListener('change', () => {
      editor.add(addStep.value);
      addStep.value = '';
    });

    /** Full screen and back. Shown as a popover, the section fills the window wherever it sits in T3 Code's page. */
    function setFull(on) {
      if (on === me.root.classList.contains('full')) return;
      if (on) {
        me.root.setAttribute('popover', 'manual');
        me.root.showPopover();
      } else {
        me.root.hidePopover();
        me.root.removeAttribute('popover');
      }
      me.root.classList.toggle('full', on);
      glyph.innerHTML = on ? SHRINK : GROW;
      full.title = full.ariaLabel = on ? 'Exit full screen' : 'Full screen';
      editor.redraw();
    }
    me.full = () => me.root.classList.contains('full');
    me.leave = () => setFull(false);
    // The map sizes itself to the room it has, which changes with the window and with the step beside it.
    new ResizeObserver(() => editor.redraw()).observe(canvas);
    glyph.innerHTML = GROW;
    full.title = full.ariaLabel = 'Full screen';
    full.addEventListener('click', () => setFull(!me.full()));
    deleteStep.addEventListener('click', () => editor.remove());

    /** Sloth did something, or the flow was paused or resumed elsewhere: the state is read again, the map is left alone. */
    me.refresh = async () => {
      const [next, status] = await Promise.all([call('config'), call('status')]);
      if (!alive()) return;
      config = next;
      drawState(status);
    };

    providersOf().then((list) => alive() && editor.models(list));
    (async () => {
      config = await call('config');
      if (!alive()) return;
      await drawFlow();
      try {
        boards ??= await call('boards');
      } catch (e) {
        boards = undefined;
        if (alive()) say(`Could not list your GitHub projects: ${clean(e)}`);
      }
      if (alive()) drawBoards();
    })();
    return me;
  }

  /** The project whose page is showing, and the section of T3 Code's the flow goes after. */
  function where() {
    if (location.pathname !== '/settings/projects') return null;
    const project = new URLSearchParams(location.search).get('project');
    const after = document.querySelector(`${PAGE} section#project-defaults`) ?? document.querySelector(`${PAGE} section#project-overview`);
    return project && after ? { project, after } : null;
  }

  function sync() {
    queued = false;
    const at = where();
    if (!at || at.project !== view?.project) {
      view?.root.remove();
      view = at ? build(at.project) : null;
    }
    if (view && view.root.previousElementSibling !== at.after) at.after.after(view.root);
  }

  function later() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(sync);
  }

  new MutationObserver(later).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', later);
  // Escape leaves full screen — and only that: T3 Code would close its settings on it.
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return;
      // Typing a line's name: Escape drops what was typed, and nothing else.
      if (e.target.matches?.('.sloth input.pill')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.target.dispatchEvent(new CustomEvent('cancel'));
        return;
      }
      if (!view?.full?.()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      view.leave();
    },
    true,
  );
  window.sloth.onChange(() => view?.refresh().catch(() => undefined));
  later();
})();
