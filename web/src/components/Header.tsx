import { ShieldCheck, Sparkles, LogOut } from 'lucide-react';
import type { QuotaSnapshot } from '../types';

interface HeaderProps {
  quota: QuotaSnapshot | null;
  hasAnyConnection: boolean;
  onOpenPrivacy: () => void;
  onDisconnectAll: () => void;
  disconnectingAll: boolean;
}

export function Header({
  quota,
  hasAnyConnection,
  onOpenPrivacy,
  onDisconnectAll,
  disconnectingAll,
}: HeaderProps) {
  return (
    <header className="glass-panel top-header">
      <div className="brand-group">
        <div className="brand-mark" aria-hidden="true">
          <Sparkles size={22} />
        </div>
        <div>
          <h1 className="brand-title">NexaID</h1>
          <p className="brand-subtitle">
            Real-time messenger identity lookup via your own authenticated sessions
          </p>
        </div>
      </div>

      <div className="header-actions">
        {quota && (
          <div className="quota-pill" title="Daily lookup safety quota per workspace">
            <span>Daily Quota:</span>
            <strong>
              {quota.remaining} / {quota.limit}
            </strong>
          </div>
        )}

        <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenPrivacy}>
          <ShieldCheck size={16} aria-hidden="true" />
          Session Safety
        </button>

        {hasAnyConnection && (
          <button
            type="button"
            className="btn btn-danger-ghost btn-sm"
            onClick={onDisconnectAll}
            disabled={disconnectingAll}
          >
            <LogOut size={16} aria-hidden="true" />
            {disconnectingAll ? 'Wiping...' : 'Disconnect All'}
          </button>
        )}
      </div>
    </header>
  );
}
