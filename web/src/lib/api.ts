import type {
  ConnectorState,
  LookupResponse,
  PlatformId,
  WorkspaceBootstrap,
} from '../types';

const WORKSPACE_STORAGE_KEY = 'nexaid_workspace_id';

/** Requests that touch a messenger network need more room than a plain API call. */
const DEFAULT_TIMEOUT_MS = 20_000;
const PAIRING_TIMEOUT_MS = 45_000;

export class ApiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const ENGINE_UNREACHABLE =
  'The local NexaID engine is restarting. Please try again in a moment.';

/** The engine lives in the same app, so a failed connection usually means "not up yet". */
const RETRY_DELAYS_MS = [300, 700, 1_200, 2_000];

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function toFriendlyNetworkError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (isAbortError(error)) {
    return new ApiError('The local NexaID engine took too long to answer. Please try again.');
  }
  return new ApiError(ENGINE_UNREACHABLE);
}

/**
 * Sends a request, retrying connection failures.
 *
 * Android can restart the embedded engine at any moment (process reclaim, watchdog, engine
 * crash). Those restarts take a couple of seconds, and without a retry every request issued in
 * that window surfaced as a fatal "cannot reach the engine" error - which made a brief blip look
 * like a broken app. Timeouts are not retried: the request may already have been processed.
 */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);

    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      lastError = error;
      if (isAbortError(error) || attempt === RETRY_DELAYS_MS.length) break;
      await new Promise((resolve) => window.setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    } finally {
      window.clearTimeout(timer);
    }
  }

  throw lastError;
}

async function requestJson<T>(
  url: string,
  options: RequestInit = {},
  workspaceId?: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (workspaceId) {
    headers.set('x-workspace-id', workspaceId);
  }

  let response: Response;
  try {
    response = await fetchWithRetry(url, { ...options, headers }, timeoutMs);
  } catch (error) {
    throw toFriendlyNetworkError(error);
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message =
      typeof data?.error === 'string' ? data.error : `Request failed (${response.status})`;
    throw new ApiError(message, response.status);
  }

  return data as T;
}

export async function checkEngineHealth(): Promise<boolean> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 4_000);
  try {
    const response = await fetch('/api/health', { signal: controller.signal, cache: 'no-store' });
    return response.ok;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function bootstrapWorkspace(): Promise<WorkspaceBootstrap> {
  const storedId = window.localStorage.getItem(WORKSPACE_STORAGE_KEY) || undefined;
  const data = await requestJson<WorkspaceBootstrap>('/api/workspace', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: storedId }),
  });
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, data.workspaceId);
  return data;
}

export async function disconnectAllConnectors(
  workspaceId: string
): Promise<{ states: Record<PlatformId, ConnectorState> }> {
  return requestJson('/api/workspace/disconnect-all', { method: 'POST' }, workspaceId);
}

export async function startTelegramPhoneAuth(
  workspaceId: string,
  payload: {
    phone: string;
    defaultCountry: string;
    apiId?: number;
    apiHash?: string;
    forceSMS?: boolean;
  }
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/telegram/start-phone',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function verifyTelegramCode(
  workspaceId: string,
  code: string
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/telegram/verify-code',
    {
      method: 'POST',
      body: JSON.stringify({ code }),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function verifyTelegramPassword(
  workspaceId: string,
  password: string
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/telegram/verify-password',
    {
      method: 'POST',
      body: JSON.stringify({ password }),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function startTelegramQrAuth(
  workspaceId: string,
  payload: { apiId?: number; apiHash?: string }
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/telegram/start-qr',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function disconnectTelegram(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/telegram/disconnect', { method: 'POST' }, workspaceId);
}

export async function startWhatsAppQr(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/whatsapp/start-qr',
    { method: 'POST' },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function startWhatsAppPairingCode(
  workspaceId: string,
  payload: { phone: string; defaultCountry: string }
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/whatsapp/start-pairing-code',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function disconnectWhatsApp(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/whatsapp/disconnect', { method: 'POST' }, workspaceId);
}

export async function startBalePhoneAuth(
  workspaceId: string,
  payload: { phone: string; defaultCountry: string }
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/bale/start-phone',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function verifyBaleCode(
  workspaceId: string,
  code: string
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/bale/verify-code',
    {
      method: 'POST',
      body: JSON.stringify({ code }),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function verifyBalePassword(
  workspaceId: string,
  password: string
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/bale/verify-password',
    {
      method: 'POST',
      body: JSON.stringify({ password }),
    },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function cancelBaleAuth(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/bale/cancel', { method: 'POST' }, workspaceId);
}

export async function disconnectBale(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/bale/disconnect', { method: 'POST' }, workspaceId);
}

export async function startRubikaPhoneAuth(
  workspaceId: string,
  payload: { phone: string; defaultCountry: string }
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/rubika/start-phone',
    { method: 'POST', body: JSON.stringify(payload) },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function verifyRubikaCode(
  workspaceId: string,
  code: string
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/rubika/verify-code',
    { method: 'POST', body: JSON.stringify({ code }) },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function verifyRubikaPassword(
  workspaceId: string,
  password: string
): Promise<{ state: ConnectorState }> {
  return requestJson(
    '/api/connectors/rubika/verify-password',
    { method: 'POST', body: JSON.stringify({ password }) },
    workspaceId,
    PAIRING_TIMEOUT_MS
  );
}

export async function cancelRubikaAuth(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/rubika/cancel', { method: 'POST' }, workspaceId);
}

export async function disconnectRubika(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/rubika/disconnect', { method: 'POST' }, workspaceId);
}

/** Aborts an in-flight pairing without signing out of an account that is already linked. */
export async function cancelWhatsAppPairing(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/whatsapp/cancel', { method: 'POST' }, workspaceId);
}

export async function runPhoneLookup(
  workspaceId: string,
  payload: {
    phone: string;
    defaultCountry: string;
    platforms: PlatformId[];
  }
): Promise<LookupResponse> {
  return requestJson(
    '/api/lookup',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    workspaceId,
    45_000
  );
}

export function buildWebSocketUrl(workspaceId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?workspaceId=${encodeURIComponent(workspaceId)}`;
}
