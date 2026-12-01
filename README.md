# NexaID

**Developed by Abbas Hz**

**NexaID** is a real-time multi-messenger profile lookup application available as both a Web App and a standalone Android APK (with an embedded local Node.js runtime so no external server is required). Users connect **their own** Telegram and WhatsApp sessions and inspect live public profile details (name, username, high-resolution avatar with zoom viewer, bio/about, status, business info) for any phone number without storing target lookup data.

> **Phase 1 (MVP):** Telegram + WhatsApp  
> **Phase 2 (Planned):** Bale messenger connector via extensible `ProviderConnector` architecture

## Android APK (Standalone — No Server Needed)

Download the latest signed APK directly from [GitHub Releases](https://github.com/hzabbas/NexaID/releases) (choose `arm64-v8a` for almost all modern Android phones, or `armeabi-v7a` for older 32-bit devices).

The Android app embeds `nodejs-mobile` (`libnode.so`), bundles the Express + WebSocket + GramJS + Baileys backend locally on `127.0.0.1:4000`, and renders the UI in a full-screen dark WebView.

## Key Features

- **User-Owned Authentication:**
  - **Telegram:** MTProto login via Phone + OTP (+ optional 2FA cloud password) or QR Code scan.
  - **WhatsApp:** Multi-Device Web pairing via live QR Code (`@whiskeysockets/baileys`).
- **Real-Time Lookup & Streaming:** Queries connected platforms in parallel and streams profile cards live over WebSocket.
- **Zero Target Persistence:** Looked-up phone numbers, avatars, and profile attributes are held in memory for display only and never written to a database.
- **Anti-Spam Safety Controls:** Per-workspace daily limit (`15` lookups / 24h) and request cooldown (`3s`) to help protect user accounts from flood/spam restrictions.
- **Clean Contact & Session Cleanup:** Temporary Telegram contacts imported during lookup are immediately removed; one-click **Disconnect** logs out and wipes workspace session state.

## Project Structure

```text
NexaID/
├── package.json            # Root scripts (dev, build, start, typecheck, test)
├── .env.example            # Server environment configuration template
├── server/                 # Express + WebSocket TypeScript backend
│   ├── src/
│   │   ├── connectors/     # Telegram (GramJS), WhatsApp (Baileys), Registry
│   │   ├── phone/          # E.164 normalization via libphonenumber-js
│   │   ├── routes/         # REST endpoints (/api/workspace, /api/connectors, /api/lookup)
│   │   └── security/       # Workspace UUID validation, AES-256-GCM crypto, Rate limiter
│   └── tests/              # Unit tests for normalization, rate limiter, crypto
└── web/                    # React + Vite + TypeScript frontend
    └── src/
        ├── components/     # Header, ConnectorBar, Modals, LookupForm, ResultCard
        └── lib/            # Typed REST & WebSocket client
```

## Quick Start

1. **Install dependencies:**
   ```bash
   npm install
   npm --prefix server install
   npm --prefix web install
   ```

2. **Configure environment (optional for Telegram default credentials):**
   ```bash
   cp .env.example .env
   ```
   Set `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` (from [my.telegram.org](https://my.telegram.org)) in `.env`, or enter them directly in the UI dialog when connecting Telegram.

3. **Run in development mode:**
   ```bash
   npm run dev
   ```
   - Frontend: `http://localhost:5173`
   - Backend API & WS: `http://localhost:4000`

4. **Typecheck, test, and build:**
   ```bash
   npm run typecheck
   npm run test
   npm run build
   ```
