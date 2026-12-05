import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { ConnectorRegistry } from './connectors/registry.js';
import { createApiRouter } from './routes/api.js';
import { LookupRateLimiter } from './security/rateLimit.js';
import { isValidWorkspaceId } from './security/workspace.js';

// Node 18 embedded runtimes (nodejs-mobile) do not expose globalThis.crypto.
if (typeof globalThis.crypto === 'undefined') {
  (globalThis as { crypto: Crypto }).crypto = webcrypto as unknown as Crypto;
}

// A dropped socket or a connector hiccup must never take the whole engine down.
process.on('uncaughtException', (err) => {
  console.error('[NexaID] Uncaught exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[NexaID] Unhandled rejection:', reason);
});

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const registry = new ConnectorRegistry();
const rateLimiter = new LookupRateLimiter(config.lookupCooldownMs);

app.disable('x-powered-by');
app.use(
  cors({
    origin: config.corsOrigin.split(',').map((origin) => origin.trim()),
    credentials: true,
  })
);
app.use(express.json({ limit: '256kb' }));

app.use('/api', createApiRouter(registry, rateLimiter));

const candidateWebDirs = [
  config.webDistDir,
  path.resolve(process.cwd(), 'web-dist'),
  path.resolve(process.cwd(), '../web/dist'),
].filter((dir): dir is string => Boolean(dir));

const webDistPath = candidateWebDirs.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
if (config.nodeEnv === 'production' && webDistPath) {
  app.use(
    express.static(webDistPath, {
      index: 'index.html',
      etag: true,
      setHeaders: (res, filePath) => {
        // Hashed assets are immutable; index.html must always be revalidated.
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    })
  );
  app.get('*', (_req, res) => {
    res.sendFile(path.join(webDistPath, 'index.html'));
  });
}

// Always answer JSON so the WebView client can surface a readable error.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : 'Unexpected server error.';
  // Body-parser errors (malformed JSON, payload too large) already carry a 4xx status; they are
  // client mistakes, not engine failures.
  const reported = (err as { status?: unknown; statusCode?: unknown } | null)?.status
    ?? (err as { statusCode?: unknown } | null)?.statusCode;
  const status = typeof reported === 'number' && reported >= 400 && reported < 600 ? reported : 500;
  console.error('[NexaID] Request failed:', message);
  if (res.headersSent) return;
  res.status(status).json({ error: message });
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const workspaceId = url.searchParams.get('workspaceId') ?? undefined;

  if (!isValidWorkspaceId(workspaceId)) {
    ws.close(1008, 'Invalid workspaceId');
    return;
  }

  registry.attachSocket(workspaceId, ws);

  // Keep idle sockets from leaking when a phone goes to sleep.
  let alive = true;
  ws.on('pong', () => {
    alive = true;
  });
  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, 30_000);
  ws.on('close', () => clearInterval(heartbeat));
});

const sweepTimer = setInterval(() => {
  void registry.sweepIdleWorkspaces().catch(() => undefined);
}, 30 * 60 * 1000);
sweepTimer.unref();

server.listen(config.port, config.host, () => {
  console.log(
    `[NexaID] API & WebSocket server listening on http://${config.host}:${config.port}`
  );
});

function shutdown(signal: string): void {
  console.log(`[NexaID] Received ${signal}, shutting down.`);
  clearInterval(sweepTimer);
  // Close connector transports (and flush pending credential writes) *without* logging anyone
  // out, so sessions survive the restart. Bounded so a stuck socket cannot hold the process.
  void Promise.race([
    registry.shutdown(),
    new Promise((resolve) => setTimeout(resolve, 3_000).unref()),
  ]).finally(() => {
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4_000).unref();
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
