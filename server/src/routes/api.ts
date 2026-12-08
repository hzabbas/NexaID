import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { CountryCode } from 'libphonenumber-js';
import { config } from '../config.js';
import type { ConnectorRegistry } from '../connectors/registry.js';
import type { PlatformId } from '../connectors/types.js';
import { currentWaVersion } from '../connectors/waVersion.js';
import { ConnectorRequestError } from '../connectors/types.js';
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
    platforms: ['telegram', 'whatsapp', 'bale', 'rubika'] as PlatformId[],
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
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      // `null` means the runtime lookup failed and Baileys' bundled version is in use.
      whatsappWebVersion: currentWaVersion(),
    });
  });

  router.post('/workspace', (req: Request, res: Response) => {
    const requested = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : undefined;
    const workspaceId = isValidWorkspaceId(requested) ? requested : createWorkspaceId();
    registry.getOrCreateWorkspace(workspaceId);

    res.json({
      workspaceId,
      states: registry.getStates(workspaceId),
      cooldown: rateLimiter.getSnapshot(workspaceId),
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
      cooldown: rateLimiter.getSnapshot(workspaceId),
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

      const tg = await registry.getTelegram(workspaceId);
      const state = await tg.startPhoneAuth({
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
      const tg = await registry.getTelegram(workspaceId);
      const state = await tg.verifyCode(code);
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
      const tg = await registry.getTelegram(workspaceId);
      const state = await tg.verifyPassword(password);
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
      const tg = await registry.getTelegram(workspaceId);
      const state = await tg.startQrAuth({ apiId, apiHash });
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

    const tg = await registry.getTelegram(workspaceId);
    await tg.disconnect();
    res.json({ state: tg.getState() });
  });

  router.post('/connectors/whatsapp/start-qr', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const wa = await registry.getWhatsApp(workspaceId);
      const state = await wa.startPairing('qr');
      res.json({ state });
    } catch (err) {
      // A refused start (already linked, engine shutting down) is a client mistake, not a crash.
      const status = err instanceof ConnectorRequestError ? err.statusCode : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to initialize WhatsApp QR pairing.',
      });
    }
  });

  router.post('/connectors/whatsapp/start-pairing-code', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    let phoneDigits: string;
    try {
      const rawPhone = String(req.body?.phone ?? '');
      const defaultCountry = (req.body?.defaultCountry || 'IR') as CountryCode;
      phoneDigits = normalizePhoneNumber(rawPhone, defaultCountry).digits;
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Enter a valid WhatsApp phone number.',
      });
      return;
    }

    try {
      const wa = await registry.getWhatsApp(workspaceId);
      const state = await wa.startPairing('phone', phoneDigits);
      res.json({ state });
    } catch (err) {
      const status = err instanceof ConnectorRequestError ? err.statusCode : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to request a WhatsApp link code.',
      });
    }
  });

  router.post('/connectors/whatsapp/disconnect', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const wa = await registry.getWhatsApp(workspaceId);
    await wa.disconnect();
    res.json({ state: wa.getState() });
  });

  router.post('/connectors/whatsapp/cancel', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const wa = await registry.getWhatsApp(workspaceId);
    await wa.cancelPairing();
    res.json({ state: wa.getState() });
  });

  router.post('/connectors/bale/start-phone', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const rawPhone = String(req.body?.phone ?? '');
      const defaultCountry = (req.body?.defaultCountry || 'IR') as CountryCode;
      const normalized = normalizePhoneNumber(rawPhone, defaultCountry);
      const bale = await registry.getBale(workspaceId);
      const state = await bale.startPhoneAuth(normalized.e164);
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start Bale verification.',
      });
    }
  });

  router.post('/connectors/bale/verify-code', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const bale = await registry.getBale(workspaceId);
      const state = await bale.verifyCode(String(req.body?.code ?? ''));
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid Bale verification code.',
      });
    }
  });

  router.post('/connectors/bale/verify-password', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const bale = await registry.getBale(workspaceId);
      const state = await bale.verifyPassword(String(req.body?.password ?? ''));
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid Bale 2FA password.',
      });
    }
  });

  router.post('/connectors/bale/cancel', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const bale = await registry.getBale(workspaceId);
    const state = await bale.cancelAuth();
    res.json({ state });
  });

  router.post('/connectors/bale/disconnect', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const bale = await registry.getBale(workspaceId);
    await bale.disconnect();
    res.json({ state: bale.getState() });
  });

  router.post('/connectors/rubika/start-phone', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const rawPhone = String(req.body?.phone ?? '');
      const defaultCountry = (req.body?.defaultCountry || 'IR') as CountryCode;
      const normalized = normalizePhoneNumber(rawPhone, defaultCountry);
      const rubika = await registry.getRubika(workspaceId);
      const state = await rubika.startPhoneAuth(normalized.e164);
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start Rubika verification.',
      });
    }
  });

  router.post('/connectors/rubika/verify-code', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const rubika = await registry.getRubika(workspaceId);
      const state = await rubika.verifyCode(String(req.body?.code ?? ''));
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid Rubika verification code.',
      });
    }
  });

  router.post('/connectors/rubika/verify-password', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    try {
      const rubika = await registry.getRubika(workspaceId);
      const state = await rubika.verifyPassword(String(req.body?.password ?? ''));
      res.json({ state });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid Rubika two-step password.',
      });
    }
  });

  router.post('/connectors/rubika/cancel', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const rubika = await registry.getRubika(workspaceId);
    const state = await rubika.cancelAuth();
    res.json({ state });
  });

  router.post('/connectors/rubika/disconnect', async (req: Request, res: Response) => {
    const workspaceId = readWorkspaceId(req);
    if (!workspaceId) {
      res.status(400).json({ error: 'Valid x-workspace-id header is required.' });
      return;
    }

    const rubika = await registry.getRubika(workspaceId);
    await rubika.disconnect();
    res.json({ state: rubika.getState() });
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
      ? req.body.platforms.filter(
          (p: unknown): p is PlatformId =>
            p === 'telegram' || p === 'whatsapp' || p === 'bale' || p === 'rubika'
        )
      : ['telegram', 'whatsapp', 'bale', 'rubika'];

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
        error:
          'Connect at least one account (Telegram, WhatsApp, Bale or Rubika) before running a lookup.',
      });
      return;
    }

    const cooldownCheck = rateLimiter.checkAndConsume(workspaceId);
    if (!cooldownCheck.allowed) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil(cooldownCheck.retryAfterMs / 1000)));
      res.status(429).json({
        error: cooldownCheck.reason,
        retryAfterMs: cooldownCheck.retryAfterMs,
        cooldown: cooldownCheck.snapshot,
      });
      return;
    }

    const lookupId = crypto.randomUUID();
    const results = await registry.lookupAll(workspaceId, normalized, lookupId, requestedPlatforms);

    res.json({
      lookupId,
      phone: normalized,
      results,
      cooldown: cooldownCheck.snapshot,
    });
  });

  return router;
}
