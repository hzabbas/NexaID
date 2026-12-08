import { MessageCircle, MessageSquare, MessagesSquare, Send, PlugZap, Unplug } from 'lucide-react';
import type { ConnectorState, PlatformId } from '../types';

interface ConnectorBarProps {
  states: Record<PlatformId, ConnectorState>;
  onOpenTelegram: () => void;
  onOpenWhatsApp: () => void;
  onOpenBale: () => void;
  onOpenRubika: () => void;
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
    case 'pending_pair_code':
      return { label: 'Authorizing', className: 'status-chip pending' };
    case 'error':
      return { label: 'Error', className: 'status-chip error' };
    default:
      return { label: 'Offline', className: 'status-chip disconnected' };
  }
}

export function ConnectorBar({
  states,
  onOpenTelegram,
  onOpenWhatsApp,
  onOpenBale,
  onOpenRubika,
  onDisconnect,
}: ConnectorBarProps) {
  const tg = states.telegram;
  const wa = states.whatsapp;
  const bale = states.bale;
  const rubika = states.rubika;
  const tgChip = getChipInfo(tg.status);
  const waChip = getChipInfo(wa.status);
  const baleChip = getChipInfo(bale.status);
  const rubikaChip = getChipInfo(rubika.status);

  return (
    <section aria-labelledby="connectors-heading">
      <div className="section-heading-row">
        <h2 id="connectors-heading" className="section-title">
          1. Connected Accounts
        </h2>
      </div>

      <div className="connectors-grid">
        <article className={`connector-card ${tg.status === 'connected' ? 'is-connected' : ''}`}>
          <div className="connector-top">
            <div className="connector-identity">
              <div className="platform-badge-icon telegram" aria-hidden="true">
                <Send size={20} />
              </div>
              <div style={{ minWidth: 0 }}>
                <h3 className="connector-name">Telegram</h3>
                <p className="connector-meta">
                  {tg.status === 'connected'
                    ? tg.accountLabel || tg.phoneMasked || 'Active MTProto session'
                    : tg.message || 'Sign in with Phone + OTP or QR Code'}
                </p>
              </div>
            </div>
            <span className={tgChip.className}>
              <span className="status-dot" aria-hidden="true" />
              {tgChip.label}
            </span>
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
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenTelegram}>
                <PlugZap size={16} aria-hidden="true" />
                {tg.status !== 'disconnected' && tg.status !== 'error'
                  ? 'Resume Login'
                  : 'Connect Telegram'}
              </button>
            )}
          </div>
        </article>

        <article className={`connector-card ${wa.status === 'connected' ? 'is-connected' : ''}`}>
          <div className="connector-top">
            <div className="connector-identity">
              <div className="platform-badge-icon whatsapp" aria-hidden="true">
                <MessageCircle size={20} />
              </div>
              <div style={{ minWidth: 0 }}>
                <h3 className="connector-name">WhatsApp</h3>
                <p className="connector-meta">
                  {wa.status === 'connected'
                    ? wa.accountLabel || wa.phoneMasked || 'Active Linked Device'
                    : wa.message || 'Link with your phone number or a QR code'}
                </p>
              </div>
            </div>
            <span className={waChip.className}>
              <span className="status-dot" aria-hidden="true" />
              {waChip.label}
            </span>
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
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenWhatsApp}>
                <PlugZap size={16} aria-hidden="true" />
                {wa.status !== 'disconnected' && wa.status !== 'error'
                  ? 'Resume Linking'
                  : 'Connect WhatsApp'}
              </button>
            )}
          </div>
        </article>

        <article className={`connector-card ${bale.status === 'connected' ? 'is-connected' : ''}`}>
          <div className="connector-top">
            <div className="connector-identity">
              <div className="platform-badge-icon bale" aria-hidden="true">
                <MessagesSquare size={20} />
              </div>
              <div style={{ minWidth: 0 }}>
                <h3 className="connector-name">Bale</h3>
                <p className="connector-meta">
                  {bale.status === 'connected'
                    ? bale.accountLabel || bale.phoneMasked || 'Active Bale session'
                    : bale.message || 'Sign in with your Bale phone number'}
                </p>
              </div>
            </div>
            <span className={baleChip.className}>
              <span className="status-dot" aria-hidden="true" />
              {baleChip.label}
            </span>
          </div>

          <div>
            {bale.status === 'connected' ? (
              <button
                type="button"
                className="btn btn-danger-ghost btn-sm"
                onClick={() => onDisconnect('bale')}
              >
                <Unplug size={16} aria-hidden="true" />
                Disconnect Bale
              </button>
            ) : (
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenBale}>
                <PlugZap size={16} aria-hidden="true" />
                {bale.status !== 'disconnected' && bale.status !== 'error'
                  ? 'Resume Login'
                  : 'Connect Bale'}
              </button>
            )}
          </div>
        </article>

        <article className={`connector-card ${rubika.status === 'connected' ? 'is-connected' : ''}`}>
          <div className="connector-top">
            <div className="connector-identity">
              <div className="platform-badge-icon rubika" aria-hidden="true">
                <MessageSquare size={20} />
              </div>
              <div style={{ minWidth: 0 }}>
                <h3 className="connector-name">Rubika</h3>
                <p className="connector-meta">
                  {rubika.status === 'connected'
                    ? rubika.accountLabel || rubika.phoneMasked || 'Active Rubika session'
                    : rubika.message || 'Sign in with your Rubika phone number'}
                </p>
              </div>
            </div>
            <span className={rubikaChip.className}>
              <span className="status-dot" aria-hidden="true" />
              {rubikaChip.label}
            </span>
          </div>

          <div>
            {rubika.status === 'connected' ? (
              <button
                type="button"
                className="btn btn-danger-ghost btn-sm"
                onClick={() => onDisconnect('rubika')}
              >
                <Unplug size={16} aria-hidden="true" />
                Disconnect Rubika
              </button>
            ) : (
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenRubika}>
                <PlugZap size={16} aria-hidden="true" />
                {rubika.status !== 'disconnected' && rubika.status !== 'error'
                  ? 'Resume Login'
                  : 'Connect Rubika'}
              </button>
            )}
          </div>
        </article>
      </div>
    </section>
  );
}
