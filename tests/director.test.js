import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MIN_FRAMES,
  hasEnoughFrames,
  buildSystemPrompt,
  audioContext,
  parseModelJson,
  ensureCompleteCoaching,
  isNoPerformanceResult,
  fallbackCoachingResult,
  insufficientFramesResponse,
  FORBIDDEN_REAL_NAMES,
  DIRECTOR_PANEL,
} from "../api/_director.js";

const TINY_JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

describe("frame gate", () => {
  it("accepts a single usable frame", () => {
    assert.equal(MIN_FRAMES, 1);
    assert.equal(hasEnoughFrames([TINY_JPEG]), true);
    assert.equal(hasEnoughFrames([]), false);
  });
});

describe("prompt contract", () => {
  it("forbids nulling a real spoken take", () => {
    const prompt = buildSystemPrompt({
      heardAudio: true,
      transcript: "To be, or not to be, that is the question",
      scriptMode: "off",
    });
    assert.match(prompt, /REAL-TAKE RULE/);
    assert.match(prompt, /NEVER set "castable" to null when the actor spoke/);
    assert.match(prompt, /To be, or not to be/);
    assert.doesNotMatch(prompt, /NO speech was detected this take/);
  });

  it("does not treat a failed transcription as silence", () => {
    const audio = audioContext({
      heardAudio: false,
      transcript: "",
      audioAvailable: true,
      transcriptionFailed: true,
    });
    assert.match(audio.text, /Do NOT assume the actor was silent/);
    assert.match(audio.text, /NEVER set castable to null/);
    assert.equal(audio.pacingNull, false);
    assert.equal(audio.dictionNull, false);
  });

  it("still coaches from frames when no transcript is available", () => {
    const prompt = buildSystemPrompt({
      heardAudio: false,
      transcript: "",
      audioAvailable: false,
    });
    assert.match(prompt, /coach from the frames/);
    assert.match(prompt, /A still, quiet, or subtle read is still a performance/);
  });

  it("keeps the director panel fictional", () => {
    for (const name of FORBIDDEN_REAL_NAMES) {
      assert.equal(DIRECTOR_PANEL.includes(name), false);
    }
  });
});

describe("parseModelJson", () => {
  it("parses fenced and prefixed JSON", () => {
    const parsed = parseModelJson('```json\n{"castable":70}\n```');
    assert.equal(parsed.castable, 70);
    const prefixed = parseModelJson('Here you go:\n{"castable":61,"headline":"ok"}');
    assert.equal(prefixed.castable, 61);
  });
});

describe("ensureCompleteCoaching", () => {
  const noTake = {
    castable: null,
    headline: "I didn't get a performance",
    strength: null,
    pillars: {
      emotion: { score: null, note: "n/a" },
      pacing: { score: null, note: "n/a" },
      eyeline: { score: null, note: "n/a" },
      diction: { score: null, note: "n/a" },
    },
    beats: [],
  };

  it("recovers a false no-performance verdict on a real framed take", () => {
    assert.equal(isNoPerformanceResult(noTake), true);
    const recovered = ensureCompleteCoaching(noTake, {
      frameCount: 2,
      transcript: "To be or not to be",
      heardAudio: true,
      audioAvailable: true,
      script: "To be, or not to be",
    });
    assert.equal(typeof recovered.castable, "number");
    assert.equal(typeof recovered.pillars.emotion.score, "number");
    assert.equal(typeof recovered.pillars.pacing.score, "number");
    assert.equal(typeof recovered.pillars.eyeline.score, "number");
    assert.equal(typeof recovered.pillars.diction.score, "number");
    assert.ok(recovered.beats.length >= 1);
    assert.notEqual(recovered.headline, insufficientFramesResponse().headline);
  });

  it("fills missing beats and pillar scores on a partial model payload", () => {
    const partial = {
      castable: 72,
      headline: "The stillness is doing some work.",
      strength: "You held the question.",
      pillars: {
        emotion: { score: 70, note: "Good hold." },
        pacing: { score: null, note: "" },
        eyeline: { score: 68, note: "Eyes stayed in." },
        diction: { score: null, note: "" },
      },
      beats: [],
      nextTake: "Finish the phrase.",
      spokenNote: "Stay with the question.",
    };
    const complete = ensureCompleteCoaching(partial, {
      frameCount: 1,
      transcript: "To be",
      heardAudio: true,
      script: "To be, or not to be",
    });
    assert.equal(complete.castable, 72);
    assert.equal(complete.pillars.emotion.score, 70);
    assert.equal(typeof complete.pillars.pacing.score, "number");
    assert.equal(typeof complete.pillars.diction.score, "number");
    assert.ok(complete.beats.length >= 1);
  });

  it("leaves a complete model result intact", () => {
    const full = fallbackCoachingResult({
      transcript: "Whether tis nobler",
      script: "To be, or not to be",
      heardAudio: true,
      frameCount: 3,
    });
    full.castable = 81;
    full.pillars.emotion.score = 80;
    const complete = ensureCompleteCoaching(full, {
      frameCount: 3,
      transcript: "Whether tis nobler",
      heardAudio: true,
    });
    assert.equal(complete.castable, 81);
    assert.equal(complete.pillars.emotion.score, 80);
  });

  it("does not invent a take when nothing was submitted", () => {
    const empty = ensureCompleteCoaching(insufficientFramesResponse(), {
      frameCount: 0,
      transcript: "",
      audioAvailable: false,
    });
    assert.equal(empty.castable, null);
    assert.deepEqual(empty.beats, []);
  });
});
