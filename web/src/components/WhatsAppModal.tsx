import { useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { startWhatsAppQr } from '../lib/api';
import type { ConnectorState } from '../types';

interface WhatsAppModalProps {
  open: boolean;
  workspaceId: string;
  state: ConnectorState;
  onClose: () => void;
  onStateUpdate: (state: ConnectorState) => void;
}

export function WhatsAppModal({
  open,
  workspaceId,
  state,
  onClose,
  onStateUpdate,
}: WhatsAppModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const wasOpenRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;

    if (open && !dialog.open) {
      setError(null);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }

    if (justOpened && (state.status === 'disconnected' || state.status === 'error')) {
      setBusy(true);
      startWhatsAppQr(workspaceId)
        .then(({ state: next }) => onStateUpdate(next))
        .catch((err) =>
          setError(err instanceof Error ? err.message : 'Failed to start WhatsApp pairing.')
        )
        .finally(() => setBusy(false));
    }
  }, [open, workspaceId, state.status, onStateUpdate]);

  useEffect(() => {
    if (open && state.status === 'connected') {
      onClose();
    }
  }, [open, state.status, onClose]);

  const handleRefreshQr = async () => {
    setError(null);
    setBusy(true);
    try {
      const { state: next } = await startWhatsAppQr(workspaceId);
      onStateUpdate(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh WhatsApp QR code.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="nexa-dialog"
      aria-labelledby="wa-dialog-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h1 id="wa-dialog-title" className="dialog-title">
            Pair WhatsApp Account
          </h1>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close WhatsApp pairing dialog"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {state.status === 'pending_qr' && state.qrDataUrl ? (
          <div style={{ textAlign: 'center' }}>
            <div className="qr-box">
              <img src={state.qrDataUrl} alt="WhatsApp Linked Devices QR code" />
            </div>
            <ol
              style={{
                textAlign: 'start',
                color: 'var(--text-secondary)',
                fontSize: '0.88rem',
                marginTop: '1rem',
                paddingInlineStart: '1.25rem',
              }}
            >
              <li>Open WhatsApp on your phone.</li>
              <li>Go to Settings &gt; Linked Devices &gt; Link a Device.</li>
              <li>Point your camera at this QR code.</li>
            </ol>
          </div>
        ) : (
          <div style={{ padding: '1rem 0', textAlign: 'center' }}>
            <p className="field-hint">
              {state.message || 'Requesting WhatsApp Multi-Device pairing QR code...'}
            </p>
          </div>
        )}

        {(error || (state.status === 'error' && state.message)) && (
          <div className="inline-error-banner" role="status">
            <span>{error || state.message}</span>
          </div>
        )}

        <div className="dialog-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleRefreshQr}
            disabled={busy}
          >
            <RefreshCw size={16} aria-hidden="true" />
            {busy ? 'Generating...' : 'Regenerate QR'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
