import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell } from 'electron';
import * as board from './board.js';
import { dirs, isConfigured, load, save } from './config.js';
import { cleanFlow, defaultFlow, flowProblem } from './flow.js';
import { T3, locate } from './t3.js';
import { Watcher } from './watcher.js';

/**
 * The Sloth app: a window on Sloth's own T3 Code — with a Flow section added to every project's settings,
 * and a Limits page — a tray icon, and the watcher running behind them. Closing the window leaves Sloth working; Quit in the
 * tray stops it.
 */

const here = (...p) => path.join(app.getAppPath(), ...p);
if (process.env.SLOTH_CONFIG_DIR) app.setPath('userData', process.env.SLOTH_CONFIG_DIR);
const configFile = path.join(app.getPath('userData'), 'config.json');
/** The world of T3 Code's page the Flow section runs in: its own, apart from T3 Code's scripts. */
const WORLD = 1001;
/**
 * The window as T3 Code's own app has it: no title bar, and the window's buttons drawn over the top bar of
 * the page — which T3 Code's page makes room for by itself. Not on a Mac, where its page would need telling.
 */
const overlay = (dark) => ({ color: '#01000000', height: 40, symbolColor: dark ? '#f8fafc' : '#1f2937' });
const FRAME = process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden', titleBarOverlay: overlay(true) };
const nameOf = (f) => f.project.split('/').pop();

let config = load(configFile);
// The browser's cache is the one heavy thing Electron keeps: it goes with the rest, under the data folder.
app.setPath('sessionData', path.join(config.dataDir, 'app'));

let t3;
let tray;
let mainWin;
/** Where in T3 Code's settings the window goes as soon as it can: `{ project }`, `{ page: true }`, or null. */
let want = null;
let quitting = false;
let booting = false;
let problem;

function log(line) {
  const text = `${new Date().toISOString().slice(0, 19).replace('T', ' ')}  ${line}`;
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.appendFileSync(dirs(config).log, `${text}\n`);
  } catch {
    /* a log line is not worth failing over */
  }
  changed();
}

function changed() {
  mainWin?.webContents.send('sloth:changed');
  refreshTray();
}

const watcher = new Watcher({ config: () => config, t3: () => t3, log, changed });

/** Starts Sloth's T3 Code and the watcher. Whatever stops it is kept in `problem` for the windows to show. */
async function boot() {
  problem = undefined;
  booting = true;
  watcher.stop();
  try {
    const cli = await locate();
    if (!cli) throw new Error('T3 Code is not installed. Install it from t3.codes, open it once, then start Sloth again.');
    t3?.stop();
    t3 = new T3(cli, { home: dirs(config).t3, port: config.port, env: board.ghEnv(), log });
    await t3.start();
    if (isConfigured(config)) watcher.start();
  } catch (e) {
    problem = e.message;
    log(problem);
  } finally {
    booting = false;
  }
  changed();
}

const page = (text) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><title>Sloth</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#09090b;color:#a1a1aa;font:14px system-ui;-webkit-app-region:drag"><div style="max-width:520px;text-align:center;line-height:1.6">${text}</div>`)}`;

/** Puts the right thing in the main window. One load at a time: two at once would pair twice. */
let showing = Promise.resolve();
const showT3 = () => (showing = showing.then(show, show));

async function show() {
  if (!mainWin) return;
  if (booting) {
    await mainWin.loadURL(page('Starting Sloth…'));
    return;
  }
  if (problem || !t3) {
    await mainWin.loadURL(page(problem ?? 'Sloth is not set up yet.'));
    return;
  }
  try {
    await mainWin.loadURL(t3.origin);
  } catch (e) {
    await mainWin.loadURL(page(e.message));
  }
}

/**
 * A window T3 Code does not know lands on its pairing page — it gets there on its own, after the page has
 * loaded — and is signed in with a one-time link. At most once in a while: a link that does not work must
 * not turn into a loop.
 */
let pairedAt = 0;
async function pair(url) {
  if (!t3 || !mainWin || !url.startsWith(`${t3.origin}/pair`) || url.includes('token=') || Date.now() - pairedAt < 15_000) return;
  pairedAt = Date.now();
  try {
    const link = await t3.pairUrl();
    await mainWin.loadURL(page('Signing in…'));
    await mainWin.loadURL(link);
  } catch (e) {
    log(e.message);
  }
}

function openMain() {
  if (mainWin) {
    mainWin.show();
    mainWin.focus();
    return;
  }
  mainWin = new BrowserWindow({
    width: 1320,
    height: 860,
    title: 'Sloth',
    icon: here('build', 'icon.png'),
    backgroundColor: '#09090b',
    ...FRAME,
    webPreferences: { partition: 'persist:sloth', preload: here('src', 'inject.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWin.on('page-title-updated', (e) => e.preventDefault());
  mainWin.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    mainWin.hide();
  });
  mainWin.on('closed', () => (mainWin = undefined));
  mainWin.webContents.on('dom-ready', addFlowSection);
  const outside = (url) => !t3 || !url.startsWith(t3.origin);
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWin.webContents.on('did-navigate', (_e, url) => pair(url));
  mainWin.webContents.on('did-navigate-in-page', (_e, url) => pair(url));
  mainWin.webContents.on('will-navigate', (e, url) => {
    if (!/^https?:/.test(url) || !outside(url)) return;
    e.preventDefault();
    shell.openExternal(url);
  });
  showT3();
}

/**
 * Gives T3 Code's page what Sloth adds to its settings — a project's Flow section (`ui/project.js`, with the
 * flow editor) and the Limits page (`ui/page.js`) — and Sloth's styles, kept to what sits inside `.sloth`,
 * on T3 Code's own colours. With them go the window's own touches: Sloth's name, and where it is dragged by.
 */
function addFlowSection() {
  const wc = mainWin?.webContents;
  if (!wc || !t3 || !wc.getURL().startsWith(t3.origin)) return;
  const read = (name) => fs.readFileSync(here('ui', name), 'utf8');
  wc.insertCSS(`${read('project.css')}\n.sloth {\n${read('settings.css')}\n}`).catch(() => undefined);
  wc.insertCSS(read('window.css') + (FRAME.titleBarOverlay ? read('drag.css') : '')).catch(() => undefined);
  wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: read('flow.js') }, { code: read('project.js') }, { code: read('page.js') }]).catch((e) => log(`Settings: ${e.message}`));
}

/** Saves settings, and makes what runs match them. */
async function apply(next) {
  const before = config;
  config = save(configFile, next);
  app.setLoginItemSettings({ openAtLogin: config.openAtLogin, args: ['--hidden'] });
  if (!t3 || problem || before.dataDir !== config.dataDir || before.port !== config.port) {
    // Sloth's T3 Code starts, or moves: its window loads anew.
    await boot();
    openMain();
    await showT3();
  } else if (isConfigured(config)) {
    watcher.start();
  } else {
    watcher.stop();
  }
  changed();
  return { config, configured: isConfigured(config), problem };
}

/** Pauses or resumes one project's flow. */
async function setPaused(project, paused) {
  const f = config.flows.find((x) => x.project === project);
  if (!f || f.paused === paused) return;
  await apply({ ...config, flows: config.flows.map((x) => (x === f ? { ...x, paused } : x)) });
  log(`${nameOf(f)}: ${paused ? 'paused' : 'resumed'}`);
}

/**
 * Opens a place in T3 Code's settings: `{ project }` is a project's page, where its flow is, and
 * `{ page: true }` the Limits page.
 */
function openIn(where) {
  if (!t3 || problem || booting) return openMain();
  // Kept until the window says it got there: one that is still loading, or signing in, asks for it then.
  want = where;
  openMain();
  mainWin.webContents.send('sloth:open', want);
}

function menuItems() {
  return [
    { label: 'Open Sloth', click: openMain },
    { label: 'Limits…', click: () => openIn({ page: true }) },
    { type: 'separator' },
    ...config.flows.map((f) => ({
      label: `${nameOf(f)}${f.paused ? ' — paused' : ''}`,
      submenu: [
        { label: f.paused ? 'Resume' : 'Pause', click: () => setPaused(f.project, !f.paused) },
        { label: 'Flow…', click: () => openIn({ project: f.project }) },
        { label: 'Open board on GitHub', enabled: !!f.board.url, click: () => shell.openExternal(f.board.url) },
      ],
    })),
    ...(config.flows.length ? [{ type: 'separator' }] : []),
    { label: 'Quit Sloth', click: () => app.quit() },
  ];
}

function refreshTray() {
  if (!tray) return;
  const working = watcher.status().cards.filter((c) => !c.help).length;
  const idle = !config.flows.length ? 'no flows yet' : config.flows.every((f) => f.paused) ? 'paused' : undefined;
  tray.setToolTip(problem ? 'Sloth — needs attention' : `Sloth — ${idle ?? `${working} in progress`}`);
  tray.setContextMenu(Menu.buildFromTemplate(menuItems()));
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([{ label: 'Sloth', submenu: menuItems() }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]),
  );
}

const handlers = {
  config: () => config,
  status: () => ({
    ...watcher.status(),
    flows: config.flows.map((f) => ({ project: f.project, name: nameOf(f), board: f.board.title, paused: f.paused, problem: flowProblem(f.flow) ?? null })),
    problem,
  }),
  boards: () => board.projects(),
  /** A board's columns, and the usual flow laid out on them — what the editor starts from. */
  columns: async (id) => {
    const field = await board.statusField(id);
    return field ? { ...field, flow: defaultFlow(field.options) } : null;
  },
  check: (flow) => flowProblem(cleanFlow(flow)) ?? null,
  /** Gives a project its flow, or changes it. A new flow starts paused: nothing moves until it is resumed. */
  setFlow: (project, input) => {
    const old = config.flows.find((f) => f.project === project);
    const next = { project, board: input?.board, flow: input?.flow, paused: old ? old.paused : true };
    return apply({ ...config, flows: old ? config.flows.map((f) => (f === old ? next : f)) : [...config.flows, next] });
  },
  removeFlow: (project) => apply({ ...config, flows: config.flows.filter((f) => f.project !== project) }),
  pause: (project, paused) => setPaused(project, !!paused),
  openBoard: (project) => {
    const url = config.flows.find((f) => f.project === project)?.board.url;
    if (url) shell.openExternal(url);
  },
  /** The settings that are not flows. */
  save: (input) => apply({ ...config, ...input, flows: config.flows }),
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('uz.deployed.sloth');
  app.on('second-instance', openMain);
  app.on('window-all-closed', () => undefined); // Sloth lives in the tray
  app.on('before-quit', () => {
    quitting = true;
    watcher.stop();
    t3?.stop();
  });
  app.whenReady().then(async () => {
    for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(`sloth:${name}`, (_e, ...args) => fn(...args));
    tray = new Tray(nativeImage.createFromPath(here('build', 'tray.png')));
    tray.on('click', openMain);
    refreshTray();
    ipcMain.handle('sloth:want', (e) => (e.sender === mainWin?.webContents ? want : null));
    // The window's buttons are light on a dark page and dark on a light one.
    ipcMain.on('sloth:dark', (e, dark) => e.sender === mainWin?.webContents && FRAME.titleBarOverlay && mainWin.setTitleBarOverlay(overlay(!!dark)));
    ipcMain.on('sloth:opened', (e) => e.sender === mainWin?.webContents && (want = null));
    const hidden = process.argv.includes('--hidden');
    // Nothing to work on yet: straight to the projects, where a flow is set up.
    if (!config.flows.length) want = { project: '' };
    const ready = boot();
    if (!hidden || want) openMain();
    await ready;
    await showT3();
  });
}
