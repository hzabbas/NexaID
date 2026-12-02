/* NexaID no-ICU TextDecoder shim.
 *
 * nodejs-mobile 18.20.4 for Android is compiled without ICU. Its built-in TextDecoder then throws
 * `"fatal" option is not supported on Node.js compiled without ICU` for `{ fatal: true }` and
 * rejects every encoding except utf-8/utf-16le. The wasm-bindgen glue in whatsapp-rust-bridge
 * (pulled in by Baileys) creates `new TextDecoder("utf-8", { ignoreBOM: true, fatal: true })` at
 * module load, so the WhatsApp connector chunk could not even be required on device.
 *
 * This file is injected verbatim as the esbuild banner of every Android chunk (see
 * build-android-bundle.mjs). When the engine has no ICU (or its TextDecoder rejects `fatal`), it
 * replaces globalThis.TextDecoder (and util.TextDecoder) with a pure-JS, WHATWG-compatible
 * decoder built on Buffer/StringDecoder: utf-8 (all labels), utf-16le and windows-1252
 * (latin1/ascii labels), with fatal, ignoreBOM and { stream } support. On a normal Node build it
 * does nothing. Plain ES5-level code, idempotent, and it never throws.
 */
(function (g, req) {
  'use strict';
  if (g.__nexaidNoIcuShim) return;

  var BufferCtor = req('buffer').Buffer;
  var StringDecoder = req('string_decoder').StringDecoder;

  var UTF8_LABELS = ['unicode-1-1-utf-8', 'unicode11utf8', 'unicode20utf8', 'utf-8', 'utf8', 'x-unicode20utf8'];
  var UTF16LE_LABELS = ['csunicode', 'iso-10646-ucs-2', 'ucs-2', 'unicode', 'unicodefeff', 'utf-16', 'utf-16le'];
  var WIN1252_LABELS = [
    'ansi_x3.4-1968', 'ascii', 'cp1252', 'cp819', 'csisolatin1', 'ibm819', 'iso-8859-1', 'iso-ir-100',
    'iso8859-1', 'iso88591', 'iso_8859-1', 'iso_8859-1:1987', 'l1', 'latin1', 'us-ascii', 'windows-1252',
    'x-cp1252',
  ];
  // windows-1252 code points for bytes 0x80..0x9F (WHATWG index); the rest equal latin1.
  var WIN1252_HIGH = [
    0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d,
    0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a,
    0x153, 0x9d, 0x17e, 0x178,
  ];

  function labelToEncoding(label) {
    var l = String(label).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase();
    if (UTF8_LABELS.indexOf(l) !== -1) return 'utf-8';
    if (UTF16LE_LABELS.indexOf(l) !== -1) return 'utf-16le';
    if (WIN1252_LABELS.indexOf(l) !== -1) return 'windows-1252';
    return null;
  }

  function invalidData(encoding) {
    var err = new TypeError('The encoded data was not valid for encoding ' + encoding);
    err.code = 'ERR_ENCODING_INVALID_ENCODED_DATA';
    return err;
  }

  function toBytes(input) {
    if (input === undefined || input === null) return new Uint8Array(0);
    if (BufferCtor.isBuffer(input)) return input;
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer) return new Uint8Array(input);
    var tag = Object.prototype.toString.call(input);
    if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') return new Uint8Array(input);
    var err = new TypeError(
      'The "input" argument must be an instance of ArrayBuffer or ArrayBufferView.'
    );
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }

  function asBuffer(u8) {
    return BufferCtor.isBuffer(u8) ? u8 : BufferCtor.from(u8.buffer, u8.byteOffset, u8.byteLength);
  }

  function concat(a, b) {
    if (!a || a.length === 0) return b;
    if (b.length === 0) return a;
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  /* WHATWG UTF-8 validation. Returns -1 when the bytes are invalid, otherwise the index where an
   * incomplete (but so far valid) trailing sequence starts, or len when the input is complete. */
  function utf8Scan(b, len) {
    var i = 0;
    while (i < len) {
      var c = b[i];
      if (c < 0x80) {
        i++;
        continue;
      }
      var need;
      var lo = 0x80;
      var hi = 0xbf;
      if (c >= 0xc2 && c <= 0xdf) {
        need = 1;
      } else if (c >= 0xe0 && c <= 0xef) {
        need = 2;
        if (c === 0xe0) lo = 0xa0;
        else if (c === 0xed) hi = 0x9f;
      } else if (c >= 0xf0 && c <= 0xf4) {
        need = 3;
        if (c === 0xf0) lo = 0x90;
        else if (c === 0xf4) hi = 0x8f;
      } else {
        return -1;
      }
      for (var j = 1; j <= need; j++) {
        if (i + j >= len) return i;
        var d = b[i + j];
        if (d < lo || d > hi) return -1;
        lo = 0x80;
        hi = 0xbf;
      }
      i += need + 1;
    }
    return len;
  }

  function hasLoneSurrogate(s) {
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        var n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (n >= 0xdc00 && n <= 0xdfff) {
          i++;
          continue;
        }
        return true;
      }
      if (c >= 0xdc00 && c <= 0xdfff) return true;
    }
    return false;
  }

  function replaceLoneSurrogates(s) {
    if (!hasLoneSurrogate(s)) return s;
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        var n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (n >= 0xdc00 && n <= 0xdfff) {
          out += s[i] + s[i + 1];
          i++;
        } else {
          out += '\ufffd';
        }
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        out += '\ufffd';
      } else {
        out += s[i];
      }
    }
    return out;
  }

  function decodeWin1252(u8) {
    var s = asBuffer(u8).toString('latin1');
    if (!/[\x80-\x9f]/.test(s)) return s;
    return s.replace(/[\x80-\x9f]/g, function (ch) {
      return String.fromCharCode(WIN1252_HIGH[ch.charCodeAt(0) - 0x80]);
    });
  }

  function TextDecoder(label, options) {
    if (!(this instanceof TextDecoder)) {
      throw new TypeError("Class constructor TextDecoder cannot be invoked without 'new'");
    }
    var encoding = labelToEncoding(label === undefined ? 'utf-8' : label);
    if (!encoding) {
      var err = new RangeError('The "' + label + '" encoding is not supported');
      err.code = 'ERR_ENCODING_NOT_SUPPORTED';
      throw err;
    }
    if (options !== undefined && options !== null && typeof options !== 'object' && typeof options !== 'function') {
      var oerr = new TypeError('The "options" argument must be of type object.');
      oerr.code = 'ERR_INVALID_ARG_TYPE';
      throw oerr;
    }
    this._encoding = encoding;
    this._fatal = Boolean(options && options.fatal);
    this._ignoreBOM = Boolean(options && options.ignoreBOM);
    this._pending = null; // fatal mode: bytes of an incomplete trailing sequence
    this._sd = null; // non-fatal mode: StringDecoder keeping partial sequences
    this._bomChecked = false;
  }

  TextDecoder.prototype._reset = function () {
    this._pending = null;
    this._sd = null;
    this._bomChecked = false;
  };

  TextDecoder.prototype._stripBom = function (s) {
    if (this._bomChecked || s.length === 0) return s;
    this._bomChecked = true;
    if (!this._ignoreBOM && s.charCodeAt(0) === 0xfeff) return s.slice(1);
    return s;
  };

  TextDecoder.prototype.decode = function (input, options) {
    var bytes = toBytes(input);
    var stream = Boolean(options && options.stream);
    var out;
    try {
      if (this._encoding === 'windows-1252') {
        out = decodeWin1252(bytes);
      } else if (this._fatal && this._encoding === 'utf-8') {
        var all = concat(this._pending, bytes);
        var end = utf8Scan(all, all.length);
        if (end === -1 || (!stream && end !== all.length)) throw invalidData('utf-8');
        this._pending = end < all.length ? all.slice(end) : null;
        out = end === 0 ? '' : asBuffer(all).toString('utf8', 0, end);
      } else if (this._fatal) {
        // utf-16le
        var all16 = concat(this._pending, bytes);
        var keep = all16.length % 2;
        var text = asBuffer(all16).toString('utf16le', 0, all16.length - keep);
        if (stream && text.length) {
          var last = text.charCodeAt(text.length - 1);
          if (last >= 0xd800 && last <= 0xdbff) {
            keep += 2;
            text = text.slice(0, -1);
          }
        }
        if (!stream && keep) throw invalidData('utf-16le');
        if (hasLoneSurrogate(text)) throw invalidData('utf-16le');
        this._pending = keep ? all16.slice(all16.length - keep) : null;
        out = text;
      } else {
        if (!this._sd) this._sd = new StringDecoder(this._encoding === 'utf-8' ? 'utf8' : 'utf16le');
        out = this._sd.write(asBuffer(bytes));
        if (!stream) out += this._sd.end();
        if (this._encoding === 'utf-16le') out = replaceLoneSurrogates(out);
      }
      out = this._stripBom(out);
    } catch (err) {
      this._reset();
      throw err;
    }
    if (!stream) this._reset();
    return out;
  };

  Object.defineProperty(TextDecoder.prototype, 'encoding', {
    configurable: true,
    enumerable: true,
    get: function () {
      return this._encoding;
    },
  });
  Object.defineProperty(TextDecoder.prototype, 'fatal', {
    configurable: true,
    enumerable: true,
    get: function () {
      return this._fatal;
    },
  });
  Object.defineProperty(TextDecoder.prototype, 'ignoreBOM', {
    configurable: true,
    enumerable: true,
    get: function () {
      return this._ignoreBOM;
    },
  });
  if (typeof Symbol === 'function' && Symbol.toStringTag) {
    Object.defineProperty(TextDecoder.prototype, Symbol.toStringTag, {
      configurable: true,
      value: 'TextDecoder',
    });
  }

  function TextEncoder() {}
  TextEncoder.prototype.encode = function (input) {
    var buf = BufferCtor.from(input === undefined ? '' : String(input), 'utf8');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  };
  TextEncoder.prototype.encodeInto = function (src, dest) {
    var bytes = this.encode(src);
    var n = Math.min(bytes.length, dest.length);
    // Do not split a multi-byte sequence.
    while (n > 0 && n < bytes.length && (bytes[n] & 0xc0) === 0x80) n--;
    dest.set(bytes.subarray(0, n));
    var read = asBuffer(bytes).toString('utf8', 0, n).length;
    return { read: read, written: n };
  };
  Object.defineProperty(TextEncoder.prototype, 'encoding', {
    configurable: true,
    enumerable: true,
    get: function () {
      return 'utf-8';
    },
  });

  function nativeDecoderIsUsable(Native) {
    if (typeof Native !== 'function') return false;
    try {
      var d = new Native('utf-8', { fatal: true, ignoreBOM: true });
      d.decode(new Uint8Array([0x68, 0x69]));
      new Native('latin1');
      return true;
    } catch (_) {
      return false;
    }
  }

  var proc = g.process;
  var noIcu = !proc || !proc.versions || typeof proc.versions.icu === 'undefined';
  var force = Boolean(proc && proc.env && proc.env.NEXAID_FORCE_NO_ICU_SHIM === '1');
  var installed = false;

  try {
    if (force || noIcu || !nativeDecoderIsUsable(g.TextDecoder)) {
      g.TextDecoder = TextDecoder;
      try {
        req('util').TextDecoder = TextDecoder;
      } catch (_) {}
      installed = true;
    }
    if (typeof g.TextEncoder !== 'function') {
      g.TextEncoder = TextEncoder;
    }
  } catch (_) {}

  try {
    Object.defineProperty(g, '__nexaidNoIcuShim', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: { installed: installed, TextDecoder: TextDecoder, TextEncoder: TextEncoder },
    });
  } catch (_) {
    g.__nexaidNoIcuShim = { installed: installed, TextDecoder: TextDecoder, TextEncoder: TextEncoder };
  }
})(globalThis, require);
