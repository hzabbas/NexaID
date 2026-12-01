import crypto from 'node:crypto';

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidWorkspaceId(value: string | undefined): value is string {
  return typeof value === 'string' && UUID_V4_PATTERN.test(value);
}

export function createWorkspaceId(): string {
  return crypto.randomUUID();
}

export function maskPhone(e164: string): string {
  if (e164.length <= 6) return '***';
  return `${e164.slice(0, 4)}****${e164.slice(-3)}`;
}
