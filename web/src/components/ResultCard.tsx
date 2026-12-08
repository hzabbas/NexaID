import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  MessageCircle,
  MessageSquare,
  MessagesSquare,
  Send,
  Share2,
  ShieldAlert,
  UserX,
  ZoomIn,
} from 'lucide-react';
import type { LookupProfile, PlatformId } from '../types';
import { imageFileName, shareProfile } from '../lib/share';
import type { AvatarPreviewTarget } from './AvatarLightbox';

interface ResultCardProps {
  platform: PlatformId;
  loading: boolean;
  result?: LookupProfile;
  onInspectAvatar?: (target: AvatarPreviewTarget) => void;
}

export function ResultCard({ platform, loading, result, onInspectAvatar }: ResultCardProps) {
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [shareFeedback, setShareFeedback] = useState<string | null>(null);

  const platformName =
    platform === 'telegram'
      ? 'Telegram'
      : platform === 'whatsapp'
        ? 'WhatsApp'
        : platform === 'bale'
          ? 'Bale'
          : 'Rubika';

  const PlatformIcon = () => {
    const Icon =
      platform === 'telegram'
        ? Send
        : platform === 'whatsapp'
          ? MessageCircle
          : platform === 'bale'
            ? MessagesSquare
            : MessageSquare;
    return <Icon size={20} />;
  };

  /** Public profile URL for a handle, when the platform has one. */
  const handleUrl = (handle: string): string | undefined =>
    platform === 'telegram'
      ? `https://t.me/${handle}`
      : platform === 'bale'
        ? `https://ble.ir/${handle}`
        : platform === 'rubika'
          ? `https://rubika.ir/${handle}`
          : undefined;

  const Handle = ({ handle, iconSize = 13 }: { handle: string; iconSize?: number }) => {
    const url = handleUrl(handle);
    return url ? (
      <a href={url} target="_blank" rel="noreferrer" className="profile-handle">
        @{handle}
        <ExternalLink size={iconSize} aria-hidden="true" />
      </a>
    ) : (
      <span className="profile-handle">@{handle}</span>
    );
  };

  useEffect(() => {
    if (!shareFeedback) return;
    const timer = window.setTimeout(() => setShareFeedback(null), 2000);
    return () => window.clearTimeout(timer);
  }, [shareFeedback]);

  const copyValue = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // Clipboard write may be unavailable in insecure contexts
    }
  };

  if (loading && !result) {
    return (
      <article className="glass-panel result-card" aria-busy="true">
        <div className="result-card-head">
          <div className="connector-identity">
            <div className={`platform-badge-icon ${platform}`} aria-hidden="true">
              <PlatformIcon />
            </div>
            <strong>{platformName}</strong>
          </div>
          <span className="status-chip pending">Querying Live...</span>
        </div>
        <div className="skeleton-line" style={{ width: '65%' }} />
        <div className="skeleton-line" style={{ width: '90%' }} />
        <div className="skeleton-line" style={{ width: '50%' }} />
      </article>
    );
  }

  if (!result) {
    return null;
  }

  const initial = (result.displayName || platformName).slice(0, 1).toUpperCase();
  const imageSources = result.avatarDataUrls?.length
    ? result.avatarDataUrls
    : result.avatarDataUrl
      ? [result.avatarDataUrl]
      : [];
  const handles = result.usernames?.length
    ? result.usernames
    : result.username
      ? [result.username]
      : [];
  const primaryHandle = handles[0];
  const extraHandles = handles.slice(1);

  const inspectAvatar = () => {
    if (imageSources.length === 0) return;
    onInspectAvatar?.({
      title: result.displayName || `${platformName} User`,
      platform,
      images: imageSources.map((src, index) => ({
        src,
        label: imageSources.length > 1 ? `Profile photo ${index + 1}` : 'Profile photo',
        fileName: imageFileName(result, index, imageSources.length),
      })),
    });
  };

  const handleShare = async () => {
    const outcome = await shareProfile(result);
    setShareFeedback(
      outcome === 'shared' ? 'Shared' : outcome === 'copied' ? 'Copied to clipboard' : 'Could not share'
    );
  };

  return (
    <article className="glass-panel result-card">
      <div className="result-card-head">
        <div className="connector-identity">
          <div className={`platform-badge-icon ${platform}`} aria-hidden="true">
            <PlatformIcon />
          </div>
          <strong>{platformName}</strong>
        </div>

        {result.found ? (
          <span className="status-chip connected">Account Found</span>
        ) : result.status === 'not_connected' ? (
          <span className="status-chip disconnected">Not Connected</span>
        ) : result.status === 'error' ? (
          <span className="status-chip error">Error</span>
        ) : (
          <span className="status-chip disconnected">Not Found</span>
        )}
      </div>

      {result.found ? (
        <>
          <div className="result-profile-hero">
            {imageSources.length > 0 ? (
              <button
                type="button"
                className="avatar-trigger"
                aria-label={`View ${imageSources.length > 1 ? `all ${imageSources.length} ` : ''}${platformName} profile photos for ${result.displayName || 'user'}`}
                title="Open photo viewer"
                onClick={inspectAvatar}
              >
                <img
                  src={imageSources[0]}
                  alt={`${result.displayName || platformName} avatar`}
                  className="avatar-frame"
                />
                <span className="avatar-zoom-badge" aria-hidden="true">
                  {imageSources.length > 1 ? <span>{imageSources.length}</span> : <ZoomIn size={13} />}
                </span>
              </button>
            ) : (
              <div className="avatar-frame" aria-hidden="true">
                {initial}
              </div>
            )}

            <div style={{ minWidth: 0 }}>
              <h3 className="profile-name">{result.displayName || 'Unnamed Account'}</h3>

              {primaryHandle && <Handle handle={primaryHandle} />}

              {extraHandles.length > 0 && (
                <div className="profile-handles-extra">
                  {extraHandles.map((handle) => (
                    <Handle key={handle} handle={handle} iconSize={12} />
                  ))}
                </div>
              )}

              <div className="badge-strip">
                {result.isVerified && <span className="mini-badge">Verified</span>}
                {result.isPremium && <span className="mini-badge">Premium</span>}
                {result.isBusiness && <span className="mini-badge">Business</span>}
                {result.isBot && <span className="mini-badge">Bot</span>}
              </div>
            </div>
          </div>

          <dl className="details-dl">
            {result.bio && (
              <div className="details-row">
                <dt>Bio / About</dt>
                <dd>{result.bio}</dd>
              </div>
            )}

            {result.userId && (
              <div className="details-row">
                <dt>Platform ID</dt>
                <dd style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <code>{result.userId}</code>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ minHeight: 30, padding: '0.2rem 0.5rem' }}
                    onClick={() => copyValue('id', result.userId!)}
                    aria-label={`Copy ${platformName} ID`}
                  >
                    {copiedField === 'id' ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </dd>
              </div>
            )}

            {result.phone && (
              <div className="details-row">
                <dt>Phone</dt>
                <dd>{result.phone}</dd>
              </div>
            )}

            {result.lastSeen && (
              <div className="details-row">
                <dt>Activity / Status</dt>
                <dd>{result.lastSeen}</dd>
              </div>
            )}

            {result.birthday && (
              <div className="details-row">
                <dt>Birthday</dt>
                <dd>{result.birthday}</dd>
              </div>
            )}

            {result.commonChatsCount ? (
              <div className="details-row">
                <dt>Common chats</dt>
                <dd>{result.commonChatsCount}</dd>
              </div>
            ) : null}

            {(result.extraDetails ?? []).map((detail) => (
              <div className="details-row" key={`${detail.label}-${detail.value}`}>
                <dt>{detail.label}</dt>
                <dd>{detail.value}</dd>
              </div>
            ))}

            {result.businessDetails?.category && (
              <div className="details-row">
                <dt>Business Category</dt>
                <dd>{result.businessDetails.category}</dd>
              </div>
            )}

            {result.businessDetails?.website && (
              <div className="details-row">
                <dt>Website</dt>
                <dd>
                  <a
                    href={result.businessDetails.website}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: 'var(--accent-cyan)' }}
                  >
                    {result.businessDetails.website}
                  </a>
                </dd>
              </div>
            )}

            {result.businessDetails?.address && (
              <div className="details-row">
                <dt>Business Address</dt>
                <dd>{result.businessDetails.address}</dd>
              </div>
            )}

            {result.note && (
              <div className="details-row">
                <dt>Note</dt>
                <dd style={{ color: 'var(--text-muted)' }}>{result.note}</dd>
              </div>
            )}
          </dl>

          <div className="profile-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleShare()}>
              <Share2 size={15} aria-hidden="true" />
              Share profile
            </button>
            <span className="field-hint" role="status">
              {shareFeedback}
            </span>
          </div>
        </>
      ) : (
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '0.75rem',
            color: 'var(--text-muted)',
            paddingBlock: '0.5rem',
          }}
        >
          {result.status === 'error' ? (
            <ShieldAlert size={20} color="#fca5a5" aria-hidden="true" />
          ) : (
            <UserX size={20} aria-hidden="true" />
          )}
          <p style={{ margin: 0, fontSize: '0.92rem' }}>
            {result.note || `No public ${platformName} profile found for this number.`}
          </p>
        </div>
      )}
    </article>
  );
}
