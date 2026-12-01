import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { ConnectorRegistry } from './connectors/registry.js';
import { createApiRouter } from './routes/api.js';
import { LookupRateLimiter } from './security/rateLimit.js';
import { isValidWorkspaceId } from './security/workspace.js';

// Ensure globalThis.crypto is available on Node 18 embedded runtimes (e.g. nodejs-mobile)
if (typeof globalThis.crypto === 'undefined') {
  (globalThis as { crypto: Crypto }).crypto = webcrypto as unknown as Crypto;
}

// Prevent transient async socket errors from aborting the embedded host process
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
const rateLimiter = new LookupRateLimiter(config.dailyLookupLimit, config.lookupCooldownMs);

app.use(
  cors({
    origin: config.corsOrigin.split(',').map((origin) => origin.trim()),
    credentials: true,
  })
);
app.use(express.json({ limit: '1mb' }));

app.use('/api', createApiRouter(registry, rateLimiter));

const candidateWebDirs = [
  config.webDistDir,
  path.resolve(process.cwd(), 'web-dist'),
  path.resolve(process.cwd(), '../web/dist'),
].filter((dir): dir is string => Boolean(dir));

const webDistPath = candidateWebDirs.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
if (config.nodeEnv === 'production' && webDistPath) {
  app.use(express.static(webDistPath));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(webDistPath, 'index.html'));
  });
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const workspaceId = url.searchParams.get('workspaceId') ?? undefined;

  if (!isValidWorkspaceId(workspaceId)) {
    ws.close(1008, 'Invalid workspaceId');
    return;
  }

  registry.attachSocket(workspaceId, ws);
});

server.listen(config.port, config.host, () => {
  console.log(
    `[NexaID] API & WebSocket server listening on http://${config.host}:${config.port}`
  );
});
