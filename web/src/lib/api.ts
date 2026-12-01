import type {
  ConnectorState,
  LookupResponse,
  PlatformId,
  WorkspaceBootstrap,
} from '../types';

const WORKSPACE_STORAGE_KEY = 'nexaid_workspace_id';

async function requestJson<T>(
  url: string,
  options: RequestInit = {},
  workspaceId?: string
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (workspaceId) {
    headers.set('x-workspace-id', workspaceId);
  }

  const response = await fetch(url, { ...options, headers });
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message =
      typeof data?.error === 'string' ? data.error : `Request failed (${response.status})`;
    throw new Error(message);
  }

  return data as T;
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
    workspaceId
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
    workspaceId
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
    workspaceId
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
    workspaceId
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
  return requestJson('/api/connectors/whatsapp/start-qr', { method: 'POST' }, workspaceId);
}

export async function disconnectWhatsApp(
  workspaceId: string
): Promise<{ state: ConnectorState }> {
  return requestJson('/api/connectors/whatsapp/disconnect', { method: 'POST' }, workspaceId);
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
    workspaceId
  );
}

export function buildWebSocketUrl(workspaceId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?workspaceId=${encodeURIComponent(workspaceId)}`;
}
