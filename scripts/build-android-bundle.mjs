import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require(path.resolve('web/node_modules/esbuild'));

const rootDir = process.cwd();
const androidAssetsDir = path.resolve(rootDir, 'android/app/src/main/assets/nodejs-project');
const webDistSrc = path.resolve(rootDir, 'web/dist');
const webDistDest = path.join(androidAssetsDir, 'web-dist');

const cryptoBanner =
  'if (typeof globalThis.crypto === "undefined") { globalThis.crypto = require("crypto").webcrypto; }';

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
});

const pkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(androidAssetsDir, 'version.txt'), String(pkg.version || '1.0.0'), 'utf8');

// A content hash lets the Android shell detect a changed bundle even when the version
// number stays the same, so in-place app updates never keep stale JavaScript.
const hash = crypto.createHash('sha256');
for (const file of ['main.cjs', 'connector-telegram.cjs', 'connector-whatsapp.cjs']) {
  hash.update(fs.readFileSync(path.join(androidAssetsDir, file)));
}
hash.update(fs.readFileSync(path.join(webDistDest, 'index.html')));
const buildId = hash.digest('hex').slice(0, 16);
fs.writeFileSync(path.join(androidAssetsDir, 'build-id.txt'), buildId, 'utf8');

console.log(`[NexaID] Android embedded bundle generated cleanly (build ${buildId}).`);
