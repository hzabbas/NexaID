import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { ConnectorRegistry } from './connectors/registry.js';
import { createApiRouter } from './routes/api.js';
import { LookupRateLimiter } from './security/rateLimit.js';
import { isValidWorkspaceId } from './security/workspace.js';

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

// Serve compiled frontend static assets in production if web/dist exists
const webDistPath = path.resolve(process.cwd(), '../web/dist');
if (config.nodeEnv === 'production' && fs.existsSync(webDistPath)) {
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

server.listen(config.port, () => {
  console.log(`[NexaID] API & WebSocket server listening on http://localhost:${config.port}`);
});
