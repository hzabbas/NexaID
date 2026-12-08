import 'dotenv/config';
import path from 'node:path';

export const config = {
  // Bind to loopback by default: the API has no login of its own, so it must not be
  // reachable from the local network unless the operator explicitly opts in.
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  corsOrigin:
    process.env.CORS_ORIGIN ??
    'http://localhost:5173,http://127.0.0.1:4000,http://localhost:4000',
  webDistDir: process.env.WEB_DIST_DIR?.trim() || undefined,
  lookupCooldownMs: Math.max(500, Number(process.env.LOOKUP_COOLDOWN_MS ?? 3000)),
  telegramApiId: process.env.TELEGRAM_API_ID ? Number(process.env.TELEGRAM_API_ID) : undefined,
  telegramApiHash: process.env.TELEGRAM_API_HASH?.trim() || undefined,
  /** Override for tests, a proxy, or a self-hosted Bale-compatible gateway. */
  baleApiBase: process.env.BALE_API_BASE?.trim() || undefined,
  /** Rubika data-centre host; override for tests or when Rubika moves a DC. */
  rubikaApiBase: process.env.RUBIKA_API_BASE?.trim() || undefined,
  sessionStorageDir: path.resolve(
    process.cwd(),
    process.env.SESSION_STORAGE_DIR ?? '.nexaid-sessions'
  ),
} as const;
