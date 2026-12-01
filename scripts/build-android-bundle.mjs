import { execSync } from 'node:child_process';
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
  banner: { js: cryptoBanner },
  outfile: path.join(androidAssetsDir, 'main.cjs'),
  external: ['sharp'],
  alias: sharedAlias,
  plugins: [splitConnectorsPlugin],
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
  banner: { js: cryptoBanner },
  outfile: path.join(androidAssetsDir, 'connector-telegram.cjs'),
  external: ['sharp'],
  alias: sharedAlias,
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
  banner: { js: cryptoBanner },
  outfile: path.join(androidAssetsDir, 'connector-whatsapp.cjs'),
  external: ['sharp'],
  alias: sharedAlias,
  logLevel: 'info',
  ...diagOptions,
});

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

console.log('[NexaID] Android embedded bundle generated cleanly.');
