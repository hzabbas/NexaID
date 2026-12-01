import { useRef, useState, type FormEvent } from 'react';
import { AlertCircle, Search } from 'lucide-react';
import type { ConnectorState, PlatformId } from '../types';

interface LookupFormProps {
  states: Record<PlatformId, ConnectorState>;
  selectedPlatforms: PlatformId[];
  onTogglePlatform: (platform: PlatformId) => void;
  onSubmitLookup: (phone: string, defaultCountry: string) => Promise<void>;
  searching: boolean;
  error: string | null;
}

export function LookupForm({
  states,
  selectedPlatforms,
  onTogglePlatform,
  onSubmitLookup,
  searching,
  error,
}: LookupFormProps) {
  const [defaultCountry, setDefaultCountry] = useState('IR');
  const [phone, setPhone] = useState('');
  const [phoneInvalid, setPhoneInvalid] = useState(false);
  const phoneInputRef = useRef<HTMLInputElement>(null);

  const hasConnected =
    states.telegram.status === 'connected' || states.whatsapp.status === 'connected';

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const input = phoneInputRef.current;
    if (input && !input.checkValidity()) {
      setPhoneInvalid(true);
      input.focus();
      return;
    }
    setPhoneInvalid(false);
    await onSubmitLookup(phone, defaultCountry);
  };

  return (
    <section className="glass-panel lookup-panel" aria-labelledby="lookup-heading">
      <h2 id="lookup-heading" className="lookup-title">
        2. Real-Time Phone Profile Lookup
      </h2>
      <p className="lookup-subtitle">
        Enter any phone number to inspect live Telegram and WhatsApp public profiles. Results are
        never stored.
      </p>

      <search>
        <form onSubmit={handleSubmit} noValidate>
          <div className="lookup-row">
            <div className="field-group" style={{ marginBlockEnd: 0 }}>
              <label htmlFor="lookup-country" className="field-label">
                Region
              </label>
              <select
                id="lookup-country"
                name="defaultCountry"
                className="control-select"
                value={defaultCountry}
                onChange={(e) => setDefaultCountry(e.target.value)}
              >
                <option value="IR">Iran (+98)</option>
                <option value="US">USA (+1)</option>
                <option value="GB">UK (+44)</option>
                <option value="DE">Germany (+49)</option>
                <option value="AE">UAE (+971)</option>
                <option value="TR">Turkey (+90)</option>
                <option value="CA">Canada (+1)</option>
              </select>
            </div>

            <div className="field-group" style={{ marginBlockEnd: 0 }}>
              <label htmlFor="lookup-phone" className="field-label">
                Target Phone Number <span aria-hidden="true">*</span>
              </label>
              <input
                ref={phoneInputRef}
                id="lookup-phone"
                name="phone"
                type="tel"
                autoComplete="tel"
                enterKeyHint="search"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="control-input"
                placeholder="e.g. 09123456789 or +989123456789"
                required
                minLength={7}
                aria-invalid={phoneInvalid ? 'true' : 'false'}
                aria-describedby={phoneInvalid ? 'lookup-phone-hint lookup-phone-err' : 'lookup-phone-hint'}
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  if (phoneInvalid && e.target.checkValidity()) {
                    setPhoneInvalid(false);
                  }
                }}
                onBlur={(e) => {
                  if (e.target.value.trim().length > 0) {
                    setPhoneInvalid(!e.target.checkValidity());
                  }
                }}
              />
              <span id="lookup-phone-hint" className="field-hint">
                Accepts local format for the chosen region or full E.164 (+country code).
              </span>
              <div id="lookup-phone-err" className="field-error">
                Error: Enter a valid phone number (at least 7 digits).
              </div>
            </div>

            <div className="field-group" style={{ marginBlockEnd: 0 }}>
              <span className="field-label" aria-hidden="true">
                &nbsp;
              </span>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={searching || !hasConnected}
              >
                <Search size={18} aria-hidden="true" />
                {searching ? 'Checking...' : 'Lookup Profile'}
              </button>
            </div>
          </div>

          <fieldset className="fieldset-clean">
            <legend>Platforms to Query</legend>
            <div className="platform-toggles">
              <label className="checkbox-label-row">
                <input
                  type="checkbox"
                  name="platforms"
                  value="telegram"
                  checked={selectedPlatforms.includes('telegram')}
                  onChange={() => onTogglePlatform('telegram')}
                />
                Telegram ({states.telegram.status === 'connected' ? 'Ready' : 'Not Connected'})
              </label>

              <label className="checkbox-label-row">
                <input
                  type="checkbox"
                  name="platforms"
                  value="whatsapp"
                  checked={selectedPlatforms.includes('whatsapp')}
                  onChange={() => onTogglePlatform('whatsapp')}
                />
                WhatsApp ({states.whatsapp.status === 'connected' ? 'Ready' : 'Not Connected'})
              </label>

              <label className="checkbox-label-row" style={{ opacity: 0.55, cursor: 'not-allowed' }}>
                <input type="checkbox" disabled />
                Bale (Coming Soon)
              </label>
            </div>
          </fieldset>

          {!hasConnected && (
            <p className="field-hint" style={{ marginTop: '0.85rem', marginBottom: 0 }}>
              Connect at least one account above (Telegram or WhatsApp) to enable live lookups.
            </p>
          )}

          {error && (
            <div className="inline-error-banner" role="status">
              <AlertCircle size={18} aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
        </form>
      </search>
    </section>
  );
}
