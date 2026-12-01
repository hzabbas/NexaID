import { MessageCircle, Send, Smartphone, PlugZap, Unplug } from 'lucide-react';
import type { ConnectorState, PlatformId } from '../types';

interface ConnectorBarProps {
  states: Record<PlatformId, ConnectorState>;
  onOpenTelegram: () => void;
  onOpenWhatsApp: () => void;
  onDisconnect: (platform: PlatformId) => void;
}

function getChipInfo(status: ConnectorState['status']): { label: string; className: string } {
  switch (status) {
    case 'connected':
      return { label: 'Connected', className: 'status-chip connected' };
    case 'connecting':
    case 'pending_code':
    case 'pending_password':
    case 'pending_qr':
      return { label: 'Authorizing', className: 'status-chip pending' };
    case 'error':
      return { label: 'Error', className: 'status-chip error' };
    default:
      return { label: 'Disconnected', className: 'status-chip disconnected' };
  }
}

export function ConnectorBar({
  states,
  onOpenTelegram,
  onOpenWhatsApp,
  onDisconnect,
}: ConnectorBarProps) {
  const tg = states.telegram;
  const wa = states.whatsapp;
  const tgChip = getChipInfo(tg.status);
  const waChip = getChipInfo(wa.status);

  return (
    <section aria-labelledby="connectors-heading">
      <div className="section-heading-row">
        <h2 id="connectors-heading" className="section-title">
          1. Connect Your Messenger Accounts
        </h2>
      </div>

      <div className="connectors-grid">
        <article
          className={`connector-card ${tg.status === 'connected' ? 'is-connected' : ''}`}
        >
          <div className="connector-top">
            <div className="connector-identity">
              <div className="platform-badge-icon telegram" aria-hidden="true">
                <Send size={20} />
              </div>
              <div>
                <h3 className="connector-name">Telegram</h3>
                <p className="connector-meta">
                  {tg.status === 'connected'
                    ? tg.accountLabel || tg.phoneMasked || 'Active MTProto session'
                    : tg.message || 'Login via Phone + OTP or QR Code'}
                </p>
              </div>
            </div>
            <span className={tgChip.className}>{tgChip.label}</span>
          </div>

          <div>
            {tg.status === 'connected' ? (
              <button
                type="button"
                className="btn btn-danger-ghost btn-sm"
                onClick={() => onDisconnect('telegram')}
              >
                <Unplug size={16} aria-hidden="true" />
                Disconnect Telegram
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={onOpenTelegram}
              >
                <PlugZap size={16} aria-hidden="true" />
                {tg.status === 'pending_code' ||
                tg.status === 'pending_password' ||
                tg.status === 'pending_qr'
                  ? 'Resume Telegram Login'
                  : 'Connect Telegram'}
              </button>
            )}
          </div>
        </article>

        <article
          className={`connector-card ${wa.status === 'connected' ? 'is-connected' : ''}`}
        >
          <div className="connector-top">
            <div className="connector-identity">
              <div className="platform-badge-icon whatsapp" aria-hidden="true">
                <MessageCircle size={20} />
              </div>
              <div>
                <h3 className="connector-name">WhatsApp</h3>
                <p className="connector-meta">
                  {wa.status === 'connected'
                    ? wa.accountLabel || wa.phoneMasked || 'Active Linked Device'
                    : wa.message || 'Pair via WhatsApp Linked Devices QR'}
                </p>
              </div>
            </div>
            <span className={waChip.className}>{waChip.label}</span>
          </div>

          <div>
            {wa.status === 'connected' ? (
              <button
                type="button"
                className="btn btn-danger-ghost btn-sm"
                onClick={() => onDisconnect('whatsapp')}
              >
                <Unplug size={16} aria-hidden="true" />
                Disconnect WhatsApp
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={onOpenWhatsApp}
              >
                <PlugZap size={16} aria-hidden="true" />
                {wa.status === 'pending_qr' ? 'View WhatsApp QR' : 'Connect WhatsApp'}
              </button>
            )}
          </div>
        </article>

        <article className="connector-card is-muted" aria-label="Bale connector coming soon">
          <div className="connector-top">
            <div className="connector-identity">
              <div className="platform-badge-icon bale" aria-hidden="true">
                <Smartphone size={20} />
              </div>
              <div>
                <h3 className="connector-name">Bale</h3>
                <p className="connector-meta">Scheduled for Phase 2 release</p>
              </div>
            </div>
            <span className="status-chip disconnected">Coming Soon</span>
          </div>
          <p className="field-hint" style={{ margin: 0 }}>
            Extensible connector slot reserved for future Bale integration.
          </p>
        </article>
      </div>
    </section>
  );
}
