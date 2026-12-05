import { ShieldCheck, LogOut } from 'lucide-react';

interface HeaderProps {
  hasAnyConnection: boolean;
  onOpenPrivacy: () => void;
  onDisconnectAll: () => void;
  disconnectingAll: boolean;
}

export function Header({
  hasAnyConnection,
  onOpenPrivacy,
  onDisconnectAll,
  disconnectingAll,
}: HeaderProps) {
  return (
    <header className="top-header">
      <div className="brand-group">
        <img src="/logo.png" alt="NexaID logo" className="brand-logo" />
        <div style={{ minWidth: 0 }}>
          <h1 className="brand-title">NexaID</h1>
          <p className="brand-subtitle">Real-time messenger profile lookup</p>
        </div>
      </div>

      <div className="header-actions">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenPrivacy}>
          <ShieldCheck size={16} aria-hidden="true" />
          About &amp; Safety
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
