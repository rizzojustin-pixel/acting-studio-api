// Analyze-pipeline helpers: request normalization, Cloudinary ids, Whisper
// parsing, and "is this a real take?" checks. Pure and side-effect free so
// node --test can lock the false "NO TAKE DETECTED" regressions.

/** Minimum decoded JPEG size (bytes) we treat as a usable still. */
export const MIN_FRAME_BYTES = 32;

/** Minimum audio payload we will even attempt to transcribe. */
export const MIN_AUDIO_BYTES = 200;

/**
 * Normalize the analyze request body. Older clients send `script` as a string
 * array; some wrap frames as `{ base64 }` objects or data-URI strings.
 *
 * @param {unknown} body
 */
export function normalizeAnalyzeRequest(body) {
  const raw = body && typeof body === "object" ? body : {};
  return {
    script: normalizeScript(raw.script),
    intent: asTrimmedString(raw.intent),
    adjustment: asTrimmedString(raw.adjustment),
    frames: normalizeFrames(raw.frames),
    scriptMode: asTrimmedString(raw.scriptMode) || "bottom",
    audio: typeof raw.audio === "string" ? raw.audio : "",
    cloudId: normalizeCloudId(raw.cloudId || raw.publicId || raw.public_id || ""),
    actorName: asTrimmedString(raw.actorName),
    profile: asTrimmedString(raw.profile),
    purpose: asTrimmedString(raw.purpose),
    sceneHistory: raw.sceneHistory && typeof raw.sceneHistory === "object" ? raw.sceneHistory : null,
  };
}

/** Join a script that may arrive as a string or an array of lines. */
export function normalizeScript(script) {
  if (Array.isArray(script)) {
    return script
      .map((line) => (typeof line === "string" ? line.trim() : String(line ?? "").trim()))
      .filter(Boolean)
      .join("\n");
  }
  return asTrimmedString(script);
}

/**
 * Keep only usable JPEG stills. Accepts raw base64, data-URI strings, or
 * `{ base64 }` / `{ data }` objects. Drops empty / truncated values.
 *
 * @param {unknown} frames
 * @returns {string[]}
 */
export function normalizeFrames(frames) {
  if (!Array.isArray(frames)) return [];
  const out = [];
  for (const frame of frames) {
    const b64 = extractFrameBase64(frame);
    if (!b64) continue;
    if (decodedByteLength(b64) < MIN_FRAME_BYTES) continue;
    out.push(b64);
  }
  return out;
}

function extractFrameBase64(frame) {
  if (typeof frame === "string") return stripDataUri(frame);
  if (frame && typeof frame === "object") {
    const value = frame.base64 || frame.data || frame.jpeg || frame.image || "";
    return typeof value === "string" ? stripDataUri(value) : "";
  }
  return "";
}

/** Strip a leading data-URI prefix and whitespace from a base64 payload. */
export function stripDataUri(value) {
  const s = String(value || "").replace(/\s+/g, "");
  const marker = "base64,";
  const idx = s.indexOf(marker);
  return idx >= 0 ? s.slice(idx + marker.length) : s;
}

function decodedByteLength(b64) {
  try {
    return Buffer.from(b64, "base64").length;
  } catch {
    return 0;
  }
}

/**
 * Accept a Cloudinary public id, a versioned id, or a full delivery URL and
 * return the public id Cloudinary expects in `/video/upload/<id>.mp3`.
 */
export function normalizeCloudId(cloudId) {
  let id = asTrimmedString(cloudId);
  if (!id) return "";

  try {
    if (/^https?:\/\//i.test(id)) {
      const url = new URL(id);
      const parts = url.pathname.split("/").filter(Boolean);
      const uploadIdx = parts.findIndex((p) => p === "upload");
      id = uploadIdx >= 0 ? parts.slice(uploadIdx + 1).join("/") : parts.join("/");
    }
  } catch {
    // Keep the raw string if URL parsing fails.
  }

  id = id.replace(/^\/+/, "");
  id = id.replace(/^v\d+\//, "");
  id = id.replace(/\.(mp4|mov|m4v|webm|mkv|mp3|m4a|aac|wav)$/i, "");
  return id;
}

/**
 * Candidate Cloudinary audio-extraction URLs for a take. `.mp3` is the
 * historical path; `f_mp3` is the fallback when the derived asset 404s.
 */
export function cloudinaryAudioUrls(cloudName, cloudId) {
  const name = asTrimmedString(cloudName);
  const id = normalizeCloudId(cloudId);
  if (!name || !id) return [];
  const encoded = id
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return [
    `https://res.cloudinary.com/${name}/video/upload/${encoded}.mp3`,
    `https://res.cloudinary.com/${name}/video/upload/f_mp3/${encoded}`,
  ];
}

/**
 * True when the request contains any usable take signal: a still, an uploaded
 * video id, or an audio payload. A real recorded performance must never be
 * rejected just because frame capture produced fewer than two stills.
 */
export function hasAssessableTake({ frames = [], audio = "", cloudId = "" } = {}) {
  if (normalizeFrames(frames).length > 0) return true;
  if (normalizeCloudId(cloudId)) return true;
  if (typeof audio === "string" && stripDataUri(audio).length > 100) return true;
  return false;
}

/** Decode a base64 audio payload (with or without a data-URI prefix). */
export function decodeAudioPayload(audio) {
  const b64 = stripDataUri(audio);
  if (!b64 || b64.length < 100) return null;
  try {
    const buf = Buffer.from(b64, "base64");
    return buf.length >= MIN_AUDIO_BYTES ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Interpret a Whisper HTTP result. Distinguishes an upstream failure from a
 * genuinely empty transcript so we never treat an API error as "no speech".
 *
 * @param {{ ok: boolean, status?: number, data: any }} result
 */
export function readWhisperResult({ ok, status, data }) {
  if (!ok) {
    const message =
      (data && data.error && (data.error.message || data.error.code)) ||
      `whisper_http_${status || "error"}`;
    return { text: "", failed: true, error: String(message) };
  }
  const text = data && typeof data.text === "string" ? data.text.trim() : "";
  return { text, failed: false, error: "" };
}

/** True when a transcript contains actual spoken words, not just punctuation. */
export function transcriptHasSpeech(transcript) {
  const letters = String(transcript || "").replace(/[^A-Za-z\u00C0-\u024F]+/g, "");
  return letters.length >= 3;
}

function asTrimmedString(value) {
  if (typeof value === "string") return value.trim();
  if (value == null) return "";
  return String(value).trim();
}
