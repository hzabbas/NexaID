# NexaID

**Developed by Abbas Hz**

**NexaID** is a real-time multi-messenger profile lookup application, available as a Web App and as a standalone Android APK that embeds its own Node.js engine (no external server required). You connect **your own** Telegram and WhatsApp accounts and inspect live public profile details — name, username, high-resolution avatar with a zoom viewer, bio/about, status and business info — for any phone number, without storing target lookup data.

## Android APK (standalone — no server needed)

Download the latest signed APK from [GitHub Releases](https://github.com/hzabbas/NexaID/releases):

| APK | Use for |
| --- | --- |
| `arm64-v8a` | Almost all modern Android phones (recommended) |
| `armeabi-v7a` | Older 32-bit devices |

The app embeds `nodejs-mobile` (`libnode.so`) and bundles the Express + WebSocket + GramJS + Baileys backend locally on `127.0.0.1:4000`, rendered in a full-screen dark WebView. The Node runtime lives in its own `:node` process, so an engine restart never takes the UI down with it.

## Key features

- **User-owned authentication**
  - **Telegram:** MTProto login via phone + OTP (+ optional 2FA cloud password) or QR code.
  - **WhatsApp:** Multi-device linking with **either a phone number + 8-digit code** (no second screen required — the right choice on a phone) **or a QR code**.
  - **Bale:** phone + login code (+ optional two-step password), with the session token encrypted at rest (Android Keystore-backed key on the APK).
- **Real-time lookup & streaming:** queries the connected platforms in parallel and streams profile cards over WebSocket.
- **Full profiles, not just the latest photo:** Telegram's whole profile-photo gallery is fetched alongside every public handle, birthday, common-chat count and status WhatsApp/Telegram expose.
- **Pinch-to-zoom photo viewer:** zoom and pan with touch gestures, swipe between photos, download to the device, or share photos and profile summaries through the system share sheet.
- **Zero target persistence:** looked-up numbers, avatars and profile attributes are held in memory for display only.
- **Account safety controls:** a 3 s cooldown between lookups (per workspace) to protect your accounts from messenger-side flood restrictions. There is **no daily lookup cap**.
- **Clean contact & session cleanup:** temporary Telegram contacts are removed right after a lookup; **Disconnect** logs out and wipes the local session.

## Project structure

```text
NexaID/
├── package.json                  # Root scripts (dev, build, start, typecheck, test)
├── .env.example                  # Server environment template
├── server/                       # Express + WebSocket TypeScript backend
│   ├── src/
│   │   ├── connectors/           # Telegram (GramJS), WhatsApp (Baileys), Bale, registry
│   │   ├── phone/                # E.164 normalization (libphonenumber-js)
│   │   ├── routes/               # REST endpoints
│   │   └── security/             # Workspace validation, rate limiter
│   └── tests/                    # Unit tests
├── web/                          # React + Vite + TypeScript frontend
│   └── src/
│       ├── components/           # Header, ConnectorBar, modals, results
│       └── lib/                  # Typed REST client with timeouts + error mapping
├── android/                      # Native shell (Kotlin + CMake bridge)
│   └── app/src/main/
│       ├── java/…/nexaid/        # MainActivity, NodeService, NodeRuntime
│       ├── cpp/node-bridge.cpp   # JNI entry point for node::Start
│       └── assets/               # Generated JS bundle (gitignored)
└── scripts/build-android-bundle.mjs
```

## Quick start

1. **Install dependencies**
   ```bash
   npm install
   npm --prefix server install
   npm --prefix web install
   ```

2. **Configure environment** (optional for Telegram default credentials)
   ```bash
   cp .env.example .env
   ```
   Set `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` (from [my.telegram.org](https://my.telegram.org)), or enter them in the UI.

3. **Run in development**
   ```bash
   npm run dev
   ```
   - Frontend: `http://localhost:5173`
   - API & WebSocket: `http://127.0.0.1:4000`

4. **Verify**
   ```bash
   npm run typecheck
   npm run test
   npm run build
   ```

## Android build

```bash
npm run build:android-bundle   # builds web/dist and the esbuild Node bundle into android assets
cd android && gradle assembleRelease
```

The release workflow (`.github/workflows/android-release.yml`) builds both ABIs, signs them with the keystore in `android/keystore/nexaid-release.jks` (or the `ANDROID_KEYSTORE_*` secrets when configured) and publishes the APKs to GitHub Releases.

> The committed keystore keeps the signing identity stable so updates install over previous versions. Replace it with your own keystore + secrets if you fork this project.

## Deployment (Render and other hosts)

The web version is designed to run on any Node.js host (Render, Fly.io, Railway, a VPS, etc.). The only server-side state is the per-workspace session directory (`SESSION_STORAGE_DIR`), which contains:

- Telegram MTProto session files (`telegram/session.json`)
- WhatsApp Baileys Multi-Device auth state (`whatsapp/creds.json` + key files)
- Encrypted Bale session (`bale/session.enc`, AES-256-GCM)
- A cached WhatsApp Web protocol version (`wa-version.json`)

**Important:** The free Render tier (and many other PaaS free tiers) does **not** provide persistent disk storage. Every deploy or restart starts with a fresh filesystem, so:

- WhatsApp and Telegram sessions **will not survive** a Render restart/redeploy unless you mount a persistent disk or use an external volume.
- The web version is still fully functional for linking and looking up numbers, but users will have to re-link their accounts after every redeploy.
- On Android the engine runs on the device itself, so sessions **are persistent** across app restarts.

If you need durable sessions on a hosted deployment, set `SESSION_STORAGE_DIR` to a path on a persistent volume (Render: **Settings → Disks → Add Disk**, then mount it at that path). The directory must be writable by the Node process.

**WhatsApp on cloud hosts:** WhatsApp rejects connections from most datacenter IP ranges (the famous `405` refusal). The web version hosted on Render, Fly.io, Railway, etc. will typically fail to link with the error "WhatsApp refused the connection (405)". This is a WhatsApp restriction, not an app bug. The Android app works because the engine runs on your phone's own mobile connection.

### Required environment variables for production

| Variable | Default | Notes |
|----------|---------|-------|
| `HOST` | `127.0.0.1` | **Must be `0.0.0.0`** on any host where the port is exposed (Render, Fly, etc.). |
| `PORT` | `4000` | Render sets this automatically. |
| `CORS_ORIGIN` | `http://localhost:5173,http://127.0.0.1:4000,http://localhost:4000` | Must include your production origin, e.g. `https://nexaid.onrender.com`. |
| `SESSION_STORAGE_DIR` | `.nexaid-sessions` (next to the binary) | **Must point to a persistent disk** if you want sessions to survive restarts. |
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` | (empty) | Optional default Telegram credentials. Users can also enter their own in the UI. |
| `LOOKUP_COOLDOWN_MS` | `3000` | Pause between two lookups of the same workspace (ms). There is **no daily lookup cap**. |
| `NODE_ENV` | `development` | Set to `production` in production. |

## Safety & privacy

- No database, no lookup history: results exist only in memory for the active request.
- Sessions are stored per workspace under `SESSION_STORAGE_DIR` and wiped on disconnect.
- The API binds to `127.0.0.1` by default; it has no login of its own, so never expose it publicly.
- Use your own accounts responsibly — automated lookups can trigger messenger-side rate limits.
