import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';

const rawSecret = process.env.SESSION_SECRET?.trim();
const fallbackSecret = crypto.randomBytes(32).toString('hex');

if (!rawSecret || rawSecret.length < 16) {
  console.warn(
    '[NexaID] SESSION_SECRET is not set or too short. Using an ephemeral in-memory key for this process.'
  );
}

export const config = {
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  sessionSecret: rawSecret && rawSecret.length >= 16 ? rawSecret : fallbackSecret,
  dailyLookupLimit: Math.max(1, Number(process.env.DAILY_LOOKUP_LIMIT ?? 15)),
  lookupCooldownMs: Math.max(500, Number(process.env.LOOKUP_COOLDOWN_MS ?? 3000)),
  telegramApiId: process.env.TELEGRAM_API_ID ? Number(process.env.TELEGRAM_API_ID) : undefined,
  telegramApiHash: process.env.TELEGRAM_API_HASH?.trim() || undefined,
  sessionStorageDir: path.resolve(
    process.cwd(),
    process.env.SESSION_STORAGE_DIR ?? '.nexaid-sessions'
  ),
} as const;
