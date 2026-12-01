export interface CountryOption {
  code: string;
  label: string;
}

/** Short list of the most common regions; full E.164 input always works regardless. */
export const COUNTRIES: CountryOption[] = [
  { code: 'IR', label: 'Iran (+98)' },
  { code: 'US', label: 'USA (+1)' },
  { code: 'GB', label: 'UK (+44)' },
  { code: 'DE', label: 'Germany (+49)' },
  { code: 'FR', label: 'France (+33)' },
  { code: 'IT', label: 'Italy (+39)' },
  { code: 'ES', label: 'Spain (+34)' },
  { code: 'NL', label: 'Netherlands (+31)' },
  { code: 'SE', label: 'Sweden (+46)' },
  { code: 'RU', label: 'Russia (+7)' },
  { code: 'TR', label: 'Turkey (+90)' },
  { code: 'AE', label: 'UAE (+971)' },
  { code: 'SA', label: 'Saudi Arabia (+966)' },
  { code: 'QA', label: 'Qatar (+974)' },
  { code: 'KW', label: 'Kuwait (+965)' },
  { code: 'IQ', label: 'Iraq (+964)' },
  { code: 'AF', label: 'Afghanistan (+93)' },
  { code: 'PK', label: 'Pakistan (+92)' },
  { code: 'IN', label: 'India (+91)' },
  { code: 'CN', label: 'China (+86)' },
  { code: 'JP', label: 'Japan (+81)' },
  { code: 'KR', label: 'South Korea (+82)' },
  { code: 'ID', label: 'Indonesia (+62)' },
  { code: 'MY', label: 'Malaysia (+60)' },
  { code: 'AU', label: 'Australia (+61)' },
  { code: 'CA', label: 'Canada (+1)' },
  { code: 'BR', label: 'Brazil (+55)' },
  { code: 'MX', label: 'Mexico (+52)' },
  { code: 'EG', label: 'Egypt (+20)' },
  { code: 'ZA', label: 'South Africa (+27)' },
];

export const DEFAULT_COUNTRY = 'IR';
