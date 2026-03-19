# LiveKit Meet — Recording Feature Documentation

> Built with LiveKit Cloud Egress + AWS S3

---

## What We Built

We added a **server-side audio recording feature** to a LiveKit video calling app.

When someone clicks the ⏺️ record button, each participant's voice is saved as a **separate audio file** to AWS S3. This means when we add transcription later, we already know who said what — the speaker's name is the folder name.

---

## How It Works — Simple Flow

### 1. User clicks ⏺️ Record
- Frontend calls `POST /api/recording/start`
- Backend asks LiveKit: *"who is in this room right now?"*
- For each participant with an **unmuted mic**, backend tells LiveKit Egress: *"start recording this audio track to S3"*
- LiveKit records each track on its own servers — **no load on your server**
- Button turns red and pulses 🔴

### 2. Someone joins mid-call
- LiveKit sends a `track_published` webhook to your server
- Server checks: *"is this room currently being recorded?"*
- If yes → automatically starts a new recording for the new participant
- If no → skips it

### 3. User clicks ⏹️ Stop
- Frontend calls `POST /api/recording/stop`
- Backend stops all active recordings for that room
- LiveKit finalises the files and uploads them to S3
- `egress_ended` webhook fires to confirm upload is done

### 4. Room closes (everyone leaves)
- LiveKit sends `room_finished` webhook
- Server cleans up its in-memory recording state
- All files are already safely in S3

---

## What Lands in S3

Each participant gets their own folder and `.ogg` file:

```
s3://your-bucket/
  recordings/
    room-name-1234/
      alice/
        TR_abc123.ogg       ← only Alice's voice
        EG_xxx.json         ← metadata (timestamps)
      bob/
        TR_def456.ogg       ← only Bob's voice
      dave/
        TR_ghi789.ogg       ← Dave joined late, auto-recorded via webhook
```

> **Why this structure matters for transcription:**
> - Folder name = speaker identity (already known, no AI needed)
> - `.ogg` file = audio input for Whisper / Deepgram / AWS Transcribe
> - `.json` file = egress start time to calculate absolute timestamps

---

## API Endpoints

| Method | Endpoint | What it does |
|--------|----------|--------------|
| `POST` | `/api/token` | Generates JWT token for a participant to join a room |
| `POST` | `/api/recording/start` | Starts recording all unmuted audio tracks in a room |
| `POST` | `/api/recording/stop` | Stops all active recordings for a room |
| `GET` | `/api/recording/status/:egressId` | Checks status of a specific recording |
| `GET` | `/api/recording/list/:roomName` | Lists all recordings (past + active) for a room |
| `POST` | `/api/webhook` | Receives LiveKit events (auto-records late joiners, cleans memory) |
| `GET` | `/api/config` | Returns LiveKit WebSocket URL to frontend |

---

## Environment Variables

Set these in your `.env` file:

```env
# LiveKit Cloud
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_api_key
LIVEKIT_API_SECRET=your_api_secret

# AWS S3 — where recordings are saved
AWS_ACCESS_KEY_ID=your_iam_access_key
AWS_SECRET_ACCESS_KEY=your_iam_secret_key
AWS_S3_BUCKET=your-bucket-name
AWS_S3_REGION=us-east-1

# Webhook secret — same value as LIVEKIT_API_SECRET
WEBHOOK_SECRET=your_api_secret

# Your public server URL (ngrok for local dev)
SERVER_URL=https://your-ngrok-url.ngrok-free.app
```

---

## Webhook Setup (One-Time)

1. Go to [https://cloud.livekit.io](https://cloud.livekit.io) → your project → **Settings → Webhooks**
2. Click **Create new webhook**
3. Enter your URL: `https://your-server.com/api/webhook`
4. For local dev: use ngrok → `ngrok http 3000` → paste the ngrok URL
5. The signing secret = your `LIVEKIT_API_SECRET` (LiveKit uses it to sign events)

> ⚠️ Every time ngrok restarts, the URL changes — update the dashboard webhook URL again

---

## Important Behaviours

### Who gets recorded?
Only participants with an **unmuted microphone** at the moment recording starts. Muted participants are skipped (no point recording silence).

### What if someone joins after recording starts?
They are **automatically recorded** via the `track_published` webhook — as long as their mic is not muted when they join.

### What if the person who started recording leaves?
The recording **keeps going**. It runs until:
- Someone clicks ⏹️ Stop, OR
- The room closes (everyone leaves) → LiveKit auto-ends the egress

### What if someone mutes during recording?
The egress keeps running but records silence for that participant. LiveKit handles muted tracks gracefully.

---

## Key Technical Decisions

| Decision | Why |
|----------|-----|
| **TrackEgress per participant** | Speaker identity is known from folder name — no AI diarization needed later |
| **Server-side recording** | Client browser doesn't need to do anything special |
| **OGG format** | Smaller files, natively supported by LiveKit Egress |
| **Webhook for late joiners** | No one gets missed if they join after recording starts |
| **Raw body for webhook route** | LiveKit signs the raw bytes — Express must not parse it first or signature verification fails |
| **In-memory `roomEgresses` Map** | Fast lookup of which rooms are recording and their egress IDs |

---

## SDK Version Note

This code uses `livekit-server-sdk` **v2.x**.

In v2, egress output must use **protobuf classes**, not plain objects:

```js
// ❌ Wrong — v1 style plain object
const output = { s3: { bucket, region, accessKey, secret, filepath } }

// ✅ Correct — v2 style with classes
const output = new DirectFileOutput({
  filepath: `recordings/${roomName}/${identity}/${trackSid}.ogg`,
  output: {
    case: 's3',
    value: new S3Upload({ accessKey, secret, region, bucket }),
  },
});
```

---

## Files Changed

| File | What was added |
|------|---------------|
| `server.js` | EgressClient, RoomServiceClient, WebhookReceiver, 4 new recording endpoints, webhook handler |
| `index.html` | ⏺️ Record button in controls bar, `toggleRecording()` JS function, recording CSS pulse animation |
| `.env` | 5 new variables: AWS credentials + S3 bucket + webhook secret |

---

## Future: Adding Transcription

When you're ready to add transcription, the flow will be:

```
For each folder in recordings/{roomName}/:
  speaker = folder name (e.g. "alice")
  
  Send alice/TR_xxx.ogg → Whisper / Deepgram / AWS Transcribe
  
  Get back: [{ text: "Hello", start: 0.0, end: 2.3 }, ...]
  
  absolute_time = egress_start_time + segment.start

Final transcript:
  00:00  alice  → "Hello everyone"
  00:03  bob    → "Hey, good to see you"
  02:14  dave   → "Sorry I'm late!"
```

No diarization AI needed — speaker is already known from the folder name. ✅

---

*Last updated: March 2026*