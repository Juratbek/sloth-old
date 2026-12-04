import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleBoardApi, isBoardApi } from './board-api';
import { cfg } from './config';
import { install } from './install';
import { latestModels } from './latest-models';
import { modelChoices } from './models';
import { remoteLink, rotateToken, startTunnel } from './remote';
import { serviceStatus } from './service';
import { handleSetup } from './setup';
import { handleStack } from './stack';
import { check, update, versionInfo } from './update';

/**
 * The settings endpoints: the wizard, login-item service, remote access, the stack, Sloth's own update
 * and the model picker. Every one of them is sensitive — `api.ts` only dispatches here after its
 * same-origin and local-machine guards — so nothing below checks who is asking.
 */

const MAX_BODY = 1 << 20; // 1 MiB — a config payload is a few KB; anything larger is rejected

/**
 * The request body, parsed as JSON. The chunks are kept as bytes and joined before anything is decoded:
 * a body big enough to arrive in several of them can split a multi-byte character across two, and
 * decoding each chunk on its own turns that character into U+FFFD — an accented project title or
 * `botPrefix` in a config payload came back mangled.
 */
function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => reject(new Error('request body error')));
  });
}

const json = (res: ServerResponse, body: unknown) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
  return true;
};

/** Whether `p` is one of the settings endpoints — the paths `api.ts` holds behind its guards. */
export const isSettings = (p: string): boolean =>
  p.startsWith('/api/setup/') || p.startsWith('/api/remote') || p.startsWith('/api/update') || p.startsWith('/api/stack') || p === '/api/service' || p === '/api/models' || isBoardApi(p);

/** /api/setup/* — the get-started wizard. A rejected payload answers 400, a missing config 404. */
async function setup(p: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const method = req.method ?? 'GET';
  try {
    const body = await handleSetup(p, method, method === 'POST' ? await readBody(req) : undefined);
    if (body === undefined) {
      res.statusCode = 404;
      res.end('not found');
      return true;
    }
    return json(res, body);
  } catch (e) {
    res.statusCode = 400;
    return json(res, { error: e instanceof Error ? e.message : String(e) });
  }
}

/** Answers a path `isSettings` claimed; `api.ts` has already established the request is local and same-origin. */
export async function handleSettings(p: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (p.startsWith('/api/setup/')) return setup(p, req, res);
  // /api/board/* — a session reading or moving a card through Sloth rather than the board's own API (`board-api.ts`).
  // Local like the rest: the sessions run on this machine, and a phone has the board page for looking.
  if (isBoardApi(p)) {
    const body = await handleBoardApi(p, req.method ?? 'GET', req.method === 'POST' ? await readBody(req) : undefined, url.searchParams.get('repo'));
    if (body === undefined) {
      res.statusCode = 404;
      res.end('not found');
      return true;
    }
    // `status` is the handler's word on whether asking again is worth it (`board-api.ts`); the session
    // reads the code, not the field, so it is taken off before the answer goes out.
    const { status, ...answer } = body as { ok?: boolean; status?: number };
    if (answer.ok === false) res.statusCode = status ?? 400;
    return json(res, answer);
  }
  // Whether this machine starts Sloth at login; the toggle itself is a config key, saved with the rest.
  if (p === '/api/service') return json(res, serviceStatus());
  if (p.startsWith('/api/remote')) {
    if (p === '/api/remote/rotate' && req.method === 'POST') rotateToken();
    // Once the tool is there the tunnel starts on its own and the QR follows.
    else if (p === '/api/remote/install' && req.method === 'POST') install(cfg().tunnel[0], () => startTunnel());
    return json(res, remoteLink());
  }
  if (p.startsWith('/api/stack')) {
    // The project's stack on this machine; `?root=` asks about a checkout other than the configured one (the wizard, before saving).
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    return json(res, await handleStack(p, req.method ?? 'GET', url.searchParams.get('root') || undefined, body));
  }
  if (p.startsWith('/api/update')) {
    // Sloth's own version and update: fetch to see what is new, pull-install-build-restart to get it.
    if (p === '/api/update/check' && req.method === 'POST') await check();
    else if (p === '/api/update/run' && req.method === 'POST') update();
    return json(res, await versionInfo());
  }
  // /api/models — which models the settings picker may offer: a provider is only on if its key is in
  // the environment this Sloth runs in, which only the machine itself can be asked about — and, for an
  // alias, the version it was last seen to run as.
  return json(res, modelChoices(process.env, latestModels()));
}
