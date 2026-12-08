import { useRef, useState, type FormEvent } from 'react';
import { AlertCircle, Search } from 'lucide-react';
import { COUNTRIES, DEFAULT_COUNTRY } from '../lib/countries';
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
  const [defaultCountry, setDefaultCountry] = useState(DEFAULT_COUNTRY);
  const [phone, setPhone] = useState('');
  const [phoneInvalid, setPhoneInvalid] = useState(false);
  const phoneInputRef = useRef<HTMLInputElement>(null);

  const hasConnected =
    states.telegram.status === 'connected' ||
    states.whatsapp.status === 'connected' ||
    states.bale.status === 'connected' ||
    states.rubika.status === 'connected';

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
    <section className="lookup-panel" aria-labelledby="lookup-heading">
      <h2 id="lookup-heading" className="lookup-title">
        2. Phone Profile Lookup
      </h2>
      <p className="lookup-subtitle">
        Query public Telegram, WhatsApp, Bale and Rubika profiles in real time. Tap any photo to
        enlarge and zoom.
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
                {COUNTRIES.map((option) => (
                  <option key={option.code} value={option.code}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-group" style={{ marginBlockEnd: 0 }}>
              <label htmlFor="lookup-phone" className="field-label">
                Phone Number <span aria-hidden="true">*</span>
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
                placeholder="09123456789 or +989123456789"
                required
                minLength={7}
                aria-invalid={phoneInvalid ? 'true' : 'false'}
                aria-describedby={
                  phoneInvalid ? 'lookup-phone-hint lookup-phone-err' : 'lookup-phone-hint'
                }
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
                Accepts local numbers for the selected region or full E.164 format.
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
                {searching ? 'Querying...' : 'Lookup Profile'}
              </button>
            </div>
          </div>

          <div className="platform-toggles-row" role="group" aria-label="Platforms to query">
            <label className="platform-pill-toggle">
              <input
                type="checkbox"
                name="platforms"
                value="telegram"
                checked={selectedPlatforms.includes('telegram')}
                onChange={() => onTogglePlatform('telegram')}
              />
              Telegram ({states.telegram.status === 'connected' ? 'Ready' : 'Offline'})
            </label>

            <label className="platform-pill-toggle">
              <input
                type="checkbox"
                name="platforms"
                value="whatsapp"
                checked={selectedPlatforms.includes('whatsapp')}
                onChange={() => onTogglePlatform('whatsapp')}
              />
              WhatsApp ({states.whatsapp.status === 'connected' ? 'Ready' : 'Offline'})
            </label>

            <label className="platform-pill-toggle">
              <input
                type="checkbox"
                name="platforms"
                value="bale"
                checked={selectedPlatforms.includes('bale')}
                onChange={() => onTogglePlatform('bale')}
              />
              Bale ({states.bale.status === 'connected' ? 'Ready' : 'Offline'})
            </label>

            <label className="platform-pill-toggle">
              <input
                type="checkbox"
                name="platforms"
                value="rubika"
                checked={selectedPlatforms.includes('rubika')}
                onChange={() => onTogglePlatform('rubika')}
              />
              Rubika ({states.rubika.status === 'connected' ? 'Ready' : 'Offline'})
            </label>
          </div>

          {!hasConnected && (
            <p className="field-hint" style={{ marginTop: '0.8rem', marginBottom: 0 }}>
              Connect Telegram, WhatsApp, Bale or Rubika above to start looking up profiles.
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
