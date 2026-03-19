require('dotenv').config();
const express = require('express');
const cors = require('cors');
const {
  AccessToken,
  EgressClient,
  RoomServiceClient,
  WebhookReceiver,
  TrackType,
  DirectFileOutput,
  S3Upload,
} = require('livekit-server-sdk');
const {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
} = require('@aws-sdk/client-s3');
const OpenAI = require('openai');
const path = require('path');
const { Readable } = require('stream');

const app = express();
app.use(cors());

// ── IMPORTANT: /api/webhook must use raw body for signature verification ──
app.use((req, res, next) => {
  if (req.path === '/api/webhook') {
    express.raw({ type: 'application/webhook+json' })(req, res, next);
  } else {
    express.json()(req, res, next);
  }
});

app.use(express.static(path.join(__dirname, 'public')));

// ── ENV VARS ──────────────────────────────────────────
const LIVEKIT_API_KEY       = process.env.LIVEKIT_API_KEY    || 'devkey';
const LIVEKIT_API_SECRET    = process.env.LIVEKIT_API_SECRET || 'secret';
const LIVEKIT_URL           = process.env.LIVEKIT_URL        || 'ws://localhost:7880';
const WEBHOOK_SECRET        = process.env.WEBHOOK_SECRET     || LIVEKIT_API_SECRET;
const AWS_S3_BUCKET         = process.env.AWS_S3_BUCKET;
const AWS_S3_REGION         = process.env.AWS_S3_REGION      || 'us-east-1';
const AWS_ACCESS_KEY_ID     = process.env.AWS_ACCESS_KEY_ID;
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY;
const OPENAI_API_KEY        = process.env.OPENAI_API_KEY;

// ── CLIENTS ───────────────────────────────────────────
const egressClient    = new EgressClient(LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
const roomService     = new RoomServiceClient(LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
const webhookReceiver = new WebhookReceiver(LIVEKIT_API_KEY, WEBHOOK_SECRET);

// AWS S3 client (for downloading recordings + uploading transcript)
const s3Client = new S3Client({
  region: AWS_S3_REGION,
  credentials: {
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
  },
});

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

// ── IN-MEMORY STATE ───────────────────────────────────
// roomCreators: Map<roomName, creatorIdentity>
// Used to track who created the room (first to join)
const roomCreators = new Map();

// roomEgresses: Map<roomName, { egressIds: Set, recordedTrackSids: Set, startedBy: string }>
const roomEgresses = new Map();

// ── HELPERS ───────────────────────────────────────────

async function startTrackEgressForTrack({ roomName, trackSid, participantIdentity }) {
  try {
    const output = new DirectFileOutput({
      filepath: `recordings/${roomName}/${participantIdentity}/${trackSid}.ogg`,
      output: {
        case: 's3',
        value: new S3Upload({
          accessKey: AWS_ACCESS_KEY_ID,
          secret: AWS_SECRET_ACCESS_KEY,
          region: AWS_S3_REGION,
          bucket: AWS_S3_BUCKET,
        }),
      },
    });
    const egress = await egressClient.startTrackEgress(roomName, output, trackSid);
    const egressId = egress.egressId;
    console.log(`🎙  Started TrackEgress | room=${roomName} participant=${participantIdentity} track=${trackSid} egressId=${egressId}`);
    return egressId;
  } catch (err) {
    console.error(`❌ Failed to start TrackEgress for track ${trackSid} (${participantIdentity}):`, err.message);
    return null;
  }
}

function registerEgress(roomName, egressId, trackSid = null, startedBy = null) {
  if (!roomEgresses.has(roomName)) {
    roomEgresses.set(roomName, { egressIds: new Set(), recordedTrackSids: new Set(), startedBy });
  }
  const state = roomEgresses.get(roomName);
  state.egressIds.add(egressId);
  if (trackSid) state.recordedTrackSids.add(trackSid);
}

// Convert a readable stream to a Buffer
async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

// Format nanoseconds offset into HH:MM:SS
function formatTime(nanoseconds) {
  const totalSeconds = Math.floor(Number(nanoseconds) / 1e9);
  const h = Math.floor(totalSeconds / 3600).toString().padStart(2, '0');
  const m = Math.floor((totalSeconds % 3600) / 60).toString().padStart(2, '0');
  const s = (totalSeconds % 60).toString().padStart(2, '0');
  return `${h}:${m}:${s}`;
}

// ── TRANSCRIPTION ENGINE ──────────────────────────────
/**
 * Core transcription function.
 * Called automatically when room_finished fires (if room was recorded).
 *
 * Steps:
 * 1. List all files under recordings/{roomName}/ in S3
 * 2. Group .ogg and .json files by participant (folder name)
 * 3. For each participant:
 *    a. Download .ogg into memory
 *    b. Read .json for started_at timestamp
 *    c. Send .ogg to OpenAI Speech-to-Text
 *    d. Calculate real timestamps from started_at + segment.start
 * 4. Merge all segments, sort by absolute timestamp
 * 5. Save transcript.json back to S3
 */
async function transcribeRoom(roomName) {
  console.log(`📝 Starting transcription for room="${roomName}"`);

  if (!OPENAI_API_KEY) {
    console.error('❌ OPENAI_API_KEY is not set — skipping transcription');
    return;
  }

  try {
    // ── Step 1: List all files in recordings/{roomName}/ ──
    const listResp = await s3Client.send(new ListObjectsV2Command({
      Bucket: AWS_S3_BUCKET,
      Prefix: `recordings/${roomName}/`,
    }));

    if (!listResp.Contents || listResp.Contents.length === 0) {
      console.log(`⚠️  No files found in S3 for room="${roomName}" — skipping transcription`);
      return;
    }

    // ── Step 2: Group by participant ──
    // Structure: { participantName: { ogg: 'key', json: 'key' } }
    const participants = {};

    for (const obj of listResp.Contents) {
      const key = obj.Key;
      // key format: recordings/{roomName}/{participant}/{filename}
      const parts = key.split('/');
      if (parts.length !== 4) continue; // skip transcript.json at root level

      const participant = parts[2];
      const filename    = parts[3];

      if (!participants[participant]) {
        participants[participant] = { ogg: null, json: null };
      }

      if (filename.endsWith('.ogg')) participants[participant].ogg  = key;
      if (filename.endsWith('.json')) participants[participant].json = key;
    }

    const participantNames = Object.keys(participants);
    if (participantNames.length === 0) {
      console.log(`⚠️  No participant folders found for room="${roomName}"`);
      return;
    }

    console.log(`👥 Participants to transcribe: ${participantNames.join(', ')}`);

    // ── Step 3: Transcribe each participant ──
    const allSegments = [];

    for (const participantName of participantNames) {
      const files = participants[participantName];

      if (!files.ogg) {
        console.warn(`⚠️  No .ogg file found for participant "${participantName}" — skipping`);
        continue;
      }

      try {
        // Download .ogg from S3 into memory
        console.log(`⬇️  Downloading ${files.ogg}`);
        const oggResp = await s3Client.send(new GetObjectCommand({
          Bucket: AWS_S3_BUCKET,
          Key: files.ogg,
        }));
        const oggBuffer = await streamToBuffer(oggResp.Body);

        // Read started_at from .json (nanoseconds)
        let startedAtNs = BigInt(0);
        if (files.json) {
          const jsonResp = await s3Client.send(new GetObjectCommand({
            Bucket: AWS_S3_BUCKET,
            Key: files.json,
          }));
          const jsonBuffer = await streamToBuffer(jsonResp.Body);
          const metadata = JSON.parse(jsonBuffer.toString('utf8'));
          // started_at from LiveKit is in nanoseconds (stored as float in JSON)
          startedAtNs = BigInt(Math.round(metadata.started_at));
          console.log(`⏱  ${participantName} recording started_at: ${startedAtNs}ns`);
        }

        console.log(`🤖 Sending ${participantName}'s audio to OpenAI (transcribe)...`);
        const audioFile = new File([oggBuffer], `${participantName}.ogg`, { type: 'audio/ogg' });

        const transcription = await openai.audio.transcriptions.create({
          model: 'whisper-1',
          file: audioFile,
          response_format: 'verbose_json',
        });

        // Process segments — calculate real timestamps
        const segments = transcription.segments || [];
        console.log(`✅ ${participantName}: ${segments.length} segment(s) transcribed`);

        const translatedTexts = await translateSegmentTextsToEnglish(openai, segments.map(s => (s.text || '').trim()));
        if (translatedTexts.length !== segments.length) {
          throw new Error(`Translation mismatch: expected ${segments.length} items, got ${translatedTexts.length}`);
        }

        for (const seg of segments) {
          // seg.start and seg.end are in seconds (float)
          // Convert to nanoseconds and add to started_at
          const startOffsetNs  = BigInt(Math.round(seg.start * 1e9));
          const endOffsetNs    = BigInt(Math.round(seg.end   * 1e9));
          const absoluteStartNs = startedAtNs + startOffsetNs;
          const absoluteEndNs   = startedAtNs + endOffsetNs;

          allSegments.push({
            speaker:       participantName,
            text:          (translatedTexts.shift() || seg.text || '').trim(),
            absoluteStart: absoluteStartNs.toString(), // store as string (BigInt)
            absoluteEnd:   absoluteEndNs.toString(),
            // Relative timestamps (from file start) for display
            relativeStart: seg.start,
            relativeEnd:   seg.end,
          });
        }

      } catch (err) {
        console.error(`❌ Failed to transcribe ${participantName}:`, err.message);
      }
    }

    if (allSegments.length === 0) {
      console.log(`⚠️  No segments transcribed for room="${roomName}"`);
      return;
    }

    // ── Step 4: Sort all segments by absolute timestamp ──
    allSegments.sort((a, b) => {
      const diff = BigInt(a.absoluteStart) - BigInt(b.absoluteStart);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    });

    // Calculate display timestamps relative to earliest segment
    const earliestNs = BigInt(allSegments[0].absoluteStart);
    for (const seg of allSegments) {
      const offsetNs = BigInt(seg.absoluteStart) - earliestNs;
      seg.startTime = formatTime(offsetNs);
    }

    // Build plain text version
    const fullText = allSegments
      .map(s => `[${s.startTime}] ${s.speaker}: ${s.text}`)
      .join('\n');

    // ── Step 5: Save transcript.json to S3 ──
    const transcript = {
      roomName,
      generatedAt:  new Date().toISOString(),
      participants: participantNames,
      segmentCount: allSegments.length,
      segments:     allSegments,
      fullText,
    };

    const transcriptKey = `recordings/${roomName}/transcript.json`;
    await s3Client.send(new PutObjectCommand({
      Bucket:      AWS_S3_BUCKET,
      Key:         transcriptKey,
      Body:        JSON.stringify(transcript, null, 2),
      ContentType: 'application/json',
    }));

    console.log(`✅ Transcript saved to S3: ${transcriptKey}`);
    console.log(`📄 ${allSegments.length} total segments across ${participantNames.length} speaker(s)`);

  } catch (err) {
    console.error(`❌ Transcription failed for room="${roomName}":`, err.message);
  }
}

// ── TOKEN ENDPOINT ────────────────────────────────────
app.post('/api/token', async (req, res) => {
  const { roomName, participantName } = req.body;
  if (!roomName || !participantName) {
    return res.status(400).json({ error: 'roomName and participantName are required' });
  }

  const isCreator = !roomCreators.has(roomName);
  if (isCreator) {
    roomCreators.set(roomName, participantName);
    console.log(`👑 Room creator set: "${participantName}" for room="${roomName}"`);
  }

  try {
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: participantName,
      ttl: '6h',
    });
    at.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      roomRecord: true,
    });
    const token = await at.toJwt();
    res.json({ token, url: LIVEKIT_URL, isCreator, creator: roomCreators.get(roomName) });
  } catch (err) {
    console.error('Token generation error:', err);
    res.status(500).json({ error: 'Failed to generate token' });
  }
});

// ── SERVER CONFIG ─────────────────────────────────────
app.get('/api/config', (req, res) => {
  res.json({ livekitUrl: LIVEKIT_URL });
});

// ── RECORDING: ROOM STATE ─────────────────────────────
app.get('/api/recording/room/:roomName', (req, res) => {
  const { roomName } = req.params;
  const recordingState = roomEgresses.get(roomName);
  const creator = roomCreators.get(roomName) || null;
  if (!recordingState) {
    return res.json({ active: false, startedBy: null, creator });
  }
  res.json({ active: true, startedBy: recordingState.startedBy, trackCount: recordingState.egressIds.size, creator });
});

// ── RECORDING: START ──────────────────────────────────
app.post('/api/recording/start', async (req, res) => {
  const { roomName, startedBy } = req.body;
  if (!roomName || !startedBy) {
    return res.status(400).json({ error: 'roomName and startedBy are required' });
  }
  if (!AWS_S3_BUCKET) {
    return res.status(500).json({ error: 'AWS_S3_BUCKET is not configured on the server' });
  }

  const creator = roomCreators.get(roomName);
  if (creator && creator !== startedBy) {
    return res.status(403).json({ error: 'Only the meeting organizer can start recording', creator });
  }
  if (roomEgresses.has(roomName)) {
    const state = roomEgresses.get(roomName);
    return res.status(409).json({ error: 'Recording already active', startedBy: state.startedBy });
  }

  try {
    const participants = await roomService.listParticipants(roomName);
    if (!participants || participants.length === 0) {
      return res.status(400).json({ error: 'No participants found in the room' });
    }
    const started = [], failed = [];
    for (const participant of participants) {
      const audioTracks = (participant.tracks || []).filter(
        (t) => t.type === TrackType.AUDIO && !t.muted
      );
      for (const track of audioTracks) {
        const egressId = await startTrackEgressForTrack({
          roomName, trackSid: track.sid, participantIdentity: participant.identity,
        });
        if (egressId) {
          registerEgress(roomName, egressId, track.sid, startedBy);
          started.push({ participantIdentity: participant.identity, trackSid: track.sid, egressId });
        } else {
          failed.push({ participantIdentity: participant.identity, trackSid: track.sid });
        }
      }
    }
    console.log(`▶️  Recording started by "${startedBy}" in room="${roomName}" — ${started.length} track(s)`);
    res.json({ message: `Recording started for ${started.length} track(s)`, roomName, startedBy, started, failed });
  } catch (err) {
    console.error('Failed to start recording:', err);
    res.status(500).json({ error: 'Failed to start recording', details: err.message });
  }
});

// ── RECORDING: STOP ───────────────────────────────────
app.post('/api/recording/stop', async (req, res) => {
  const { roomName, requestedBy } = req.body;
  if (!roomName || !requestedBy) {
    return res.status(400).json({ error: 'roomName and requestedBy are required' });
  }
  const state = roomEgresses.get(roomName);
  if (!state) {
    return res.status(404).json({ error: `No active recording found for room: ${roomName}` });
  }
  if (state.startedBy !== requestedBy) {
    return res.status(403).json({ error: 'Only the person who started recording can stop it', startedBy: state.startedBy });
  }
  try {
    const stopped = [], failed = [];
    for (const id of state.egressIds) {
      try {
        await egressClient.stopEgress(id);
        stopped.push(id);
        console.log(`⏹  Stopped egress ${id} for room="${roomName}"`);
      } catch (err) {
        console.error(`Failed to stop egress ${id}:`, err.message);
        failed.push(id);
      }
    }
    roomEgresses.delete(roomName);
    res.json({ message: `Stopped ${stopped.length} egress(es)`, stopped, failed });
  } catch (err) {
    console.error('Failed to stop recording:', err);
    res.status(500).json({ error: 'Failed to stop recording', details: err.message });
  }
});

// ── RECORDING: STATUS ─────────────────────────────────
app.get('/api/recording/status/:egressId', async (req, res) => {
  const { egressId } = req.params;
  try {
    const egresses = await egressClient.listEgress({ egressId });
    if (!egresses || egresses.length === 0) {
      return res.status(404).json({ error: 'Egress not found' });
    }
    const egress = egresses[0];
    res.json({ egressId: egress.egressId, status: egress.status, roomName: egress.roomName, startedAt: egress.startedAt, error: egress.error || null });
  } catch (err) {
    console.error('Failed to get egress status:', err);
    res.status(500).json({ error: 'Failed to get egress status', details: err.message });
  }
});

// ── RECORDING: LIST FOR ROOM ──────────────────────────
app.get('/api/recording/list/:roomName', async (req, res) => {
  const { roomName } = req.params;
  try {
    const egresses = await egressClient.listEgress({ roomName });
    res.json({
      roomName, count: egresses.length,
      egresses: egresses.map((e) => ({ egressId: e.egressId, status: e.status, startedAt: e.startedAt, error: e.error || null })),
    });
  } catch (err) {
    console.error('Failed to list egresses:', err);
    res.status(500).json({ error: 'Failed to list egresses', details: err.message });
  }
});

// ── TRANSCRIPT: GET ───────────────────────────────────
// GET /api/transcript/:roomName
// Returns the saved transcript for a room from S3.
app.get('/api/transcript/:roomName', async (req, res) => {
  const { roomName } = req.params;
  try {
    const resp = await s3Client.send(new GetObjectCommand({
      Bucket: AWS_S3_BUCKET,
      Key: `recordings/${roomName}/transcript.json`,
    }));
    const buffer = await streamToBuffer(resp.Body);
    const transcript = JSON.parse(buffer.toString('utf8'));
    res.json(transcript);
  } catch (err) {
    if (err.name === 'NoSuchKey') {
      return res.status(404).json({ error: 'Transcript not found. Meeting may still be processing.' });
    }
    console.error('Failed to fetch transcript:', err);
    res.status(500).json({ error: 'Failed to fetch transcript', details: err.message });
  }
});


// ── TRANSCRIPT: MANUAL RETRY ──────────────────────────
// POST /api/transcribe/:roomName
// Manually trigger transcription for a room.
// Useful when auto-transcription failed (e.g. OpenAI was down).
// Safe to call multiple times — overwrites existing transcript.json in S3.
app.post('/api/transcribe/:roomName', async (req, res) => {
  const { roomName } = req.params;

  if (!OPENAI_API_KEY) {
    return res.status(500).json({ error: 'OPENAI_API_KEY is not configured on the server' });
  }
  if (!AWS_S3_BUCKET) {
    return res.status(500).json({ error: 'AWS_S3_BUCKET is not configured on the server' });
  }

  // Respond immediately — transcription runs in background
  res.json({
    message: `Transcription started for room="${roomName}". Check /api/transcript/${roomName} in ~30s.`,
    roomName,
  });

  // Run transcription async so the HTTP response returns fast
  transcribeRoom(roomName).catch(err =>
    console.error(`❌ Manual transcription error for room="${roomName}":`, err.message)
  );
});

// ── WEBHOOK ───────────────────────────────────────────
app.post('/api/webhook', async (req, res) => {
  try {
    const authHeader = req.headers['authorization'];
    const body = req.body instanceof Buffer ? req.body.toString() : JSON.stringify(req.body);
    const event = await webhookReceiver.receive(body, authHeader);

    console.log(`📨 Webhook event: ${event.event}`);

    if (event.event === 'room_finished') {
      const roomName = event.room?.name;

      // Clean up in-memory state
      if (roomEgresses.has(roomName)) {
        roomEgresses.delete(roomName);
        console.log(`🧹 Cleaned up egress map for room="${roomName}"`);
      }
      if (roomCreators.has(roomName)) {
        roomCreators.delete(roomName);
        console.log(`🧹 Cleaned up creator map for room="${roomName}"`);
      }

      // Trigger transcription in background — don't await (webhook must respond fast)
      // Wait 10 seconds first to give LiveKit time to finish uploading .ogg files to S3
      setTimeout(() => {
        transcribeRoom(roomName).catch(err =>
          console.error(`❌ Background transcription error for room="${roomName}":`, err.message)
        );
      }, 10000);

      console.log(`🕐 Transcription scheduled for room="${roomName}" in 10s`);
    }

    // ── AUTO-START RECORDING on first participant_joined ──
    // Recording starts automatically when the first participant joins.
    // Subsequent participants are handled by track_published below.
    if (event.event === 'participant_joined') {
      const roomName = event.room?.name;

      // Only trigger on the very first participant (room just created)
      if (roomEgresses.has(roomName)) return res.status(200).end();

      // Wait 2s for the participant's tracks to be published before listing them
      setTimeout(async () => {
        try {
          if (roomEgresses.has(roomName)) return; // already started by now

          const participants = await roomService.listParticipants(roomName);
          if (!participants || participants.length === 0) return;

          let anyStarted = false;
          for (const participant of participants) {
            const audioTracks = (participant.tracks || []).filter(
              (t) => t.type === TrackType.AUDIO && !t.muted
            );
            for (const track of audioTracks) {
              const egressId = await startTrackEgressForTrack({
                roomName, trackSid: track.sid, participantIdentity: participant.identity,
              });
              if (egressId) {
                registerEgress(roomName, egressId, track.sid, participant.identity);
                anyStarted = true;
              }
            }
          }
          if (anyStarted) {
            console.log(`▶️  Auto-recording started for room="${roomName}"`);
          }
        } catch (err) {
          console.error(`❌ Auto-recording failed for room="${roomName}":`, err.message);
        }
      }, 2000);
    }

    if (event.event === 'track_published') {
      const roomName    = event.room?.name;
      const participant = event.participant;
      const track       = event.track;

      if (!track || track.type !== TrackType.AUDIO) {
        return res.status(200).end();
      }
      if (!roomEgresses.has(roomName)) {
        console.log(`ℹ️  track_published in room="${roomName}" but no active recording — skipping`);
        return res.status(200).end();
      }

      const state = roomEgresses.get(roomName);
      if (state.recordedTrackSids.has(track.sid)) {
        console.log(`ℹ️  track ${track.sid} already being recorded — skipping duplicate`);
        return res.status(200).end();
      }

      console.log(`🎤 New audio track from ${participant?.identity} in room="${roomName}" — auto-starting TrackEgress`);
      const egressId = await startTrackEgressForTrack({
        roomName, trackSid: track.sid, participantIdentity: participant?.identity || 'unknown',
      });
      if (egressId) registerEgress(roomName, egressId, track.sid);
    }

    res.status(200).end();
  } catch (err) {
    console.error('Webhook verification failed:', err.message);
    res.status(400).end();
  }
});

// ── SERVE FRONTEND ────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── START SERVER ──────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🚀 LiveKit Meet server running at http://localhost:${PORT}`);
  console.log(`📡 Connecting to LiveKit at: ${LIVEKIT_URL}`);
  console.log(`🔑 API Key: ${LIVEKIT_API_KEY}`);
  console.log(`🎬 Recording S3 bucket: ${AWS_S3_BUCKET || '⚠️  NOT SET'}`);
  console.log(`🤖 OpenAI transcription: ${OPENAI_API_KEY ? '✅ configured' : '⚠️  OPENAI_API_KEY not set'}`);
  console.log(`🪝 Webhook endpoint: POST /api/webhook\n`);
});

async function translateSegmentTextsToEnglish(openaiClient, segmentTexts) {
  const cleaned = segmentTexts.map(t => (t || '').trim());
  if (cleaned.length === 0) return [];

  // Fast path: if all segments already look ASCII-heavy, still translate to normalize.
  // We translate in a single request to avoid per-segment API calls.
  const payload = JSON.stringify(cleaned);

  const resp = await openaiClient.responses.create({
    model: process.env.OPENAI_TRANSLATION_MODEL || 'gpt-4o-mini',
    input: [
      {
        role: 'system',
        content: [
          {
            type: 'text',
            text: [
              'You translate speech transcript segments into English.',
              'Input is a JSON array of strings. Output MUST be a JSON array of strings of the same length.',
              'Preserve meaning, names, numbers, and acronyms. Do not add extra commentary.',
              'If a segment is already English, return it unchanged (except minor punctuation fixes).',
              'Return ONLY valid JSON (no markdown, no surrounding text).',
            ].join('\n'),
          },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'text', text: payload }],
      },
    ],
  });

  const out = (resp.output_text || '').trim();
  try {
    const parsed = JSON.parse(out);
    if (!Array.isArray(parsed)) throw new Error('Not an array');
    return parsed.map(x => (typeof x === 'string' ? x : String(x)));
  } catch (e) {
    throw new Error(`Failed to parse translation JSON: ${e.message}. Raw output: ${out.slice(0, 400)}`);
  }
}