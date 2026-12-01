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
- **Real-time lookup & streaming:** queries the connected platforms in parallel and streams profile cards over WebSocket.
- **Zero target persistence:** looked-up numbers, avatars and profile attributes are held in memory for display only.
- **Anti-spam safety controls:** per-workspace daily limit (15 lookups / 24 h) and a 3 s cooldown to protect your accounts from flood restrictions.
- **Clean contact & session cleanup:** temporary Telegram contacts are removed right after a lookup; **Disconnect** logs out and wipes the local session.

## Project structure

```text
NexaID/
├── package.json                  # Root scripts (dev, build, start, typecheck, test)
├── .env.example                  # Server environment template
├── server/                       # Express + WebSocket TypeScript backend
│   ├── src/
│   │   ├── connectors/           # Telegram (GramJS), WhatsApp (Baileys), registry
│   │   ├── phone/                # E.164 normalization (libphonenumber-js)
│   │   ├── routes/               # REST endpoints
│   │   └── security/             # Workspace validation, AES-256-GCM, rate limiter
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

## Safety & privacy

- No database, no lookup history: results exist only in memory for the active request.
- Sessions are stored per workspace under `SESSION_STORAGE_DIR` and wiped on disconnect.
- The API binds to `127.0.0.1` by default; it has no login of its own, so never expose it publicly.
- Use your own accounts responsibly — automated lookups can trigger messenger-side rate limits.
