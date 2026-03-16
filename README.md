# 📹 LiveKit Meet

A mini Google Meet clone built with **LiveKit** — a production-grade WebRTC infrastructure platform.

---

## ✨ Why LiveKit vs raw WebRTC?

| Feature | Raw WebRTC (mini-meet) | LiveKit Meet |
|---|---|---|
| Signaling | You build it (Socket.io) | Built-in ✅ |
| SFU (Selective Forwarding Unit) | ❌ Mesh P2P only | ✅ Server routes media |
| Scalability | ~6 peers max (mesh) | 100s of participants |
| Screen share | Manual track swap | Built-in API ✅ |
| Speaking detection | Manual audio analysis | Built-in ✅ |
| Reconnection | Manual | Automatic ✅ |
| E2E Encryption | ❌ | ✅ |
| Recording / Egress | ❌ | ✅ |

---

## 🚀 Quick Start

### Step 1 — Install LiveKit Server

**Mac:**
```bash
brew install livekit
```

**Linux:**
```bash
curl -sSL https://get.livekit.io | bash
```

**Windows:** Download from https://github.com/livekit/livekit/releases

### Step 2 — Start LiveKit Server (dev mode)
```bash
livekit-server --dev
```
This starts on `ws://localhost:7880` with:
- API Key: `devkey`
- API Secret: `secret`

### Step 3 — Install & start the app
```bash
npm install
npm start
```

### Step 4 — Open in browser
```
http://localhost:3000
```

---

## 🌐 Use LiveKit Cloud (no local server needed)

1. Sign up free at https://cloud.livekit.io
2. Create a project → get your API Key, Secret, and WSS URL
3. Update your `.env`:

```env
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_api_key
LIVEKIT_API_SECRET=your_api_secret
```

LiveKit Cloud gives you free monthly bandwidth — perfect for production.

---

## 🔑 How Tokens Work

Unlike raw WebRTC where anyone can join any room, LiveKit uses **JWT tokens** for authentication:

```
User opens app
    ↓
Frontend requests token from YOUR backend (/api/token)
    ↓
Backend generates JWT signed with API Key+Secret
    ↓
Frontend uses JWT to connect to LiveKit server
    ↓
LiveKit verifies JWT → allows joining room
```

This means your API Secret **never leaves your server** — the frontend only sees short-lived tokens.

---

## 📡 Architecture

```
Browser A ──→ LiveKit Server (SFU) ←── Browser B
                      ↑
                 Browser C, D, E…
```

LiveKit uses an **SFU (Selective Forwarding Unit)** — media goes through the server which intelligently forwards only what each participant needs. This is how Zoom, Google Meet, etc. work at scale.

---

## 📁 File Structure

```
livekit-meet/
├── server.js          # Express + token generation
├── .env               # LiveKit credentials
├── package.json
└── public/
    └── index.html     # Frontend (livekit-client SDK)
```

---

## 🔧 Environment Variables

| Variable | Default | Description |
|---|---|---|
| `LIVEKIT_URL` | `ws://localhost:7880` | LiveKit server WebSocket URL |
| `LIVEKIT_API_KEY` | `devkey` | API Key (from LiveKit console) |
| `LIVEKIT_API_SECRET` | `secret` | API Secret (keep private!) |
| `PORT` | `3000` | HTTP server port |
