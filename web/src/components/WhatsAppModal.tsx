import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, Loader2, QrCode, RefreshCw, Smartphone, X } from 'lucide-react';
import { startWhatsAppPairingCode, startWhatsAppQr, cancelWhatsAppPairing } from '../lib/api';
import { COUNTRIES, DEFAULT_COUNTRY } from '../lib/countries';
import type { ConnectorState } from '../types';

interface WhatsAppModalProps {
  open: boolean;
  workspaceId: string;
  state: ConnectorState;
  onClose: () => void;
  onStateUpdate: (state: ConnectorState) => void;
}

type PairingMode = 'phone' | 'qr';

const ANDROID_APP_USER_AGENT = 'NexaIDAndroid';

/**
 * Longer than every server-side bound (60s pairing timer + reconnect backoff), so a request that
 * is still "connecting" after this really is stuck.
 */
const STALL_TIMEOUT_MS = 80_000;

export function WhatsAppModal({
  open,
  workspaceId,
  state,
  onClose,
  onStateUpdate,
}: WhatsAppModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const wasOpenRef = useRef(false);

  const [mode, setMode] = useState<PairingMode>('phone');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [phone, setPhone] = useState('');
  const [country, setCountry] = useState(DEFAULT_COUNTRY);

  const isAndroidApp =
    typeof navigator !== 'undefined' && navigator.userAgent.includes(ANDROID_APP_USER_AGENT);

  const attemptEnded = state.status === 'error' || state.status === 'disconnected';
  /**
   * Once WhatsApp has handed out a code it stays on screen until the attempt really ends.
   * The socket briefly reconnects while WhatsApp finishes the link, and during that window the
   * status is `connecting` — dropping back to the number form there is what made the flow look
   * like it "jumped back to the first step".
   */
  const showCode = Boolean(state.pairingCode) && !attemptEnded;
  const showQr = state.status === 'pending_qr' && Boolean(state.qrDataUrl) && !attemptEnded;
  const isWorking = state.status === 'connecting';
  const linking = state.status === 'connecting' && Boolean(state.pairingCode);
  const attemptActive = showCode || showQr || isWorking;

  /**
   * Safety net for a request that never resolves.
   *
   * Every server-side step is bounded, but if the engine process dies mid-request no state
   * update can ever arrive and the dialog would spin forever. The dialog sits in the top layer,
   * so the page-level "reconnecting" banner is hidden behind it - this keeps the user informed
   * and gives them a way out.
   */
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (!isWorking) {
      setStalled(false);
      return;
    }
    const timer = window.setTimeout(() => setStalled(true), STALL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [isWorking]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;

    if (open && !dialog.open) {
      setError(null);
      setCopied(false);
      setBusy(false);
      if (state.status === 'pending_qr') setMode('qr');
      if (state.status === 'pending_pair_code' || state.pairingCode) setMode('phone');
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }

    if (justOpened) {
      setBusy(false);
    }
  }, [open, state.status, state.pairingCode]);

  useEffect(() => {
    if (open && state.status === 'connected') {
      onClose();
    }
  }, [open, state.status, onClose]);

  const runAction = async (action: () => Promise<{ state: ConnectorState }>, fallback: string) => {
    setError(null);
    setBusy(true);
    try {
      const { state: next } = await action();
      onStateUpdate(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  };

  const requestCode = async () => {
    if (!phone.trim()) {
      setError('Enter the phone number that is registered with your WhatsApp account.');
      return;
    }
    await runAction(
      () => startWhatsAppPairingCode(workspaceId, { phone: phone.trim(), defaultCountry: country }),
      'Failed to request a WhatsApp link code.'
    );
  };

  const handleRequestCode = (event: FormEvent) => {
    event.preventDefault();
    void requestCode();
  };

  const handleGenerateQr = async () => {
    await runAction(() => startWhatsAppQr(workspaceId), 'Failed to generate the WhatsApp QR code.');
  };

  const handleCopyCode = async () => {
    if (!state.pairingCode) return;
    try {
      await navigator.clipboard.writeText(state.pairingCode.replace(/-/g, ''));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard access may be blocked; the code stays visible on screen
    }
  };

  const handleRefresh = () => {
    if (mode === 'qr') {
      void handleGenerateQr();
      return;
    }
    void requestCode();
  };

  /** Aborts an attempt that is still connecting, so the dialog never traps the user. */
  const handleCancel = async () => {
    setBusy(true);
    setError(null);
    try {
      const { state: next } = await cancelWhatsAppPairing(workspaceId);
      onStateUpdate(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel the WhatsApp attempt.');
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
            Link WhatsApp
          </h1>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close WhatsApp linking dialog"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {!attemptActive && (
          <div className="tab-switch" role="tablist" aria-label="WhatsApp linking method">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'phone'}
              className={`tab-btn ${mode === 'phone' ? 'active' : ''}`}
              onClick={() => {
                setMode('phone');
                setError(null);
              }}
            >
              <Smartphone size={15} aria-hidden="true" />
              Phone number
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'qr'}
              className={`tab-btn ${mode === 'qr' ? 'active' : ''}`}
              onClick={() => {
                setMode('qr');
                setError(null);
              }}
            >
              <QrCode size={15} aria-hidden="true" />
              QR code
            </button>
          </div>
        )}

        {showCode && (
          <div className="pairing-panel">
            <p className="pairing-caption">
              Enter this code in WhatsApp on {state.phoneMasked || 'your phone'}:
            </p>
            <button
              type="button"
              className="pairing-code"
              onClick={handleCopyCode}
              aria-label="Copy WhatsApp link code"
            >
              <span>{state.pairingCode}</span>
              {copied ? <Check size={18} aria-hidden="true" /> : <Copy size={18} aria-hidden="true" />}
            </button>
            {linking ? (
              <p className="pairing-reconnect" role="status">
                <Loader2 size={14} className="spin" aria-hidden="true" />
                {state.message || 'Reconnecting to WhatsApp...'}
              </p>
            ) : (
              <p className="field-hint" style={{ marginBlock: '0 0.6rem' }}>
                Codes expire about a minute after they are issued, so enter it right away.
              </p>
            )}
            <ol className="pairing-steps">
              <li>Open WhatsApp on your phone.</li>
              <li>
                Go to <strong>Settings</strong> &gt; <strong>Linked devices</strong>.
              </li>
              <li>
                Tap <strong>Link a device</strong> &gt; <strong>Link with phone number</strong>.
              </li>
              <li>Type the code above.</li>
            </ol>
          </div>
        )}

        {showQr && (
          <div style={{ textAlign: 'center' }}>
            <div className="qr-box">
              <img src={state.qrDataUrl} alt="WhatsApp Linked Devices QR code" />
            </div>
            <ol className="pairing-steps">
              <li>Open WhatsApp on your phone.</li>
              <li>
                Go to <strong>Settings</strong> &gt; <strong>Linked devices</strong> &gt;{' '}
                <strong>Link a device</strong>.
              </li>
              <li>Point your camera at this QR code.</li>
            </ol>
          </div>
        )}

        {!showCode && !showQr && mode === 'phone' && (
          <form onSubmit={handleRequestCode} className="pairing-form">
            <div className="field-group" style={{ marginBlockEnd: 0 }}>
              <label htmlFor="wa-country" className="field-label">
                Region
              </label>
              <select
                id="wa-country"
                className="control-select"
                value={country}
                onChange={(event) => setCountry(event.target.value)}
                disabled={busy}
              >
                {COUNTRIES.map((option) => (
                  <option key={option.code} value={option.code}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-group" style={{ marginBlockEnd: 0 }}>
              <label htmlFor="wa-phone" className="field-label">
                WhatsApp phone number
              </label>
              <input
                id="wa-phone"
                className="control-input"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder="09123456789 or +989123456789"
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                disabled={busy}
              />
              <span className="field-hint">
                {isAndroidApp
                  ? 'Recommended on this device: no second screen needed to scan a QR code.'
                  : 'WhatsApp sends an 8-digit code you type into the app.'}
              </span>
            </div>

            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || (isWorking && !stalled)}
            >
              {busy || (isWorking && !stalled) ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : (
                <Smartphone size={16} aria-hidden="true" />
              )}
              {busy || (isWorking && !stalled) ? 'Requesting code...' : 'Get link code'}
            </button>
            {stalled && isWorking && (
              <p className="field-error" role="alert">
                WhatsApp did not answer. The local engine may have restarted — try again.
              </p>
            )}
          </form>
        )}

        {!showCode && !showQr && mode === 'qr' && (
          <div style={{ textAlign: 'center' }}>
            <p className="field-hint">
              {isWorking && state.message
                ? state.message
                : 'Generate a QR code and scan it with WhatsApp on your phone.'}
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleGenerateQr}
              disabled={busy || isWorking}
            >
              {busy || isWorking ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : (
                <QrCode size={16} aria-hidden="true" />
              )}
              {busy || isWorking ? 'Generating...' : 'Generate QR code'}
            </button>
          </div>
        )}

        {isWorking && !showCode && !showQr && mode === 'phone' && (
          <p className="field-hint" role="status" style={{ margin: 0 }}>
            {state.message || 'Talking to WhatsApp...'}
          </p>
        )}

        {(error || (state.status === 'error' && state.message)) && (
          <div className="inline-error-banner" role="status">
            <span>{error || state.message}</span>
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
          {isWorking && !showCode && !showQr && (
            <button type="button" className="btn btn-secondary" onClick={handleCancel} disabled={busy}>
              {busy ? 'Cancelling...' : 'Cancel'}
            </button>
          )}
          {(showCode || showQr || state.status === 'error') && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleRefresh}
              disabled={busy || (mode === 'phone' && !phone.trim())}
            >
              <RefreshCw size={16} aria-hidden="true" />
              {busy ? 'Working...' : 'Regenerate'}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
