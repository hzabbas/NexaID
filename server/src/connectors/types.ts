import type { NormalizedPhone } from '../phone/normalize.js';

/**
 * Supported messenger platforms in NexaID MVP.
 * Designed as an extensible union so additional connectors (e.g., Bale) can be plugged in later.
 */
export type PlatformId = 'telegram' | 'whatsapp';

export type ConnectorStatus =
  | 'disconnected'
  | 'connecting'
  | 'pending_code'
  | 'pending_password'
  | 'pending_qr'
  | 'pending_pair_code'
  | 'connected'
  | 'error';

export interface ConnectorState {
  platform: PlatformId;
  status: ConnectorStatus;
  accountLabel?: string;
  phoneMasked?: string;
  qrDataUrl?: string;
  /** 8-character WhatsApp "link with phone number" code, shown as XXXX-XXXX. */
  pairingCode?: string;
  message?: string;
  updatedAt: string;
  /**
   * Monotonic per-connector counter. Every state change bumps it so clients can drop updates
   * that arrive out of order (a REST snapshot racing a WebSocket push, a replayed frame, or a
   * reconnect delivering an older state than the one already on screen).
   */
  revision: number;
}

export type LookupResultStatus =
  | 'found'
  | 'not_found'
  | 'privacy_restricted'
  | 'not_connected'
  | 'error';

export interface LookupProfile {
  platform: PlatformId;
  found: boolean;
  status: LookupResultStatus;
  displayName?: string;
  firstName?: string;
  lastName?: string;
  username?: string;
  userId?: string;
  bio?: string;
  avatarDataUrl?: string;
  phone?: string;
  lastSeen?: string;
  isBot?: boolean;
  isVerified?: boolean;
  isPremium?: boolean;
  isBusiness?: boolean;
  businessDetails?: {
    category?: string;
    description?: string;
    website?: string;
    address?: string;
  };
  note?: string;
  fetchedAt: string;
}

export interface ProviderConnector {
  readonly platform: PlatformId;
  getState(): ConnectorState;
  lookup(phone: NormalizedPhone): Promise<LookupProfile>;
  disconnect(): Promise<void>;
}
