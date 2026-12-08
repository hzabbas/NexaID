export type PlatformId = 'telegram' | 'whatsapp' | 'bale' | 'rubika';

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
  pairingCode?: string;
  message?: string;
  updatedAt: string;
  /** Monotonic counter from the engine; used to discard out-of-order updates. */
  revision: number;
}

/**
 * Account-safety pause between two lookups of the same workspace. There is no daily cap.
 */
export interface CooldownSnapshot {
  cooldownMs: number;
  lastLookupAt: string | null;
}

export interface ServerCapabilities {
  hasDefaultTelegramApi: boolean;
  platforms: PlatformId[];
}

export interface WorkspaceBootstrap {
  workspaceId: string;
  states: Record<PlatformId, ConnectorState>;
  cooldown: CooldownSnapshot;
  serverCapabilities: ServerCapabilities;
}

export interface NormalizedPhone {
  e164: string;
  digits: string;
  international: string;
  country?: string;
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

export type ServerEvent =
  | { type: 'connector:state'; state: ConnectorState }
  | { type: 'lookup:result'; lookupId: string; result: LookupProfile }
  | { type: 'lookup:complete'; lookupId: string };

export interface LookupResponse {
  lookupId: string;
  phone: NormalizedPhone;
  results: LookupProfile[];
  cooldown: CooldownSnapshot;
}
