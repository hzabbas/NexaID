import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require(path.resolve('web/node_modules/esbuild'));

const rootDir = process.cwd();
const androidAssetsDir = path.resolve(rootDir, 'android/app/src/main/assets/nodejs-project');
const webDistSrc = path.resolve(rootDir, 'web/dist');
const webDistDest = path.join(androidAssetsDir, 'web-dist');

console.log('[NexaID] Building frontend bundle...');
execSync('npm --prefix web run build', { stdio: 'inherit' });

fs.rmSync(androidAssetsDir, { recursive: true, force: true });
fs.mkdirSync(androidAssetsDir, { recursive: true });

console.log('[NexaID] Copying web/dist into Android assets...');
fs.cpSync(webDistSrc, webDistDest, { recursive: true });

console.log('[NexaID] Bundling Node.js backend for embedded Android runtime (Node 18)...');
await esbuild.build({
  entryPoints: [path.resolve(rootDir, 'server/src/index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  minify: true,
  banner: {
    js: 'if (typeof globalThis.crypto === "undefined") { globalThis.crypto = require("crypto").webcrypto; }',
  },
  outfile: path.join(androidAssetsDir, 'main.cjs'),
  external: ['sharp'],
  alias: {
    bufferutil: path.resolve(rootDir, 'server/node_modules/bufferutil/fallback.js'),
    'utf-8-validate': path.resolve(rootDir, 'server/node_modules/utf-8-validate/fallback.js'),
  },
  logLevel: 'info',
});

const pkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(androidAssetsDir, 'version.txt'), String(pkg.version || '1.0.0'), 'utf8');

console.log('[NexaID] Android embedded bundle generated cleanly.');
