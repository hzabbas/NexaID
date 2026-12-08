import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const esbuild = require(path.resolve('web/node_modules/esbuild'));

const rootDir = process.cwd();
const androidAssetsDir = path.resolve(rootDir, 'android/app/src/main/assets/nodejs-project');
const webDistSrc = path.resolve(rootDir, 'web/dist');
const webDistDest = path.join(androidAssetsDir, 'web-dist');

const cryptoBanner =
  'if (typeof globalThis.crypto === "undefined") { globalThis.crypto = require("crypto").webcrypto; }';

// nodejs-mobile 18.20.4 for Android is built without ICU, so its TextDecoder throws
// `"fatal" option is not supported on Node.js compiled without ICU` for { fatal: true } (and
// rejects encodings other than utf-8/utf-16le). Baileys pulls in whatsapp-rust-bridge, whose
// wasm-bindgen glue runs `new TextDecoder("utf-8", { ignoreBOM: true, fatal: true })` at module
// load, which broke WhatsApp pairing on device. The shim swaps in a pure-JS WHATWG decoder only
// when the engine lacks ICU; it runs first in every chunk (idempotent, no-op on full-ICU Node).
const noIcuShimPath = path.resolve(rootDir, 'scripts/no-icu-text-decoder.cjs');
const noIcuSimulatePath = path.resolve(rootDir, 'scripts/no-icu-simulate.cjs');
const noIcuShim = fs.readFileSync(noIcuShimPath, 'utf8');
const androidBanner = `${noIcuShim}\n${cryptoBanner}`;

// Diagnostics only: NEXAID_DIAG_SOURCEMAP=1 emits external sourcemaps (no sourceMappingURL comment,
// so the bundled JS bytes are identical to release) and moves them OUT of the APK assets dir into
// android-diag-sourcemaps/ before the content hash is computed. Release builds don't set this.
const diagSourcemap = process.env.NEXAID_DIAG_SOURCEMAP === '1';
const diagSourcemapDir = path.resolve(rootDir, 'android-diag-sourcemaps');
const diagOptions = diagSourcemap ? { sourcemap: 'external', sourcesContent: true } : {};

const sharedAlias = {
  bufferutil: path.resolve(rootDir, 'server/node_modules/bufferutil/fallback.js'),
  'utf-8-validate': path.resolve(rootDir, 'server/node_modules/utf-8-validate/fallback.js'),
};

console.log('[NexaID] Building frontend bundle...');
execSync('npm --prefix web run build', { stdio: 'inherit' });

fs.rmSync(androidAssetsDir, { recursive: true, force: true });
fs.mkdirSync(androidAssetsDir, { recursive: true });

console.log('[NexaID] Copying web/dist into Android assets...');
fs.cpSync(webDistSrc, webDistDest, { recursive: true });

const splitConnectorsPlugin = {
  name: 'split-connectors',
  setup(build) {
    build.onResolve({ filter: /^\.\/telegram\.js$/ }, (args) => {
      if (args.importer.endsWith('registry.ts')) {
        return { path: './connector-telegram.cjs', external: true };
      }
      return undefined;
    });
    build.onResolve({ filter: /^\.\/whatsapp\.js$/ }, (args) => {
      if (args.importer.endsWith('registry.ts')) {
        return { path: './connector-whatsapp.cjs', external: true };
      }
      return undefined;
    });
    build.onResolve({ filter: /^\.\/bale\.js$/ }, (args) => {
      if (args.importer.endsWith('registry.ts')) {
        return { path: './connector-bale.cjs', external: true };
      }
      return undefined;
    });
  },
};

// nodejs-mobile 18.20.4 for Android is built without ICU, so V8 rejects Unicode property escapes
// (\p{...} / \P{...}) at compile time ("Invalid regular expression"), which aborts main.cjs before
// any of our code runs. path-to-regexp 8.x (express 5 -> router 2) declares its parameter-name
// regexes with \p{ID_Start}/\p{ID_Continue}. Route parameter names in this app are ASCII, so the
// ASCII subset is equivalent here. The build fails if the expected source text is not found, so a
// path-to-regexp upgrade that changes it is noticed instead of silently shipping a broken bundle.
const PATH_TO_REGEXP_REPLACEMENTS = [
  ['const ID_START = /^[$_\\p{ID_Start}]$/u;', 'const ID_START = /^[$_A-Za-z]$/u;'],
  ['const ID_CONTINUE = /^[$\\u200c\\u200d\\p{ID_Continue}]$/u;', 'const ID_CONTINUE = /^[$\\u200c\\u200d0-9A-Za-z_]$/u;'],
  [
    'const ID = /^[$_\\p{ID_Start}][$\\u200c\\u200d\\p{ID_Continue}]*$/u;',
    'const ID = /^[$_A-Za-z][$\\u200c\\u200d0-9A-Za-z_]*$/u;',
  ],
];

const noIcuPathToRegexpPlugin = {
  name: 'no-icu-path-to-regexp',
  setup(build) {
    build.onLoad({ filter: /[\\/]path-to-regexp[\\/]dist[\\/]index\.js$/ }, async (args) => {
      let source = await fs.promises.readFile(args.path, 'utf8');
      for (const [from, to] of PATH_TO_REGEXP_REPLACEMENTS) {
        if (!source.includes(from)) {
          throw new Error(`[NexaID] path-to-regexp source changed (${args.path}); expected: ${from}`);
        }
        source = source.split(from).join(to);
      }
      if (/\\[pP]\{/.test(source)) {
        throw new Error(`[NexaID] Unicode property escape still present in ${args.path} after patching`);
      }
      return { contents: source, loader: 'js' };
    });
  },
};

console.log('[NexaID] Bundling core HTTP/WS server (lazy connectors)...');
await esbuild.build({
  entryPoints: [path.resolve(rootDir, 'server/src/index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  minify: true,
  banner: { js: androidBanner },
  outfile: path.join(androidAssetsDir, 'main-impl.cjs'),
  external: ['sharp'],
  alias: sharedAlias,
  plugins: [splitConnectorsPlugin, noIcuPathToRegexpPlugin],
  logLevel: 'info',
  ...diagOptions,
});

console.log('[NexaID] Bundling Telegram connector chunk...');
await esbuild.build({
  entryPoints: [path.resolve(rootDir, 'server/src/connectors/telegram.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  minify: true,
  banner: { js: androidBanner },
  outfile: path.join(androidAssetsDir, 'connector-telegram.cjs'),
  external: ['sharp'],
  alias: sharedAlias,
  plugins: [noIcuPathToRegexpPlugin],
  logLevel: 'info',
  ...diagOptions,
});

console.log('[NexaID] Bundling WhatsApp connector chunk...');
await esbuild.build({
  entryPoints: [path.resolve(rootDir, 'server/src/connectors/whatsapp.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  minify: true,
  banner: { js: androidBanner },
  outfile: path.join(androidAssetsDir, 'connector-whatsapp.cjs'),
  external: ['sharp'],
  alias: sharedAlias,
  plugins: [noIcuPathToRegexpPlugin],
  logLevel: 'info',
  ...diagOptions,
});

console.log('[NexaID] Bundling Bale connector chunk...');
await esbuild.build({
  entryPoints: [path.resolve(rootDir, 'server/src/connectors/bale.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  minify: true,
  banner: { js: androidBanner },
  outfile: path.join(androidAssetsDir, 'connector-bale.cjs'),
  external: ['sharp'],
  alias: sharedAlias,
  plugins: [noIcuPathToRegexpPlugin],
  logLevel: 'info',
  ...diagOptions,
});

// Tiny entry loader. The app starts main.cjs; it requires the real bundle and, if that throws while
// compiling or running its top level (e.g. a SyntaxError that the engine rejects), appends the
// stack synchronously to the boot log the app shows on its failure screen, then exits 1. Plain
// ES5-level code only, so the loader itself can't hit the same class of engine incompatibility.
// Runtime (post-load) uncaught exceptions stay with the server's own handlers in index.ts, which
// log them to stderr (piped into the same boot log) and keep the server alive.
const loaderSource = `'use strict';
function nexaidBootLog(text) {
  try {
    var fs = require('fs');
    var p = require('path');
    var logPath = process.env.NEXAID_BOOT_LOG || p.join(__dirname, '..', 'node-boot.log');
    fs.appendFileSync(logPath, '[FATAL] ' + new Date().toISOString() + ' ' + text + '\\n');
  } catch (_) {}
}
function nexaidFatal(kind, err) {
  var text = kind + ': ' + (err && err.stack ? err.stack : String(err));
  nexaidBootLog(text);
  try { process.stderr.write(text + '\\n'); } catch (_) {}
}
try {
  require('./main-impl.cjs');
} catch (err) {
  nexaidFatal('Fatal error loading main-impl.cjs', err);
  process.exit(1);
}
`;
fs.writeFileSync(path.join(androidAssetsDir, 'main.cjs'), loaderSource, 'utf8');

// Guard: the Android engine has no ICU, so any Unicode property escape in a shipped chunk would
// fail to compile on device. Fail the build here instead of shipping it.
function findUnicodePropertyEscapes(dir) {
  const offenders = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.cjs')) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    // Covers regex literals (\p{L}) and RegExp-constructor strings ("\\p{L}") alike, plus \P{...}.
    const re = /\\+[pP]\{[^}]*\}/g;
    let m;
    while ((m = re.exec(text))) {
      offenders.push(`${name}@${m.index}: ...${text.slice(Math.max(0, m.index - 60), m.index + 40)}...`);
      if (offenders.length > 20) break;
    }
  }
  return offenders;
}
const propertyEscapes = findUnicodePropertyEscapes(androidAssetsDir);
if (propertyEscapes.length) {
  console.error('[NexaID] Unicode property escapes found in Android bundle (unsupported without ICU):');
  for (const o of propertyEscapes) console.error('  ' + o);
  process.exit(1);
}
console.log('[NexaID] No Unicode property escapes in Android .cjs chunks.');

// Guard: load the connector chunks in a child Node that mimics the ICU-less Android engine
// (TextDecoder rejects `fatal`, no Intl, no process.versions.icu). Requiring a chunk runs its
// module-level code, which is exactly where the WhatsApp pairing failure came from. Also checks
// that the shim is active and decodes the way wasm-bindgen expects.
const noIcuCheck = `
const assert = require('assert');
for (const chunk of ['connector-whatsapp.cjs', 'connector-telegram.cjs', 'connector-bale.cjs']) {
  require(require('path').join(process.argv[1], chunk));
}
assert.ok(globalThis.__nexaidNoIcuShim && globalThis.__nexaidNoIcuShim.installed, 'no-ICU TextDecoder shim not installed');
const d = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
assert.strictEqual(d.decode(Buffer.from('WhatsApp ✓ سلام')), 'WhatsApp ✓ سلام');
assert.throws(() => d.decode(new Uint8Array([0xff])), TypeError);
assert.strictEqual(typeof Intl, 'undefined');
console.log('[NexaID] Connector chunks load under simulated no-ICU Node ' + process.version + '.');
`;
try {
  // Arguments are passed directly instead of through a shell: a quoted `$VAR` is not expanded by
  // cmd.exe on Windows, which made this guard fail there with "NEXAID_NO_ICU_CHECK is not defined".
  execFileSync(
    process.execPath,
    ['-r', noIcuSimulatePath, '-e', noIcuCheck, androidAssetsDir],
    { stdio: 'inherit', timeout: 60_000 }
  );
} catch (err) {
  console.error('[NexaID] Android chunks fail to load without ICU (see output above).');
  process.exit(1);
}

if (diagSourcemap) {
  fs.rmSync(diagSourcemapDir, { recursive: true, force: true });
  fs.mkdirSync(diagSourcemapDir, { recursive: true });
  for (const name of fs.readdirSync(androidAssetsDir)) {
    if (name.endsWith('.cjs.map')) {
      fs.renameSync(path.join(androidAssetsDir, name), path.join(diagSourcemapDir, name));
    }
  }
  console.log(`[NexaID] Diagnostic sourcemaps written to ${diagSourcemapDir}`);
}

// Content hash of every bundled file (sorted relative path + bytes). The Android runtime compares
// this (together with the APK versionCode/install time) against what it last extracted to filesDir,
// so any rebuilt main.cjs/connector chunk/web asset is re-extracted after an APK update.
function hashDirectory(dir) {
  const hash = createHash('sha256');
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        hash.update(path.relative(dir, full).split(path.sep).join('/'));
        hash.update('\0');
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(dir);
  return hash.digest('hex');
}

const pkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'package.json'), 'utf8'));
const contentHash = hashDirectory(androidAssetsDir);
const bundleVersion = `${pkg.version || '1.0.0'}+${contentHash.slice(0, 16)}`;
fs.writeFileSync(path.join(androidAssetsDir, 'version.txt'), bundleVersion, 'utf8');
console.log(`[NexaID] Bundle version: ${bundleVersion}`);

// A content hash lets the Android shell detect a changed bundle even when the version
// number stays the same, so in-place app updates never keep stale JavaScript.
const hash = crypto.createHash('sha256');
for (const file of ['main.cjs', 'connector-telegram.cjs', 'connector-whatsapp.cjs', 'connector-bale.cjs']) {
  hash.update(fs.readFileSync(path.join(androidAssetsDir, file)));
}
hash.update(fs.readFileSync(path.join(webDistDest, 'index.html')));
const buildId = hash.digest('hex').slice(0, 16);
fs.writeFileSync(path.join(androidAssetsDir, 'build-id.txt'), buildId, 'utf8');

console.log(`[NexaID] Android embedded bundle generated cleanly (build ${buildId}).`);
