/**
 * Runs inside Sloth's T3 Code window, in the same world as `project.js`, and adds a page to T3 Code's
 * settings: a "Limits" row in the sidebar, after Projects, and — while it is picked — the page in the
 * settings pane, in place of T3 Code's. On it: how much Sloth does at once, and when it asks a person —
 * what holds for every flow, where a flow itself is on its project's page.
 *
 * T3 Code itself is untouched. The row is a copy of one of its own rows, so it looks like them; its page
 * is hidden, not removed, and comes back with any other row. If the settings ever change shape so that the
 * row cannot be added, it is simply not there.
 */
(() => {
  if (window.slothPage) return;
  window.slothPage = true;

  const call = window.sloth.call;
  const NAV = 'nav[data-workspace-area="settings-nav"]';
  const PANE = '[data-workspace-area="settings"]';
  const ROW = 'button[data-settings-section]';
  const CRUMB = '[aria-label="Settings breadcrumb"] [aria-current="page"]';
  const NAME = 'Limits';
  const ICON = '<path d="m12 14 4-4"></path><path d="M3.34 19a10 10 0 1 1 17.32 0"></path>';
  const NUMBERS = [
    ['maxActive', 'Cards at once', 'How many cards agents work at the same time, over all projects. Cards waiting for a person do not count.', 1, 20],
    ['maxVisits', 'Rounds', 'How often a card may come to the same step — a review sending work back, say — before a person is asked.', 1, 20],
    ['pollSeconds', 'Check the boards every', 'Seconds between two looks at the boards and the sessions.', 15, 3600],
  ];
  const $ = (selector, root = document) => root.querySelector(selector);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };

  /** True while this page is the one picked. */
  let active = false;
  /** The address the page was picked on: going anywhere else leaves it. */
  let home = '';
  /** The page: `{ root, refresh }`, built when first shown. `refresh` fills in the limits as they are now. */
  let page = null;
  let queued = false;

  // ——— The page ———

  function build() {
    const limits = el('div', { className: 'card' });
    const numbers = NUMBERS.map(([id, title, hint, min, max]) => {
      const input = el('input', { type: 'number', min, max, ariaLabel: title });
      // What was typed is saved as what Sloth made of it: a number out of range comes back as the nearest allowed.
      input.addEventListener('change', async () => (input.value = (await call('save', { [id]: input.value })).config[id]));
      limits.append(el('div', { className: 'row' }, el('div', {}, el('h3', { textContent: title }), el('p', { textContent: hint })), el('div', { className: 'ctl' }, input)));
      return [id, input];
    });
    const refresh = async () => {
      const config = await call('config');
      for (const [id, input] of numbers) if (input !== document.activeElement) input.value = config[id];
    };
    return { root: el('div', { className: 'sloth sloth-page' }, limits), refresh };
  }

  // ——— Its row in T3 Code's sidebar, and its place in the pane ———

  /** Adds the row if it is not there. False while the settings are closed, or have no place for it. */
  function addRow() {
    const nav = $(NAV);
    if (!nav) return false;
    if ($('[data-sloth-page]', nav)) return true;
    const projects = $(`${ROW}[data-settings-section="/settings/projects"]`, nav);
    const model = projects?.closest('li') ?? projects;
    if (!model?.parentElement) return false;
    const copy = model.cloneNode(true);
    const button = copy.matches(ROW) ? copy : $(ROW, copy);
    button.removeAttribute('data-settings-section');
    button.setAttribute('data-sloth-page', '');
    button.setAttribute('data-active', 'false');
    const label = $('span', button);
    if (label) label.textContent = NAME;
    const svg = $('svg', button);
    if (svg) svg.innerHTML = ICON;
    button.addEventListener('click', () => show(true));
    model.after(copy);
    return true;
  }

  const set = (node, value) => node.getAttribute('data-active') !== value && node.setAttribute('data-active', value);

  /** Makes the settings match `active`: the row picked, the breadcrumb, and whose page the pane shows. */
  function apply() {
    queued = false;
    const pane = $(PANE);
    const body = pane && $('[data-settings-page-scroll]', pane);
    if (!addRow() || !body || (active && location.href !== home)) active = false;
    const mine = $(`${NAV} [data-sloth-page]`);
    if (mine) set(mine, String(active));
    for (const b of document.querySelectorAll(`${NAV} ${ROW}`)) {
      if (active) set(b, 'false');
      else if (location.pathname.startsWith(b.getAttribute('data-settings-section'))) set(b, 'true');
    }
    // The breadcrumb's text node is T3 Code's: its value is changed, the node is kept.
    const crumb = pane && $(CRUMB, pane)?.firstChild;
    if (crumb?.nodeType === Node.TEXT_NODE) {
      const holder = crumb.parentElement;
      if (active && crumb.nodeValue !== NAME) {
        holder.dataset.slothWas = crumb.nodeValue;
        crumb.nodeValue = NAME;
      } else if (!active && holder.dataset.slothWas && crumb.nodeValue === NAME) {
        crumb.nodeValue = holder.dataset.slothWas;
        delete holder.dataset.slothWas;
      }
    }
    for (const open of document.querySelectorAll('[data-sloth-open]')) if (!active || open !== body) open.removeAttribute('data-sloth-open');
    if (!active) {
      page?.root.remove();
      return;
    }
    // T3 Code's page stays where it is, hidden; this one is put beside it.
    page ??= build();
    if (page.root.parentElement !== body) {
      body.append(page.root);
      body.scrollTop = 0;
      page.refresh().catch(() => undefined);
    }
    if (!body.hasAttribute('data-sloth-open')) body.setAttribute('data-sloth-open', '');
  }

  function later() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(apply);
  }

  function show(on) {
    active = on;
    home = location.href;
    apply();
  }

  new MutationObserver(later).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-active'] });
  window.addEventListener('popstate', later);
  // Picking one of T3 Code's own rows leaves the page.
  document.addEventListener('click', (e) => e.target.closest?.(`${NAV} ${ROW}`) && setTimeout(() => show(false), 0), true);
  // Sloth's menu asks for the page: `inject.cjs` opens the settings, then says so.
  window.addEventListener('sloth-open-page', () => show(true));
  window.sloth.onChange(() => active && page?.refresh().catch(() => undefined));
  later();
})();
