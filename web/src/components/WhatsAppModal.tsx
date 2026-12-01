import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, Loader2, QrCode, RefreshCw, Smartphone, X } from 'lucide-react';
import { startWhatsAppPairingCode, startWhatsAppQr } from '../lib/api';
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

  const isAndroidApp = typeof navigator !== 'undefined' && navigator.userAgent.includes(ANDROID_APP_USER_AGENT);
  const isWorking = state.status === 'connecting';

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;

    if (open && !dialog.open) {
      setError(null);
      setCopied(false);
      if (state.status === 'pending_qr') setMode('qr');
      if (state.status === 'pending_pair_code') setMode('phone');
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }

    if (justOpened) {
      setBusy(false);
    }
  }, [open, state.status]);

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

  const showCode = state.status === 'pending_pair_code' && state.pairingCode;
  const showQr = state.status === 'pending_qr' && state.qrDataUrl;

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

            <button type="submit" className="btn btn-primary" disabled={busy || isWorking}>
              {busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Smartphone size={16} aria-hidden="true" />}
              {busy ? 'Requesting code...' : 'Get link code'}
            </button>
          </form>
        )}

        {!showCode && !showQr && mode === 'qr' && (
          <div style={{ textAlign: 'center' }}>
            <p className="field-hint">
              {isWorking && state.message
                ? state.message
                : 'Generate a QR code and scan it with WhatsApp on your phone.'}
            </p>
            <button type="button" className="btn btn-primary" onClick={handleGenerateQr} disabled={busy || isWorking}>
              {busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <QrCode size={16} aria-hidden="true" />}
              {busy ? 'Generating...' : 'Generate QR code'}
            </button>
          </div>
        )}

        {isWorking && !showCode && !showQr && mode === 'phone' && (
          <p className="field-hint" style={{ margin: 0 }}>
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
