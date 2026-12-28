// Acting Studio — AI Director backend (OpenAI, video frames + audio transcript)
// Two-step: 1) transcribe audio via Whisper, 2) score performance with GPT-4o vision.
// The persona, honesty rules, and JSON contract live in ./_director.js so
// they can be locked down by tests. Env var required: OPENAI_API_KEY
import {
  capFrames,
  insufficientFramesResponse,
  buildSystemPrompt,
  buildUserText,
  parseModelJson,
  ensureCompleteCoaching,
  hasPerformanceEvidence,
} from "./_director.js";
import {
  normalizeAnalyzeRequest,
  cloudinaryAudioUrls,
  hasAssessableTake,
  decodeAudioPayload,
  readWhisperResult,
  transcriptHasSpeech,
  MIN_AUDIO_BYTES,
} from "./_analyze-core.js";

// Fetching Cloudinary's extracted audio + Whisper + the GPT-4o vision call can
// take 20-40s; give the function room (Hobby allows up to 300s).
export const config = { maxDuration: 90 };

const CLOUDINARY_RETRY_STATUSES = new Set([404, 420, 423, 425, 429]);

/**
 * Transcribe an audio Buffer via Whisper. Returns `{ text, failed, error }`.
 * Never throws — a failed transcription is logged and treated as missing
 * words, NOT as proof the actor was silent.
 */
export async function transcribe(buffer, filename, contentType, fetchImpl = fetch) {
  if (!buffer || buffer.length < MIN_AUDIO_BYTES) {
    return { text: "", failed: false, error: "", bytes: buffer ? buffer.length : 0 };
  }
  try {
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: contentType }), filename);
    form.append("model", "whisper-1");
    const wr = await fetchImpl("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY },
      body: form,
    });
    let wdata = null;
    try {
      wdata = await wr.json();
    } catch (e) {
      console.warn("[analyze] whisper response was not JSON", {
        status: wr.status,
        message: e?.message || String(e),
      });
      return { text: "", failed: true, error: "whisper_invalid_json", bytes: buffer.length };
    }
    const parsed = readWhisperResult({ ok: wr.ok, status: wr.status, data: wdata });
    if (parsed.failed) {
      console.warn("[analyze] whisper failed", {
        status: wr.status,
        error: parsed.error,
        bytes: buffer.length,
      });
    }
    return { ...parsed, bytes: buffer.length };
  } catch (e) {
    console.warn("[analyze] transcription failed", e?.message || e);
    return { text: "", failed: true, error: e?.message || "whisper_network", bytes: buffer.length };
  }
}

/**
 * Pull the voice out of an uploaded take by fetching Cloudinary's on-the-fly
 * audio extraction. Retries while Cloudinary is still processing, then tries
 * an `f_mp3` fallback URL. Returns `{ buffer, status, url }` or null.
 */
export async function fetchCloudinaryAudio(cloudId, fetchImpl = fetch, sleep = defaultSleep) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || "di4i9twd9";
  const urls = cloudinaryAudioUrls(cloudName, cloudId);
  if (!urls.length) return null;

  let lastStatus = 0;
  for (const url of urls) {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const r = await fetchImpl(url);
        lastStatus = r.status;
        if (r.ok) {
          const buffer = Buffer.from(await r.arrayBuffer());
          const contentType = r.headers?.get?.("content-type") || "";
          if (buffer.length < MIN_AUDIO_BYTES) {
            console.warn("[analyze] cloudinary audio too small", {
              status: r.status,
              bytes: buffer.length,
              contentType,
            });
          } else if (contentType && !/audio|mpeg|mp3|octet-stream/i.test(contentType)) {
            console.warn("[analyze] cloudinary audio unexpected content-type", {
              status: r.status,
              bytes: buffer.length,
              contentType,
            });
          }
          if (buffer.length >= MIN_AUDIO_BYTES) {
            return { buffer, status: r.status, bytes: buffer.length, contentType };
          }
        }
        const retryable = CLOUDINARY_RETRY_STATUSES.has(r.status) || r.status >= 500;
        if (!retryable) {
          console.warn("[analyze] cloudinary audio fetch", {
            status: r.status,
            attempt,
          });
          break;
        }
        console.warn("[analyze] cloudinary audio retry", { status: r.status, attempt });
      } catch (e) {
        console.warn("[analyze] cloudinary fetch error", e?.message || e);
      }
      await sleep(1000);
    }
  }
  console.warn("[analyze] cloudinary audio unavailable", { lastStatus, cloudIdPresent: true });
  return null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readBody(req) {
  const body = req.body;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return {};
    }
  }
  return body || {};
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const request = normalizeAnalyzeRequest(readBody(req));
  const capped = capFrames(request.frames);

  if (!hasAssessableTake(request)) {
    console.warn("[analyze] no assessable take signal", {
      frames: request.frames.length,
      hasAudio: !!request.audio,
      hasCloudId: !!request.cloudId,
    });
    return res.status(200).json(insufficientFramesResponse());
  }

  // ---- STEP 1: get the voice track and transcribe it ----
  // Preferred path: Cloudinary public id → extracted mp3. Legacy path: base64
  // m4a in the request body. A missing transcript is non-fatal: we still coach
  // from frames rather than returning a no-take card.
  let transcript = "";
  let heardAudio = false;
  let audioAvailable = false;
  let transcriptionFailed = false;
  let audioBytes = 0;

  if (request.cloudId) {
    const extracted = await fetchCloudinaryAudio(request.cloudId);
    if (extracted?.buffer) {
      audioAvailable = true;
      audioBytes = extracted.bytes;
      const whisper = await transcribe(extracted.buffer, "audio.mp3", "audio/mpeg");
      transcript = whisper.text || "";
      transcriptionFailed = !!whisper.failed;
    } else {
      transcriptionFailed = true;
      console.warn("[analyze] cloudinary extraction missed; falling back to body audio if present");
    }
  }

  if (!audioAvailable && request.audio) {
    const buf = decodeAudioPayload(request.audio);
    if (buf) {
      audioAvailable = true;
      audioBytes = buf.length;
      const whisper = await transcribe(buf, "take.m4a", "audio/m4a");
      transcript = whisper.text || "";
      transcriptionFailed = !!whisper.failed;
    } else {
      console.warn("[analyze] body audio present but could not be decoded");
    }
  }

  heardAudio = transcriptHasSpeech(transcript);

  console.info("[analyze] take signals", {
    frames: capped.length,
    audioAvailable,
    audioBytes,
    transcriptChars: transcript.length,
    heardAudio,
    transcriptionFailed,
    hasCloudId: !!request.cloudId,
  });

  const systemPrompt = buildSystemPrompt({
    heardAudio,
    transcript,
    scriptMode: request.scriptMode,
    audioAvailable,
    transcriptionFailed,
  });

  const content = [
    {
      type: "text",
      text: buildUserText({
        script: request.script,
        intent: request.intent,
        adjustment: request.adjustment,
        heardAudio,
        actorName: request.actorName,
        profile: request.profile,
        purpose: request.purpose,
        sceneHistory: request.sceneHistory,
      }),
    },
  ];
  for (const f of capped) {
    content.push({ type: "image_url", image_url: { url: "data:image/jpeg;base64," + f } });
  }

  const evidence = {
    frameCount: capped.length,
    transcript,
    audioAvailable,
    heardAudio,
    script: request.script,
  };

  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + process.env.OPENAI_API_KEY,
      },
      body: JSON.stringify({
        model: "gpt-4o",
        max_tokens: 2200,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content },
        ],
      }),
    });

    const data = await r.json();
    if (!r.ok || data.error) {
      console.error("[analyze] openai vision failed", {
        status: r.status,
        error: data?.error?.message || data?.error || "unknown",
      });
      if (hasPerformanceEvidence(evidence)) {
        const recovered = ensureCompleteCoaching(null, evidence);
        recovered.heardAudio = heardAudio;
        return res.status(200).json(recovered);
      }
      return res.status(500).json({ error: data?.error?.message || "Analysis failed" });
    }

    const text = (data.choices && data.choices[0] && data.choices[0].message.content) || "";
    let parsed;
    try {
      parsed = parseModelJson(text);
    } catch (e) {
      console.error("[analyze] model JSON parse failed", {
        chars: text.length,
        message: e?.message || String(e),
      });
      if (hasPerformanceEvidence(evidence)) {
        const recovered = ensureCompleteCoaching(null, evidence);
        recovered.heardAudio = heardAudio;
        return res.status(200).json(recovered);
      }
      return res.status(500).json({ error: "Analysis failed", detail: "Invalid model JSON" });
    }

    const complete = ensureCompleteCoaching(parsed, evidence);
    complete.heardAudio = heardAudio;
    if (parsed && parsed.castable == null && complete.castable != null) {
      console.warn("[analyze] recovered false no-performance verdict", {
        frames: capped.length,
        heardAudio,
        audioAvailable,
      });
    }
    return res.status(200).json(complete);
  } catch (e) {
    console.error("[analyze] analysis failed", e?.message || e);
    if (hasPerformanceEvidence(evidence)) {
      const recovered = ensureCompleteCoaching(null, evidence);
      recovered.heardAudio = heardAudio;
      return res.status(200).json(recovered);
    }
    return res.status(500).json({ error: "Analysis failed", detail: String(e) });
  }
}
