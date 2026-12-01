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
          <h1 id="privacy-dialog-title" className="dialog-title">
            Session Safety &amp; Zero-Storage Design
          </h1>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close privacy dialog"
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
            fontSize: '0.92rem',
          }}
        >
          <li>
            <strong>Real-time only:</strong> Target phone numbers, names, avatars, and bios are
            streamed directly to your browser and are never saved in a database.
          </li>
          <li>
            <strong>Your own sessions:</strong> Lookups run strictly through the Telegram and
            WhatsApp sessions you explicitly authorize.
          </li>
          <li>
            <strong>Safety rate limits:</strong> NexaID caps usage at 15 lookups per 24 hours with
            a cooldown between queries to help protect your accounts from anti-spam triggers.
          </li>
          <li>
            <strong>Clean teardown:</strong> Telegram contacts imported temporarily for a lookup are
            deleted immediately, and clicking <em>Disconnect</em> logs out and wipes session data.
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
