import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, MessagesSquare, Smartphone, X } from 'lucide-react';
import {
  cancelBaleAuth,
  startBalePhoneAuth,
  verifyBaleCode,
  verifyBalePassword,
} from '../lib/api';
import { COUNTRIES, DEFAULT_COUNTRY } from '../lib/countries';
import type { ConnectorState } from '../types';

interface BaleModalProps {
  open: boolean;
  workspaceId: string;
  state: ConnectorState;
  onClose: () => void;
  onStateUpdate: (state: ConnectorState) => void;
}

export function BaleModal({
  open,
  workspaceId,
  state,
  onClose,
  onStateUpdate,
}: BaleModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [phone, setPhone] = useState('');
  const [country, setCountry] = useState(DEFAULT_COUNTRY);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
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
    if (open && state.status === 'connected') onClose();
  }, [open, state.status, onClose]);

  const run = async (
    action: () => Promise<{ state: ConnectorState }>,
    fallback: string
  ): Promise<boolean> => {
    setError(null);
    setBusy(true);
    try {
      const { state: next } = await action();
      onStateUpdate(next);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSendPhone = (event: FormEvent) => {
    event.preventDefault();
    void run(
      () => startBalePhoneAuth(workspaceId, { phone: phone.trim(), defaultCountry: country }),
      'Failed to send the Bale login code.'
    );
  };

  const handleVerifyCode = (event: FormEvent) => {
    event.preventDefault();
    void run(() => verifyBaleCode(workspaceId, code), 'Invalid Bale verification code.').then(
      (ok) => {
        if (ok) setCode('');
      }
    );
  };

  const handleVerifyPassword = (event: FormEvent) => {
    event.preventDefault();
    void run(
      () => verifyBalePassword(workspaceId, password),
      'Invalid Bale two-step verification password.'
    ).then((ok) => {
      if (ok) setPassword('');
    });
  };

  const handleCancel = () => {
    void run(() => cancelBaleAuth(workspaceId), 'Failed to cancel the Bale login.');
  };

  return (
    <dialog
      ref={dialogRef}
      className="nexa-dialog"
      aria-labelledby="bale-dialog-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h1 id="bale-dialog-title" className="dialog-title">
            Connect Bale Account
          </h1>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close Bale connection dialog"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <p className="field-hint" style={{ margin: 0 }}>
          Use your own Bale account. The session token is stored encrypted on this device and can
          be revoked from Bale &gt; Settings &gt; Devices.
        </p>

        {state.status === 'pending_password' ? (
          <form onSubmit={handleVerifyPassword}>
            <div className="field-group">
              <label htmlFor="bale-2fa" className="field-label">
                Bale Two-Step Verification Password
              </label>
              <span id="bale-2fa-hint" className="field-hint">
                {state.message || 'Enter your Bale two-step verification password.'}
              </span>
              <div className="password-wrapper">
                <input
                  id="bale-2fa"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  className="control-input"
                  autoComplete="current-password"
                  aria-describedby="bale-2fa-hint"
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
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
              <button type="button" className="btn btn-secondary" onClick={handleCancel} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Verifying...' : 'Unlock Bale Session'}
              </button>
            </div>
          </form>
        ) : state.status === 'pending_code' ? (
          <form onSubmit={handleVerifyCode}>
            <div className="field-group">
              <label htmlFor="bale-otp" className="field-label">
                Verification Code ({state.phoneMasked})
              </label>
              <span id="bale-otp-hint" className="field-hint">
                {state.message || 'Check your Bale app or SMS for the login code.'}
              </span>
              <input
                id="bale-otp"
                name="code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                className="control-input"
                aria-describedby="bale-otp-hint"
                placeholder="e.g. 12345"
                required
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoFocus
              />
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn btn-secondary" onClick={handleCancel} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Signing in...' : 'Verify Code'}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSendPhone}>
            <div className="field-group">
              <label htmlFor="bale-region" className="field-label">
                Country
              </label>
              <select
                id="bale-region"
                name="defaultCountry"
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
            <div className="field-group">
              <label htmlFor="bale-phone" className="field-label">
                Your Bale Phone Number
              </label>
              <span id="bale-phone-hint" className="field-hint">
                Format: +989123456789 or 09123456789
              </span>
              <input
                id="bale-phone"
                name="phone"
                type="tel"
                autoComplete="tel"
                enterKeyHint="send"
                className="control-input"
                aria-describedby="bale-phone-hint"
                placeholder="09123456789"
                required
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                autoFocus
              />
            </div>
            <div className="dialog-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                <Smartphone size={16} aria-hidden="true" />
                {busy ? 'Sending Code...' : 'Send Login Code'}
              </button>
            </div>
          </form>
        )}

        {(error || (state.status === 'error' && state.message)) && (
          <div className="inline-error-banner" role="status">
            <MessagesSquare size={18} aria-hidden="true" />
            <span>{error || state.message}</span>
          </div>
        )}
      </div>
    </dialog>
  );
}
