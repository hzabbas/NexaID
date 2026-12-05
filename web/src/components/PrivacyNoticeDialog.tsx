import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

interface PrivacyNoticeDialogProps {
  open: boolean;
  onClose: () => void;
}

export function PrivacyNoticeDialog({ open, onClose }: PrivacyNoticeDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="nexa-dialog"
      closedby="any"
      aria-labelledby="privacy-dialog-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <img src="/logo.png" alt="" className="brand-logo" style={{ width: 38, height: 38 }} />
            <div>
              <h1 id="privacy-dialog-title" className="dialog-title">
                NexaID · About &amp; Safety
              </h1>
              <span className="dev-signature">Developed by Abbas Hz</span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close about and safety dialog"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <ul
          style={{
            margin: 0,
            paddingInlineStart: '1.2rem',
            display: 'grid',
            gap: '0.65rem',
            color: 'var(--text-secondary)',
            fontSize: '0.91rem',
          }}
        >
          <li>
            <strong>On-device / Real-time only:</strong> Target phone numbers, names, avatars, and
            bios are displayed in real time and never written to any external database.
          </li>
          <li>
            <strong>Your own sessions:</strong> Lookups run strictly through the Telegram and
            WhatsApp sessions you authorize yourself.
          </li>
          <li>
            <strong>Account safety guardrails:</strong> A 3-second pause between lookups helps
            protect your accounts from messenger-side flood restrictions. There is no daily
            lookup cap.
          </li>
          <li>
            <strong>Clean cleanup:</strong> Temporary Telegram contacts are removed immediately
            after lookup, and <em>Disconnect</em> logs out and wipes session files.
          </li>
        </ul>

        <div className="dialog-actions">
          <button type="button" className="btn btn-primary" onClick={onClose} autoFocus>
            Got It
          </button>
        </div>
      </div>
    </dialog>
  );
}
