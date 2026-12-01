import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { CountryCode } from 'libphonenumber-js';
import { config } from '../config.js';
import type { ConnectorRegistry } from '../connectors/registry.js';
import type { PlatformId } from '../connectors/types.js';
import { normalizePhoneNumber } from '../phone/normalize.js';
import type { LookupRateLimiter } from '../security/rateLimit.js';
import { createWorkspaceId, isValidWorkspaceId } from '../security/workspace.js';

function readWorkspaceId(req: Request): string | null {
  const headerVal = req.header('x-workspace-id');
  return isValidWorkspaceId(headerVal) ? headerVal : null;
}

function getServerCapabilities() {
  return {
    hasDefaultTelegramApi: Boolean(config.telegramApiId && config.telegramApiHash),
    platforms: ['telegram', 'whatsapp'] as PlatformId[],
    comingSoonPlatforms: ['bale'] as const,
  };
}

export function createApiRouter(
  registry: ConnectorRegistry,
  rateLimiter: LookupRateLimiter
): Router {
  const router = Router();

  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'nexaid-api',
      timestamp: new Date().toISOString(),
    });
  });

  router.post('/workspace', (req: Request, res: Response) => {
    const requested = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : undefined;
    const workspaceId = isValidWorkspaceId(requested) ? requested : createWorkspaceId();
    registry.getOrCreateWorkspace(workspaceId);

    res.json({
      workspaceId,
      states: registry.getStates(workspaceId),
      quota: rateLimiter.getSnapshot(workspaceId),
      serverCapabilities: getServerCapabilities(),
    });
  });

  router.get('/workspace/status', (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    res.json({
      workspaceId,
      states: registry.getStates(workspaceId),
      quota: rateLimiter.getSnapshot(workspaceId),
      serverCapabilities: getServerCapabilities(),
    });
  });

  router.post('/workspace/disconnect-all', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    await registry.disconnectAll(workspaceId);
    res.json({
      ok: true,
      states: registry.getStates(workspaceId),
    });
  });

  router.post('/connectors/telegram/start-phone', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const rawPhone = String(req.body?.phone ?? '');
      const defaultCountry = (req.body?.defaultCountry || 'IR') as CountryCode;
      const normalized = normalizePhoneNumber(rawPhone, defaultCountry);
      const apiId = req.body?.apiId ? Number(req.body.apiId) : undefined;
      const apiHash = typeof req.body?.apiHash === 'string' ? req.body.apiHash : undefined;
      const forceSMS = Boolean(req.body?.forceSMS);

      const session = registry.getOrCreateWorkspace(workspaceId);
      const state = await session.telegram.startPhoneAuth({
        phone: normalized.e164,
        apiId,
        apiHash,
        forceSMS,
      });

      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start Telegram phone verification.',
      });
    }
  });

  router.post('/connectors/telegram/verify-code', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const code = String(req.body?.code ?? '');
      const session = registry.getOrCreateWorkspace(workspaceId);
      const state = await session.telegram.verifyCode(code);
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid verification code.',
      });
    }
  });

  router.post('/connectors/telegram/verify-password', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const password = String(req.body?.password ?? '');
      const session = registry.getOrCreateWorkspace(workspaceId);
      const state = await session.telegram.verifyPassword(password);
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid 2FA password.',
      });
    }
  });

  router.post('/connectors/telegram/start-qr', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const apiId = req.body?.apiId ? Number(req.body.apiId) : undefined;
      const apiHash = typeof req.body?.apiHash === 'string' ? req.body.apiHash : undefined;
      const session = registry.getOrCreateWorkspace(workspaceId);
      const state = await session.telegram.startQrAuth({ apiId, apiHash });
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start Telegram QR login.',
      });
    }
  });

  router.post('/connectors/telegram/disconnect', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const session = registry.getOrCreateWorkspace(workspaceId);
    await session.telegram.disconnect();
    res.json({ state: session.telegram.getState() });
  });

  router.post('/connectors/whatsapp/start-qr', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const session = registry.getOrCreateWorkspace(workspaceId);
      const state = await session.whatsapp.startQrPairing();
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to initialize WhatsApp QR pairing.',
      });
    }
  });

  router.post('/connectors/whatsapp/disconnect', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const session = registry.getOrCreateWorkspace(workspaceId);
    await session.whatsapp.disconnect();
    res.json({ state: session.whatsapp.getState() });
  });

  router.post('/lookup', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    let normalized;
    try {
      const rawPhone = String(req.body?.phone ?? '');
      const defaultCountry = (req.body?.defaultCountry || 'IR') as CountryCode;
      normalized = normalizePhoneNumber(rawPhone, defaultCountry);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid phone number.',
      });
      return;
    }

    const requestedPlatforms: PlatformId[] = Array.isArray(req.body?.platforms)
      ? req.body.platforms.filter((p: unknown): p is PlatformId => p === 'telegram' || p === 'whatsapp')
      : ['telegram', 'whatsapp'];

    if (requestedPlatforms.length === 0) {
      res.status(400).json({ error: 'Select at least one messenger platform.' });
      return;
    }

    const states = registry.getStates(workspaceId);
    const hasConnectedPlatform = requestedPlatforms.some(
      (platform) => states[platform].status === 'connected'
    );
    if (!hasConnectedPlatform) {
      res.status(400).json({
        error: 'Connect at least one account (Telegram or WhatsApp) before running a lookup.',
      });
      return;
    }

    const quotaCheck = rateLimiter.checkAndConsume(workspaceId);
    if (!quotaCheck.allowed) {
      res.status(429).json({
        error: quotaCheck.reason,
        retryAfterMs: quotaCheck.retryAfterMs,
        quota: quotaCheck.snapshot,
      });
      return;
    }

    const lookupId = crypto.randomUUID();
    const results = await registry.lookupAll(workspaceId, normalized, lookupId, requestedPlatforms);

    res.json({
      lookupId,
      phone: normalized,
      results,
      quota: quotaCheck.snapshot,
    });
  });

  return router;
}
