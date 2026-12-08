import type { NormalizedPhone } from '../phone/normalize.js';

/**
 * Supported messenger platforms in NexaID MVP.
 * Designed as an extensible union so additional connectors (e.g., Bale) can be plugged in later.
 */
export type PlatformId = 'telegram' | 'whatsapp' | 'bale' | 'rubika';

/**
 * A request a connector refuses without changing anything (for example starting a new pairing
 * while a number is already linked). `statusCode` is the HTTP status the route answers with.
 *
 * Lives in this tiny module — not in the WhatsApp connector file — so routes can import it
 * without pulling the multi-megabyte Baileys chunk into the eagerly-loaded bundle.
 */
export class ConnectorRequestError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 409) {
    super(message);
    this.name = 'ConnectorRequestError';
    this.statusCode = statusCode;
  }
}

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
  /** Primary profile image (kept for clients that only render one). */
  avatarDataUrl?: string;
  /** Every profile image that could be fetched, primary first. */
  avatarDataUrls?: string[];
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
  /** All public handles (Telegram can expose several usernames). */
  usernames?: string[];
  birthday?: string;
  commonChatsCount?: number;
  /** Platform-specific facts that do not deserve a dedicated field. */
  extraDetails?: Array<{ label: string; value: string }>;
  note?: string;
  fetchedAt: string;
}

export interface ProviderConnector {
  readonly platform: PlatformId;
  getState(): ConnectorState;
  lookup(phone: NormalizedPhone): Promise<LookupProfile>;
  disconnect(): Promise<void>;
  /**
   * Transport-only stop for process shutdown: closes the connection and flushes pending state
   * writes without logging out or deleting anything. Optional; `disconnect()` is the full
   * user-initiated "sign out and wipe" path and must not be called on shutdown.
   */
  shutdown?(): Promise<void>;
}
