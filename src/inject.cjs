const { contextBridge, ipcRenderer } = require('electron');

/**
 * Runs inside Sloth's T3 Code window. T3 Code itself is untouched — this is the stock app, and it updates
 * on its own. What Sloth adds to its settings — a Flow section on every project's page, and a Limits
 * page — is drawn by `ui/project.js` and `ui/page.js`, in a world of their own that T3 Code's scripts
 * cannot reach; they talk to Sloth through what is handed over here. This file also takes the window to a
 * place in the settings when Sloth asks for it.
 */
((ipc) => {
  // Only T3 Code's own pages: not the notes Sloth shows while it starts.
  if (!/^https?:$/.test(location.protocol)) return;
  contextBridge.exposeInIsolatedWorld(1001, 'sloth', {
    call: (name, ...args) => ipc.invoke(`sloth:${name}`, ...args),
    onChange: (fn) => ipc.on('sloth:changed', () => fn()),
  });

  const NAV = 'nav[data-workspace-area="settings-nav"]';
  const wait = () => new Promise((r) => setTimeout(r, 100));
  const go = (path) => {
    history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  /**
   * Opens a place in T3 Code's settings: `{ project }` is a project's page — where its flow is — or, for
   * '', the list of projects; `{ page: true }` is the Limits page.
   */
  async function open(where) {
    // A window being signed in sits on T3 Code's pairing page for a moment, then loads anew.
    for (let i = 0; i < 300 && location.pathname.startsWith('/pair'); i++) await wait();
    if (location.pathname.startsWith('/pair')) return;
    if (where.page) {
      if (!document.querySelector(NAV)) go('/settings/general');
    } else {
      go(`/settings/projects${where.project ? `?project=${encodeURIComponent(where.project)}` : ''}`);
    }
    // Told only once the settings are really up: a window not signed in yet is asked again after it is.
    for (let i = 0; i < 100 && !document.querySelector(NAV); i++) await wait();
    if (!document.querySelector(NAV)) return;
    if (where.page) window.dispatchEvent(new Event('sloth-open-page'));
    ipc.send('sloth:opened');
  }

  ipc.on('sloth:open', (_e, where) => open(where));
  const start = () => {
    // The window's own buttons sit on the page: Sloth is told whether it is dark, to draw them light or dark.
    const theme = () => ipc.send('sloth:dark', document.documentElement.classList.contains('dark'));
    new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    theme();
    ipc.invoke('sloth:want').then((where) => where && open(where));
  };
  if (document.body) start();
  else window.addEventListener('DOMContentLoaded', start);
})(ipcRenderer);
