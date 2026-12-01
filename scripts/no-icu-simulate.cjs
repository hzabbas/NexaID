/* Preload (`node -r scripts/no-icu-simulate.cjs`) that makes a regular Node build behave like the
 * ICU-less nodejs-mobile engine on Android, as far as our bundle can tell: TextDecoder rejects
 * `fatal` with ERR_NO_ICU and every encoding but utf-8/utf-16le, `Intl` is gone, and
 * process.versions.icu is hidden. Used by the Android bundle build guard and the unit tests. */
'use strict';
const Native = globalThis.TextDecoder;
const SUPPORTED = ['utf-8', 'utf8', 'unicode-1-1-utf-8', 'utf-16le', 'utf-16'];
class NoIcuTextDecoder {
  constructor(encoding = 'utf-8', options = {}) {
    const label = String(encoding).trim().toLowerCase();
    if (!SUPPORTED.includes(label)) {
      const err = new RangeError(`The "${encoding}" encoding is not supported`);
      err.code = 'ERR_ENCODING_NOT_SUPPORTED';
      throw err;
    }
    if (options && options.fatal) {
      const err = new TypeError('"fatal" option is not supported on Node.js compiled without ICU');
      err.code = 'ERR_NO_ICU';
      throw err;
    }
    this._d = new Native(label, { ignoreBOM: Boolean(options && options.ignoreBOM) });
  }
  decode(input, options) {
    return this._d.decode(input, options);
  }
  get encoding() {
    return this._d.encoding;
  }
}
globalThis.TextDecoder = NoIcuTextDecoder;
try {
  require('util').TextDecoder = NoIcuTextDecoder;
} catch {}
delete globalThis.Intl;
try {
  const versions = { ...process.versions };
  delete versions.icu;
  delete versions.unicode;
  Object.defineProperty(process, 'versions', { value: Object.freeze(versions), configurable: true });
} catch {}
