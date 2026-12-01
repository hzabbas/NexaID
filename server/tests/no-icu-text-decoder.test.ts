import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// The Android engine (nodejs-mobile 18, no ICU) rejects `new TextDecoder('utf-8', { fatal: true })`.
// scripts/no-icu-text-decoder.cjs is injected into every Android chunk and swaps in a pure-JS
// decoder there. These tests load it against a sandboxed global that has no usable native decoder
// and compare its output with the real (ICU) TextDecoder of the Node running the tests.

const here = path.dirname(fileURLToPath(import.meta.url));
const shimPath = path.resolve(here, '../../scripts/no-icu-text-decoder.cjs');
const require = createRequire(import.meta.url);

type DecoderCtor = new (label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }) => {
  decode(input?: unknown, options?: { stream?: boolean }): string;
  readonly encoding: string;
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
};

function loadShim(): { installed: boolean; TextDecoder: DecoderCtor } {
  const source = fs.readFileSync(shimPath, 'utf8');
  class NoIcuDecoder {
    constructor(_label?: string, options?: { fatal?: boolean }) {
      if (options?.fatal) {
        const err = new TypeError('"fatal" option is not supported on Node.js compiled without ICU') as TypeError & {
          code: string;
        };
        err.code = 'ERR_NO_ICU';
        throw err;
      }
    }
  }
  const fakeGlobal: Record<string, unknown> = {
    TextDecoder: NoIcuDecoder,
    TextEncoder: globalThis.TextEncoder,
    process: { versions: { node: '18.20.4' }, env: {} },
  };
  const fakeRequire = (id: string) => (id === 'util' ? {} : require(id));
  new Function('globalThis', 'require', source)(fakeGlobal, fakeRequire);
  assert.equal(fakeGlobal.TextDecoder !== NoIcuDecoder, true, 'shim must replace the ICU-less decoder');
  return fakeGlobal.__nexaidNoIcuShim as { installed: boolean; TextDecoder: DecoderCtor };
}

const shim = loadShim();
const Shim = shim.TextDecoder;
const Native = globalThis.TextDecoder as unknown as DecoderCtor;

function outcome(fn: () => string): string {
  try {
    return 'ok:' + JSON.stringify(fn());
  } catch (err) {
    return 'throw:' + (err as Error).name;
  }
}

function randomBytes(seed: number, length: number): Uint8Array {
  let x = seed >>> 0 || 1;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    // Bias towards bytes that form (and break) multi-byte sequences.
    const r = (x >>> 0) % 10;
    out[i] = r < 3 ? (x >>> 8) & 0x7f : r < 7 ? 0x80 | ((x >>> 8) & 0x3f) : 0xc0 | ((x >>> 8) & 0x3f);
  }
  return out;
}

test('shim installs when the native TextDecoder rejects fatal (no ICU)', () => {
  assert.equal(shim.installed, true);
  const d = new Shim('utf-8', { ignoreBOM: true, fatal: true });
  assert.equal(d.encoding, 'utf-8');
  assert.equal(d.fatal, true);
  assert.equal(d.ignoreBOM, true);
  assert.equal(d.decode(), '');
  assert.equal(Object.prototype.toString.call(d), '[object TextDecoder]');
});

test('shim leaves a full-ICU Node untouched', () => {
  const source = fs.readFileSync(shimPath, 'utf8');
  const fakeGlobal: Record<string, unknown> = {
    TextDecoder: globalThis.TextDecoder,
    process: { versions: { node: '22', icu: '77.1' }, env: {} },
  };
  new Function('globalThis', 'require', source)(fakeGlobal, require);
  assert.equal(fakeGlobal.TextDecoder, globalThis.TextDecoder);
  assert.equal((fakeGlobal.__nexaidNoIcuShim as { installed: boolean }).installed, false);
});

test('utf-8 decoding matches the native decoder (fatal and replacement modes)', () => {
  const samples: Uint8Array[] = [
    Buffer.from('hello'),
    Buffer.from('سلام دنیا – héllo 👋🏽 漢字'),
    Buffer.from([0xef, 0xbb, 0xbf, 0x61]),
    Buffer.from([0xff]),
    Buffer.from([0xc0, 0x80]),
    Buffer.from([0xed, 0xa0, 0x80]),
    Buffer.from([0xf4, 0x90, 0x80, 0x80]),
    Buffer.from([0xe2, 0x82]),
    Buffer.from([0x61, 0xf0, 0x9f, 0x98]),
  ];
  for (let seed = 1; seed <= 400; seed++) samples.push(randomBytes(seed, 1 + (seed % 23)));

  for (const bytes of samples) {
    for (const fatal of [false, true]) {
      for (const ignoreBOM of [false, true]) {
        const expected = outcome(() => new Native('utf-8', { fatal, ignoreBOM }).decode(bytes));
        const actual = outcome(() => new Shim('utf-8', { fatal, ignoreBOM }).decode(bytes));
        assert.equal(actual, expected, `bytes=${Buffer.from(bytes).toString('hex')} fatal=${fatal} ignoreBOM=${ignoreBOM}`);
      }
    }
  }
});

test('utf-8 streaming across chunk boundaries matches the native decoder', () => {
  const text = Buffer.from('\ufeffa€😀b سلام 🇮🇷');
  for (const fatal of [false, true]) {
    for (let split = 0; split <= text.length; split++) {
      const run = (Ctor: DecoderCtor) =>
        outcome(() => {
          const d = new Ctor('utf8', { fatal });
          return d.decode(text.subarray(0, split), { stream: true }) + d.decode(text.subarray(split));
        });
      assert.equal(run(Shim), run(Native), `split=${split} fatal=${fatal}`);
    }
  }
  // A truncated sequence at the end of a non-streaming call is an error in fatal mode.
  const d = new Shim('utf-8', { fatal: true });
  assert.equal(d.decode(Buffer.from([0xe2, 0x82]), { stream: true }), '');
  assert.throws(() => d.decode(), TypeError);
  // ...and the decoder is reusable afterwards.
  assert.equal(d.decode(Buffer.from('ok')), 'ok');
});

test('accepts ArrayBuffer, DataView, typed arrays and Buffer; rejects other inputs', () => {
  const bytes = Buffer.from('nexaid ✓');
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const d = new Shim('utf-8', { fatal: true });
  assert.equal(d.decode(bytes), 'nexaid ✓');
  assert.equal(d.decode(ab), 'nexaid ✓');
  assert.equal(d.decode(new Uint8Array(ab)), 'nexaid ✓');
  assert.equal(d.decode(new DataView(ab)), 'nexaid ✓');
  const padded = new Uint8Array(ab.byteLength + 4);
  padded.set(new Uint8Array(ab), 2);
  assert.equal(d.decode(padded.subarray(2, 2 + ab.byteLength)), 'nexaid ✓');
  assert.throws(() => d.decode('text' as unknown), TypeError);
});

test('utf-16le and windows-1252 (latin1/ascii labels) match the native decoder', () => {
  const utf16 = Buffer.from('hi سلام 😀', 'utf16le');
  for (const fatal of [false, true]) {
    assert.equal(new Shim('utf-16le', { fatal }).decode(utf16), new Native('utf-16le', { fatal }).decode(utf16));
  }
  const loneSurrogate = Buffer.from([0x3d, 0xd8, 0x61, 0x00]);
  assert.equal(new Shim('utf-16le').decode(loneSurrogate), new Native('utf-16le').decode(loneSurrogate));
  assert.throws(() => new Shim('utf-16le', { fatal: true }).decode(loneSurrogate), TypeError);
  assert.throws(() => new Shim('utf-16le', { fatal: true }).decode(Buffer.from([0x61])), TypeError);

  const all = new Uint8Array(256).map((_, i) => i);
  for (const label of ['latin1', 'ascii', 'iso-8859-1', 'windows-1252', 'us-ascii']) {
    const shimmed = new Shim(label);
    assert.equal(shimmed.encoding, 'windows-1252');
    assert.equal(shimmed.decode(all), new Native(label).decode(all), label);
  }
  assert.equal(new Shim(' UTF8 ').encoding, 'utf-8');
  assert.throws(() => new Shim('shift_jis'), RangeError);
});
