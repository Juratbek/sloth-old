/**
 * The flow editor: the task flow as a map of steps. A step is a column of the board, and is called what the
 * column is called; a line is an outcome of the step it leaves. Steps are dragged to lay the map out, a
 * line is drawn by dragging from a step's dot onto another step, and the selected step is edited in the
 * card below the map.
 */
(() => {
  const W = 160;
  const H = 52;
  const SVG = 'http://www.w3.org/2000/svg';
  const KIND = { start: 'Start', agent: 'Agent step', help: 'Needs help', end: 'End' };
  const ICON = {
    start: '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>',
    agent: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
    help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
    end: '<path d="M20 6 9 17l-5-5"/>',
  };
  const SUGGEST = ['done', 'pass', 'fail', 'next', 'other'];

  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const svg = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };
  const icon = (kind) => {
    const s = svg('svg', { viewBox: '0 0 24 24' });
    s.innerHTML = ICON[kind];
    return el('span', { className: 'icon' }, s);
  };

  /** Where a line may leave or reach a step: the point, and the way it heads from there. */
  const SIDE = {
    right: (n) => [n.x + W, n.y + H / 2, 1, 0],
    left: (n) => [n.x, n.y + H / 2, -1, 0],
    top: (n) => [n.x + W / 2, n.y, 0, -1],
    bottom: (n) => [n.x + W / 2, n.y + H, 0, 1],
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const curve = (a, from, b, to, reach) => {
    const [x1, y1, dx1, dy1] = SIDE[from](a);
    const [x2, y2, dx2, dy2] = SIDE[to](b);
    return [x1, y1, x1 + dx1 * reach, y1 + dy1 * reach, x2 + dx2 * reach, y2 + dy2 * reach, x2, y2];
  };
  const at = (p, t, i) => (1 - t) ** 3 * p[i] + 3 * (1 - t) ** 2 * t * p[i + 2] + 3 * (1 - t) * t * t * p[i + 4] + t ** 3 * p[i + 6];
  /** True when a curve runs through one of `steps`. */
  const crosses = (p, steps) => {
    for (let t = 0.05; t < 1; t += 0.05) {
      const [x, y] = [at(p, t, 0), at(p, t, 1)];
      if (steps.some((n) => x > n.x - 8 && x < n.x + W + 8 && y > n.y - 8 && y < n.y + H + 8)) return true;
    }
    return false;
  };

  /**
   * The curve of a line from step `a` to step `b`, and the point its label sits at. It takes the short way
   * — side to side, or down, or up — unless another step is in it; then it arcs under or over the row.
   */
  function route(a, b, others) {
    const ways = [];
    if (b.x >= a.x + W) ways.push(curve(a, 'right', b, 'left', clamp((b.x - a.x - W) / 2, 20, 80)));
    if (b.y >= a.y + H) ways.push(curve(a, 'bottom', b, 'top', clamp((b.y - a.y - H) / 2, 20, 80)));
    if (b.y + H <= a.y) ways.push(curve(a, 'top', b, 'bottom', clamp((a.y - b.y - H) / 2, 20, 80)));
    const lift = clamp(Math.abs(b.x - a.x) / 4, 60, 110);
    for (const reach of [lift, lift + 70, lift + 150]) ways.push(curve(a, 'bottom', b, 'bottom', reach), curve(a, 'top', b, 'top', reach));
    const p = ways.find((w) => !crosses(w, others)) ?? ways[0];
    return { d: `M${p[0]},${p[1]} C${p[2]},${p[3]} ${p[4]},${p[5]} ${p[6]},${p[7]}`, x: at(p, 0.5, 0), y: at(p, 0.5, 1) };
  }

  /** The dashed line from a step to the needs-help step. */
  function helpRoute(a, h) {
    const below = h.y > a.y;
    const [x1, y1, x2, y2] = [a.x + W * 0.3, below ? a.y + H : a.y, h.x + W / 2, below ? h.y : h.y + H];
    const bend = below ? 36 : -36;
    return `M${x1},${y1} C${x1},${y1 + bend} ${x2},${y2 - bend} ${x2},${y2}`;
  }

  /**
   * @param canvas   where the map is drawn
   * @param panel    where the selected step's rows go
   * @param onChange called after every edit
   * @param onSelect called with the selected step, or undefined
   */
  window.createFlowEditor = ({ canvas, panel, onChange = () => undefined, onSelect = () => undefined }) => {
    let flow = { nodes: [], edges: [] };
    let options = [];
    let selected = null;
    /** The providers T3 Code has ready: `{ id, name, models: [{ id, name, option }] }`, `option` being the one choice a model offers — its reasoning effort. */
    let providers = [];
    /** True while the name of a line is being typed on the map. */
    let editing = false;
    const lines = svg('svg', { class: 'lines' });
    const boxes = el('div', { className: 'boxes' });
    /** The line being drawn from a step's dot: on top of the steps, so it is seen all the way. */
    const wire = svg('svg', { class: 'lines wire' });
    canvas.replaceChildren(lines, boxes, wire);
    // A click on the map itself, not on a step, lets go of the selected one.
    canvas.addEventListener('pointerdown', (ev) => {
      if (!selected || ev.target.closest('.box, .pill')) return;
      selected = null;
      draw();
    });

    const byId = (id) => flow.nodes.find((n) => n.id === id);
    const out = (id) => flow.edges.filter((e) => e.from === id);
    /** The line under a step's name: its type. */
    const sub = (n) => (n.column ? KIND[n.kind] : `${KIND[n.kind]} · no column`);
    const changed = () => {
      draw();
      onChange();
    };

    function drawLines(pending) {
      if (editing) return;
      const w = Math.max(canvas.clientWidth, ...flow.nodes.map((n) => n.x + W + 20));
      const h = Math.max(canvas.clientHeight, ...flow.nodes.map((n) => n.y + H + 40));
      boxes.style.width = `${w}px`;
      boxes.style.height = `${h}px`;
      for (const layer of [lines, wire]) {
        layer.setAttribute('width', w);
        layer.setAttribute('height', h);
      }
      const defs = svg('defs');
      const marker = svg('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 5, markerHeight: 5, orient: 'auto-start-reverse' });
      marker.append(svg('path', { d: 'M0,0 L10,5 L0,10 z', class: 'head-end' }));
      defs.append(marker);
      lines.replaceChildren(defs);
      for (const old of boxes.querySelectorAll('.pill')) old.remove();
      const help = flow.nodes.find((n) => n.kind === 'help');
      // With a step selected, only the lines that touch it stay bright.
      const dim = (...ids) => (byId(selected) && !ids.includes(selected) ? ' dim' : '');
      if (help) for (const n of flow.nodes) if (n.kind === 'agent') lines.append(svg('path', { d: helpRoute(n, help), class: `line dashed${dim(n.id, help.id)}` }));
      for (const e of flow.edges) {
        const [a, b] = [byId(e.from), byId(e.to)];
        if (!a || !b) continue;
        const r = route(a, b, flow.nodes.filter((n) => n !== a && n !== b));
        lines.append(svg('path', { d: r.d, class: `line${dim(e.from, e.to)}`, 'marker-end': 'url(#arrow)' }));
        if (!e.on) continue;
        // An outcome is named on its line: a click on the name changes it, and a line with no name is gone.
        const pill = el('span', { className: `pill${dim(e.from, e.to)}`, textContent: e.on, role: 'button', tabIndex: 0, title: 'Click to rename this outcome. Clear the name to remove the line.' });
        pill.addEventListener('pointerdown', (ev) => ev.stopPropagation());
        pill.addEventListener('click', () => rename(e, pill));
        pill.addEventListener('keydown', (ev) => ev.key === 'Enter' && rename(e, pill));
        pill.style.left = `${r.x}px`;
        pill.style.top = `${r.y}px`;
        boxes.append(pill);
      }
      wire.replaceChildren(...(pending ? [svg('path', { d: `M${pending.x1},${pending.y1} L${pending.x2},${pending.y2}`, class: 'line pending' })] : []));
    }

    function rename(e, pill) {
      const box = el('input', { className: 'pill edit', value: e.on, spellcheck: false, ariaLabel: 'Outcome' });
      box.style.left = pill.style.left;
      box.style.top = pill.style.top;
      let over = false;
      const done = (keep) => {
        if (over) return;
        over = true;
        editing = false;
        const name = box.value.trim().toLowerCase();
        if (!keep || name === e.on) return draw();
        if (name) e.on = name;
        else flow.edges.splice(flow.edges.indexOf(e), 1);
        changed();
      };
      box.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      box.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        done(ev.key === 'Enter');
      });
      box.addEventListener('cancel', () => done(false));
      box.addEventListener('blur', () => done(true));
      editing = true;
      pill.replaceWith(box);
      box.focus();
      box.select();
    }

    function draw() {
      boxes.replaceChildren(
        ...flow.nodes.map((n) => {
          const box = el(
            'div',
            { className: `box ${n.kind}${n.id === selected ? ' selected' : byId(selected) ? ' dim' : ''}` },
            icon(n.kind),
            el('span', { className: 'text' }, el('strong', { textContent: n.name }), el('small', { textContent: sub(n) })),
          );
          box.dataset.id = n.id;
          box.style.left = `${n.x}px`;
          box.style.top = `${n.y}px`;
          box.addEventListener('pointerdown', (ev) => drag(ev, n, box));
          if (n.kind === 'start' || n.kind === 'agent') {
            const handle = el('i', { className: 'handle', title: 'Drag onto another step to connect' });
            handle.addEventListener('pointerdown', (ev) => connect(ev, n));
            box.append(handle);
          }
          return box;
        }),
      );
      drawLines();
      drawPanel();
    }

    function point(ev) {
      const r = boxes.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    }

    function track(move, done) {
      const up = (ev) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        done(ev);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    }

    function drag(ev, n, box) {
      if (ev.target.classList.contains('handle')) return;
      const start = point(ev);
      const [x0, y0] = [n.x, n.y];
      let moved = false;
      track(
        (e) => {
          const p = point(e);
          n.x = Math.max(0, Math.round(x0 + p.x - start.x));
          n.y = Math.max(0, Math.round(y0 + p.y - start.y));
          moved = true;
          box.style.left = `${n.x}px`;
          box.style.top = `${n.y}px`;
          drawLines();
        },
        () => {
          selected = n.id;
          draw();
          if (moved) onChange();
        },
      );
    }

    /** The steps a line from `n` may lead to: an agent step — or, from an agent step, an end. */
    const reach = (n) => flow.nodes.filter((t) => t.id !== n.id && (t.kind === 'agent' || (n.kind === 'agent' && t.kind === 'end')));

    function connect(ev, n) {
      ev.stopPropagation();
      const from = { x1: n.x + W, y1: n.y + H / 2 };
      // While a line is drawn, the steps it may end on stand out, and the one under the pointer is marked.
      const can = new Set(reach(n).map((t) => t.id));
      const under = (e) => {
        const id = document.elementFromPoint(e.clientX, e.clientY)?.closest('.box')?.dataset.id;
        return can.has(id) ? id : undefined;
      };
      canvas.classList.add('wiring');
      for (const box of boxes.querySelectorAll('.box')) box.classList.toggle('can', can.has(box.dataset.id) || box.dataset.id === n.id);
      track(
        (e) => {
          const p = point(e);
          const target = under(e);
          for (const box of boxes.querySelectorAll('.box')) box.classList.toggle('target', box.dataset.id === target);
          drawLines({ ...from, x2: p.x, y2: p.y });
        },
        (e) => {
          const target = under(e);
          canvas.classList.remove('wiring');
          if (target) addEdge(n, target);
          selected = n.id;
          changed();
        },
      );
    }

    function addEdge(n, to) {
      if (n.kind === 'start') {
        flow.edges = flow.edges.filter((e) => e.from !== n.id);
        flow.edges.push({ from: n.id, to, on: '' });
        return;
      }
      const used = new Set(out(n.id).map((e) => e.on));
      const on = SUGGEST.find((s) => !used.has(s)) ?? `outcome${used.size + 1}`;
      flow.edges.push({ from: n.id, to, on });
    }

    /** One row of the step's card: what it is on the left, its control on the right — or underneath when `stack`. */
    const row = (title, hint, control, stack = false) =>
      el('div', { className: stack ? 'row stack' : 'row' }, el('div', {}, el('h3', { textContent: title }), ...(hint ? [el('p', { textContent: hint })] : [])), el('div', { className: stack ? '' : 'ctl' }, control));
    const select = (items, value, onPick, label) => {
      const s = el('select', { ariaLabel: label }, ...items.map((o) => el('option', { value: o.id, textContent: o.name })));
      s.value = value ?? '';
      s.addEventListener('change', () => onPick(s.value));
      return s;
    };
    /** The two choices T3 Code gives for a model: which one, and — where the model has it — how hard it thinks. */
    function modelPicker(n) {
      const choices = providers.flatMap((p) => p.models.map((m) => ({ provider: p.id, group: p.name, ...m })));
      let at = choices.findIndex((c) => c.id === n.model && (!n.provider || c.provider === n.provider));
      // A model T3 Code does not list now — its provider signed out, say — is kept as it is.
      if (n.model && at < 0) at = choices.push({ provider: n.provider, group: '', id: n.model, name: n.model }) - 1;
      const groups = [...new Set(choices.map((c) => c.group))];
      const option = (c) => el('option', { value: String(choices.indexOf(c)), textContent: c.name });
      const model = el(
        'select',
        { ariaLabel: 'Model' },
        el('option', { value: '', textContent: 'Project default' }),
        ...(groups.length > 1 ? groups.map((g) => el('optgroup', { label: g || 'Other' }, ...choices.filter((c) => c.group === g).map(option))) : choices.map(option)),
      );
      model.value = at < 0 ? '' : String(at);
      model.addEventListener('change', () => {
        const c = choices[Number(model.value)];
        Object.assign(n, { provider: model.value ? c.provider : '', model: model.value ? c.id : '', options: [] });
        changed();
      });
      const wrap = el('div', { className: 'pair' }, model);
      const o = choices[at]?.option;
      if (o) {
        const now = (n.options ?? []).find((x) => x.id === o.id)?.value ?? '';
        wrap.append(select([{ id: '', name: `${o.label}: default` }, ...o.options.map((x) => ({ id: x.id, name: x.label }))], now, (v) => { n.options = v ? [{ id: o.id, value: v }] : []; onChange(); }, o.label));
      }
      return wrap;
    }

    function drawPanel() {
      const n = byId(selected);
      onSelect(n);
      if (!n) {
        panel.replaceChildren();
        return;
      }
      const rows = [
        row(
          'Type',
          'Start: where cards wait. Agent step: a session works the card. Needs help: where it waits for a person. End: where Sloth lets go.',
          select(Object.entries(KIND).map(([id, name]) => ({ id, name })), n.kind, (v) => {
            const first = out(n.id).slice(0, 1);
            n.kind = v;
            if (v === 'agent') Object.assign(n, { prompt: n.prompt ?? '', model: n.model ?? '', provider: n.provider ?? '', options: n.options ?? [], worktree: n.worktree ?? false });
            if (v !== 'agent') flow.edges = flow.edges.filter((e) => e.from !== n.id);
            if (v === 'start') flow.edges.push(...first.map((e) => ({ ...e, on: '' })));
            changed();
          }, 'Type'),
        ),
      ];

      if (n.kind === 'agent') {
        const text = el('textarea', { value: n.prompt ?? '', rows: 10, spellcheck: false, ariaLabel: 'Instructions' });
        text.addEventListener('input', () => {
          n.prompt = text.value;
          onChange();
        });
        rows.push(
          row('Model', 'The model this step’s sessions run on. Project default is the one under New threads, above.', modelPicker(n)),
          row(
            'Workspace',
            'Where this step’s sessions work. A step that changes code wants a new worktree: a branch of its own.',
            select([{ id: '', name: 'Current checkout' }, { id: 'worktree', name: 'New worktree' }], n.worktree ? 'worktree' : '', (v) => { n.worktree = v === 'worktree'; onChange(); }, 'Workspace'),
          ),
          row('Instructions', 'Sloth puts the card above these and the result lines below. {repo} {number} {title} {url} and {pr} stand for the card and its pull request.', text, true),
        );
        if (!out(n.id).length) rows.push(el('p', { className: 'empty', textContent: 'Drag this step’s dot onto the step a card goes to next. Each line is an outcome: the session ends its reply with “RESULT: <outcome>”, and the card follows the line of that name.' }));
      }
      if (n.kind === 'start' && !out(n.id).length) rows.push(el('p', { className: 'empty', textContent: 'Drag this step’s dot onto the agent step that takes its cards.' }));
      if (n.kind === 'help') rows.push(el('p', { className: 'empty', textContent: 'Every agent step sends a card here when its session has a question or gets stuck. The card goes back to that step when someone answers on the issue or moves it back.' }));
      panel.replaceChildren(...rows);
    }

    return {
      set(next, columns) {
        flow = JSON.parse(JSON.stringify(next ?? { nodes: [], edges: [] }));
        options = columns ?? [];
        selected = null;
        draw();
      },
      get: () => JSON.parse(JSON.stringify(flow)),
      /** The models to offer — see `providers`. */
      models(list) {
        providers = list ?? [];
        drawPanel();
      },
      /** The board's columns that are not on the map yet. */
      unused: () => options.filter((o) => !flow.nodes.some((n) => n.column?.id === o.id)),
      /** Puts a column of the board on the map, as a step of its name. */
      add(id) {
        const column = options.find((o) => o.id === id);
        if (!column) return;
        const y = Math.max(0, ...flow.nodes.map((n) => n.y + H + 28));
        const n = { id: `n${Date.now().toString(36)}`, kind: 'agent', name: column.name, column: { id: column.id, name: column.name }, x: 20, y, prompt: '', model: '', provider: '', options: [], worktree: false };
        flow.nodes.push(n);
        selected = n.id;
        changed();
      },
      remove() {
        if (!selected) return;
        flow.nodes = flow.nodes.filter((x) => x.id !== selected);
        flow.edges = flow.edges.filter((e) => e.from !== selected && e.to !== selected);
        selected = null;
        changed();
      },
      select(id) {
        selected = id;
        draw();
      },
      /** Draws again: the map sizes itself to the room it has, which it does not know while its page is hidden. */
      redraw: () => drawLines(),
    };
  };
})();
