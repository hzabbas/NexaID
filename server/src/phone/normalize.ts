import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/min';

export interface NormalizedPhone {
  e164: string;
  digits: string;
  international: string;
  country?: string;
}

/**
 * Parses and normalizes a user-supplied phone number to E.164 format.
 * Accepts local formats when a default country code (e.g., "IR", "US") is provided.
 */
export function normalizePhoneNumber(
  rawInput: string,
  defaultCountry: CountryCode = 'IR'
): NormalizedPhone {
  const cleaned = rawInput.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) {
    throw new Error('Phone number is required.');
  }

  const parsed = cleaned.startsWith('+')
    ? parsePhoneNumberFromString(cleaned)
    : parsePhoneNumberFromString(cleaned, defaultCountry);

  if (!parsed || !parsed.isValid()) {
    throw new Error('Invalid phone number format. Include country code or select the right region.');
  }

  const e164 = parsed.number;
  return {
    e164,
    digits: e164.replace(/^\+/, ''),
    international: parsed.formatInternational(),
    country: parsed.country,
  };
}
