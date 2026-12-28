import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import handler, { fetchCloudinaryAudio, transcribe } from "../api/analyze.js";

const TINY_JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    },
  };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => payload,
    arrayBuffer: async () => Buffer.from(JSON.stringify(payload)),
  };
}

function audioResponse(bytes = 400, status = 200) {
  const buf = Buffer.alloc(bytes, 1);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "audio/mpeg" },
    json: async () => ({}),
    arrayBuffer: async () => buf,
  };
}

const COMPLETE_MODEL = {
  castable: 74,
  headline: "The question is alive in the eyes.",
  strength: "You let the thought arrive before the line.",
  pillars: {
    emotion: { score: 73, note: "The doubt actually moves." },
    pacing: { score: 71, note: "The pauses are chosen." },
    eyeline: { score: 70, note: "The eyes stay in the scene." },
    diction: { score: 72, note: "The consonants land." },
  },
  beats: [{ line: "To be, or not to be", note: "Hold the question a beat longer." }],
  nextTake: "Let the decision show up before the second line.",
  spokenNote: "I saw the question land. Keep that, and let the next line be a decision.",
};

const NO_TAKE_MODEL = {
  castable: null,
  headline: "I didn't get a performance I can read yet.",
  strength: null,
  pillars: {
    emotion: { score: null, note: "No performance." },
    pacing: { score: null, note: "No performance." },
    eyeline: { score: null, note: "No performance." },
    diction: { score: null, note: "No performance." },
  },
  beats: [],
  nextTake: "Try again.",
  spokenNote: "Give me a real take.",
};

describe("analyze handler", () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env.OPENAI_API_KEY = originalKey;
  });

  it("returns a no-take card only when nothing usable was submitted", async () => {
    const res = mockRes();
    await handler({ method: "POST", body: { frames: [], audio: "", cloudId: "" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.castable, null);
    assert.deepEqual(res.body.beats, []);
  });

  it("coaches a normal take with frames and speech", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("audio/transcriptions")) {
        return jsonResponse({ text: "To be, or not to be, that is the question" });
      }
      if (String(url).includes("chat/completions")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify(COMPLETE_MODEL) } }] });
      }
      throw new Error("unexpected url " + url);
    };

    const res = mockRes();
    await handler(
      {
        method: "POST",
        body: {
          script: ["To be, or not to be", "that is the question"],
          frames: [TINY_JPEG, TINY_JPEG],
          audio: Buffer.alloc(400, 2).toString("base64"),
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.castable, 74);
    assert.equal(res.body.pillars.emotion.score, 73);
    assert.equal(res.body.beats.length, 1);
    assert.equal(res.body.heardAudio, true);
  });

  it("does not blank a quiet/short take that only produced one frame", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("chat/completions")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify(NO_TAKE_MODEL) } }] });
      }
      throw new Error("unexpected url " + url);
    };

    const res = mockRes();
    await handler(
      {
        method: "POST",
        body: {
          script: "To be, or not to be",
          frames: [TINY_JPEG],
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.body.castable, "number");
    assert.equal(typeof res.body.pillars.emotion.score, "number");
    assert.ok(res.body.beats.length >= 1);
  });

  it("still coaches when Whisper fails on a partial/quiet track", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("audio/transcriptions")) {
        return jsonResponse({ error: { message: "timeout" } }, 500);
      }
      if (String(url).includes("chat/completions")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify(NO_TAKE_MODEL) } }] });
      }
      throw new Error("unexpected url " + url);
    };

    const res = mockRes();
    await handler(
      {
        method: "POST",
        body: {
          script: "To be, or not to be",
          frames: [TINY_JPEG, TINY_JPEG],
          audio: Buffer.alloc(500, 3).toString("base64"),
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.body.castable, "number");
    assert.equal(typeof res.body.pillars.pacing.score, "number");
    assert.equal(typeof res.body.pillars.diction.score, "number");
    assert.ok(res.body.beats.length >= 1);
    assert.equal(res.body.heardAudio, false);
  });

  it("recovers when the model returns invalid JSON for a real take", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("chat/completions")) {
        return jsonResponse({ choices: [{ message: { content: "not-json" } }] });
      }
      throw new Error("unexpected url " + url);
    };

    const res = mockRes();
    await handler(
      {
        method: "POST",
        body: { script: "To be", frames: [TINY_JPEG] },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.body.castable, "number");
    assert.ok(res.body.beats.length >= 1);
  });
});

describe("cloudinary + whisper helpers", () => {
  it("retries Cloudinary processing and returns audio bytes", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) return audioResponse(0, 423);
      return audioResponse(800, 200);
    };
    const result = await fetchCloudinaryAudio("takes/hamlet", fetchImpl, async () => {});
    assert.equal(result.bytes, 800);
    assert.ok(calls >= 2);
  });

  it("marks Whisper HTTP failures as failed rather than silent", async () => {
    const fetchImpl = async () => jsonResponse({ error: { message: "bad key" } }, 401);
    const result = await transcribe(Buffer.alloc(400, 1), "audio.mp3", "audio/mpeg", fetchImpl);
    assert.equal(result.failed, true);
    assert.equal(result.text, "");
  });
});
