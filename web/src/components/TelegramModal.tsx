import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, QrCode, Smartphone, X } from 'lucide-react';
import {
  startTelegramPhoneAuth,
  startTelegramQrAuth,
  verifyTelegramCode,
  verifyTelegramPassword,
} from '../lib/api';
import type { ConnectorState } from '../types';

interface TelegramModalProps {
  open: boolean;
  workspaceId: string;
  state: ConnectorState;
  hasDefaultTelegramApi: boolean;
  onClose: () => void;
  onStateUpdate: (state: ConnectorState) => void;
}

export function TelegramModal({
  open,
  workspaceId,
  state,
  hasDefaultTelegramApi,
  onClose,
  onStateUpdate,
}: TelegramModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [authMode, setAuthMode] = useState<'phone' | 'qr'>('phone');
  const [phone, setPhone] = useState('');
  const [defaultCountry, setDefaultCountry] = useState('IR');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [apiId, setApiId] = useState('');
  const [apiHash, setApiHash] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      setError(null);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (open && state.status === 'connected') {
      onClose();
    }
  }, [open, state.status, onClose]);

  const parsedApiCreds = () => ({
    apiId: apiId.trim() ? Number(apiId.trim()) : undefined,
    apiHash: apiHash.trim() || undefined,
  });

  const handleSendPhone = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const { state: next } = await startTelegramPhoneAuth(workspaceId, {
        phone,
        defaultCountry,
        ...parsedApiCreds(),
      });
      onStateUpdate(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send Telegram code.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCode = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const { state: next } = await verifyTelegramCode(workspaceId, code);
      onStateUpdate(next);
      setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid verification code.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyPassword = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const { state: next } = await verifyTelegramPassword(workspaceId, password);
      onStateUpdate(next);
      setPassword('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid 2FA password.');
    } finally {
      setBusy(false);
    }
  };

  const handleStartQr = async () => {
    setError(null);
    setBusy(true);
    try {
      const { state: next } = await startTelegramQrAuth(workspaceId, parsedApiCreds());
      onStateUpdate(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start Telegram QR login.');
    } finally {
      setBusy(false);
    }
  };

  const needsCustomCreds = !hasDefaultTelegramApi;

  return (
    <dialog
      ref={dialogRef}
      className="nexa-dialog"
      aria-labelledby="tg-dialog-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h1 id="tg-dialog-title" className="dialog-title">
            Connect Telegram Account
          </h1>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close Telegram connection dialog"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="tab-switch" role="group" aria-label="Telegram login method">
          <button
            type="button"
            className={`tab-btn ${authMode === 'phone' ? 'active' : ''}`}
            onClick={() => {
              setAuthMode('phone');
              setError(null);
            }}
          >
            <Smartphone size={15} style={{ verticalAlign: 'middle', marginInlineEnd: 6 }} />
            Phone + OTP
          </button>
          <button
            type="button"
            className={`tab-btn ${authMode === 'qr' ? 'active' : ''}`}
            onClick={() => {
              setAuthMode('qr');
              setError(null);
            }}
          >
            <QrCode size={15} style={{ verticalAlign: 'middle', marginInlineEnd: 6 }} />
            QR Code
          </button>
        </div>

        <details className="details-disclosure" open={needsCustomCreds}>
          <summary>
            {needsCustomCreds
              ? 'Telegram App API Credentials (Required)'
              : 'Custom Telegram App API Credentials (Optional)'}
          </summary>
          <p className="field-hint" style={{ marginTop: 0 }}>
            Get your own API ID &amp; API Hash from{' '}
            <a
              href="https://my.telegram.org"
              target="_blank"
              rel="noreferrer"
              style={{ color: 'var(--accent-cyan)' }}
            >
              my.telegram.org
            </a>
            .
          </p>
          <div className="field-group">
            <label htmlFor="tg-api-id" className="field-label">
              API ID
            </label>
            <input
              id="tg-api-id"
              name="apiId"
              type="text"
              inputMode="numeric"
              className="control-input"
              placeholder="e.g. 12345678"
              value={apiId}
              onChange={(e) => setApiId(e.target.value)}
              required={needsCustomCreds}
            />
          </div>
          <div className="field-group" style={{ marginBlockEnd: 0 }}>
            <label htmlFor="tg-api-hash" className="field-label">
              API Hash
            </label>
            <input
              id="tg-api-hash"
              name="apiHash"
              type="text"
              className="control-input"
              placeholder="32-character hex string"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={apiHash}
              onChange={(e) => setApiHash(e.target.value)}
              required={needsCustomCreds}
            />
          </div>
        </details>

        {state.status === 'pending_password' ? (
          <form onSubmit={handleVerifyPassword}>
            <div className="field-group">
              <label htmlFor="tg-2fa" className="field-label">
                Telegram 2FA Cloud Password
              </label>
              <span id="tg-2fa-hint" className="field-hint">
                {state.message || 'Enter your Two-Step Verification password.'}
              </span>
              <div className="password-wrapper">
                <input
                  id="tg-2fa"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  className="control-input"
                  autoComplete="current-password"
                  aria-describedby="tg-2fa-hint"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  aria-pressed={showPassword}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((prev) => !prev)}
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>
            <div className="dialog-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Verifying...' : 'Unlock Telegram Session'}
              </button>
            </div>
          </form>
        ) : authMode === 'qr' ? (
          <div>
            {state.status === 'pending_qr' && state.qrDataUrl ? (
              <div style={{ textAlign: 'center' }}>
                <div className="qr-box">
                  <img src={state.qrDataUrl} alt="Telegram desktop link QR code" />
                </div>
                <p className="field-hint" style={{ marginTop: '0.85rem' }}>
                  {state.message}
                </p>
              </div>
            ) : (
              <p className="field-hint">
                Generate a temporary QR code and scan it from Telegram &gt; Settings &gt; Devices
                &gt; Link Desktop Device.
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleStartQr}
                disabled={busy}
              >
                {busy
                  ? 'Generating...'
                  : state.status === 'pending_qr'
                    ? 'Refresh QR Code'
                    : 'Generate Telegram QR'}
              </button>
            </div>
          </div>
        ) : state.status === 'pending_code' ? (
          <form onSubmit={handleVerifyCode}>
            <div className="field-group">
              <label htmlFor="tg-otp" className="field-label">
                Verification Code ({state.phoneMasked})
              </label>
              <span id="tg-otp-hint" className="field-hint">
                {state.message || 'Check your Telegram app or SMS for the login code.'}
              </span>
              <input
                id="tg-otp"
                name="code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                className="control-input"
                aria-describedby="tg-otp-hint"
                placeholder="e.g. 12345"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoFocus
              />
            </div>
            <div className="dialog-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Signing in...' : 'Verify Code'}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSendPhone}>
            <div className="field-group">
              <label htmlFor="tg-region" className="field-label">
                Default Country
              </label>
              <select
                id="tg-region"
                name="defaultCountry"
                className="control-select"
                value={defaultCountry}
                onChange={(e) => setDefaultCountry(e.target.value)}
              >
                <option value="IR">Iran (+98)</option>
                <option value="US">United States (+1)</option>
                <option value="GB">United Kingdom (+44)</option>
                <option value="DE">Germany (+49)</option>
                <option value="AE">UAE (+971)</option>
                <option value="TR">Turkey (+90)</option>
              </select>
            </div>
            <div className="field-group">
              <label htmlFor="tg-phone" className="field-label">
                Your Telegram Phone Number
              </label>
              <span id="tg-phone-hint" className="field-hint">
                Format: +989123456789 or 09123456789
              </span>
              <input
                id="tg-phone"
                name="phone"
                type="tel"
                autoComplete="tel"
                enterKeyHint="send"
                className="control-input"
                aria-describedby="tg-phone-hint"
                placeholder="09123456789"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                autoFocus
              />
            </div>
            <div className="dialog-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Sending Code...' : 'Send Verification Code'}
              </button>
            </div>
          </form>
        )}

        {(error || (state.status === 'error' && state.message)) && (
          <div className="inline-error-banner" role="status">
            <span>{error || state.message}</span>
          </div>
        )}
      </div>
    </dialog>
  );
}
