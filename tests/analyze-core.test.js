import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAnalyzeRequest,
  normalizeFrames,
  normalizeCloudId,
  normalizeScript,
  hasAssessableTake,
  decodeAudioPayload,
  readWhisperResult,
  transcriptHasSpeech,
  cloudinaryAudioUrls,
  stripDataUri,
} from "../api/_analyze-core.js";

const TINY_JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

describe("normalizeFrames", () => {
  it("accepts raw base64, data URIs, and object frames", () => {
    const frames = normalizeFrames([
      TINY_JPEG,
      "data:image/jpeg;base64," + TINY_JPEG,
      { base64: TINY_JPEG },
    ]);
    assert.equal(frames.length, 3);
    assert.equal(frames[0], TINY_JPEG);
  });

  it("drops empty and truncated frames", () => {
    assert.deepEqual(normalizeFrames(["", "abc", null, { base64: "" }]), []);
  });
});

describe("normalizeCloudId", () => {
  it("strips urls, versions, and extensions", () => {
    assert.equal(normalizeCloudId("takes/hamlet.mov"), "takes/hamlet");
    assert.equal(
      normalizeCloudId("https://res.cloudinary.com/di4i9twd9/video/upload/v171000/takes/hamlet.mp4"),
      "takes/hamlet",
    );
    assert.equal(normalizeCloudId("v12/folder/clip"), "folder/clip");
  });
});

describe("normalizeScript", () => {
  it("joins the array form older clients send", () => {
    assert.equal(normalizeScript(["To be,", "or not to be"]), "To be,\nor not to be");
  });
});

describe("hasAssessableTake", () => {
  it("treats a single frame as a real take", () => {
    assert.equal(hasAssessableTake({ frames: [TINY_JPEG] }), true);
  });

  it("treats audio or a cloud id as a real take even with no frames", () => {
    assert.equal(hasAssessableTake({ frames: [], audio: "A".repeat(120) }), true);
    assert.equal(hasAssessableTake({ frames: [], cloudId: "takes/hamlet" }), true);
  });

  it("rejects a truly empty submission", () => {
    assert.equal(hasAssessableTake({ frames: [], audio: "", cloudId: "" }), false);
  });
});

describe("whisper + speech helpers", () => {
  it("does not treat a Whisper HTTP error as silence", () => {
    const result = readWhisperResult({
      ok: false,
      status: 401,
      data: { error: { message: "invalid api key" } },
    });
    assert.equal(result.failed, true);
    assert.equal(result.text, "");
    assert.match(result.error, /invalid api key/);
  });

  it("detects spoken words in a partial transcript", () => {
    assert.equal(transcriptHasSpeech("To be"), true);
    assert.equal(transcriptHasSpeech("..."), false);
    assert.equal(transcriptHasSpeech(""), false);
  });

  it("decodes a data-URI audio payload", () => {
    const raw = Buffer.alloc(300, 7).toString("base64");
    const buf = decodeAudioPayload("data:audio/m4a;base64," + raw);
    assert.equal(buf.length, 300);
  });
});

describe("cloudinaryAudioUrls", () => {
  it("builds mp3 and f_mp3 fallbacks", () => {
    const urls = cloudinaryAudioUrls("di4i9twd9", "takes/hamlet.mov");
    assert.equal(urls[0], "https://res.cloudinary.com/di4i9twd9/video/upload/takes/hamlet.mp3");
    assert.equal(urls[1], "https://res.cloudinary.com/di4i9twd9/video/upload/f_mp3/takes/hamlet");
  });
});

describe("normalizeAnalyzeRequest", () => {
  it("normalizes a messy client payload", () => {
    const req = normalizeAnalyzeRequest({
      script: ["To be, or not to be"],
      frames: [{ base64: "data:image/jpeg;base64," + TINY_JPEG }],
      cloudId: "https://res.cloudinary.com/demo/video/upload/v1/take.mp4",
      audio: "",
    });
    assert.equal(req.script, "To be, or not to be");
    assert.equal(req.frames.length, 1);
    assert.equal(req.cloudId, "take");
  });
});

describe("stripDataUri", () => {
  it("leaves raw base64 unchanged", () => {
    assert.equal(stripDataUri(TINY_JPEG), TINY_JPEG);
  });
});
