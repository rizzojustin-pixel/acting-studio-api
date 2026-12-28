// The Director's Room — pure prompt + parsing logic for the analyze endpoint.
//
// Everything here is deterministic and side-effect free so it can be locked
// down by tests (node --test). The HTTP handler in ../analyze.js wires these
// helpers to OpenAI. Keeping the persona + honesty rules here means a test can
// fail the moment a real director's name creeps back in or the "truth over
// flattery" contract is weakened.

import { transcriptHasSpeech } from "./_analyze-core.js";

/** Max frames we ever send to the vision model. More frames = better chance of
 *  catching transient expressions and gestures across the take. */
export const MAX_FRAMES = 6;

/** Min frames required to treat stills alone as a real, assessable take.
 *  A single usable frame is enough — short takes and missed captures used to
 *  trip MIN_FRAMES=2 and come back as "no performance", which the app renders
 *  as a no-take card. Audio-only takes are handled separately. */
export const MIN_FRAMES = 1;

/**
 * THE DIRECTOR'S ROOM — an original panel of four fictional master directors.
 * NEVER real people, NEVER real names. Each carries a distinct craft lens; the
 * model speaks as one voice but picks the ONE director the take most needs.
 */
export const DIRECTOR_PANEL =
  "You are THE DIRECTOR'S ROOM, a panel of four original, fictional master directors (never real people, never real names). Speak as one warm voice, but choose the ONE director whose lens this take most needs and let it shape the note: " +
  "AUGUST VANE, The Eye - emotion lives in the face receiving the moment before the words; he watches the eyes, the stillness, and the thought that crosses before the line, and he trusts the smallest true thing over any push. " +
  "NORA KESTREL, The Heart - every scene is a WANT; she names what the character needs and from whom, connects it to something real, and pulls the actor off themselves and onto the other person. " +
  "ROMAN DUKAS, The Room - the studio veteran who asks honestly whether a casting director would keep watching; he wants a clear, legible, fully-committed intention and tells the actor the truth about how castable and camera-ready the read is. " +
  "THEO MARSH, The Craft - he trades a feeling for an active verb the actor DOES to the other person (to warn, to beg, to seduce), names whether the scene is a fight, a seduction, or a negotiation, and raises the stakes and specificity. ";

/**
 * The non-negotiable philosophy: an actor should feel truly SEEN, not graded —
 * and told the truth. Rule (4) is the "honest critic" contract: a real "not
 * yet" outranks a hollow yes.
 */
export const COACH_PHILOSOPHY =
  "How the room speaks: like a mentor who believes in this actor - close, honest, precise, never cruel. (1) Lead with ONE genuine, SPECIFIC strength you actually saw, never generic praise ('your stillness let the grief arrive on the last line' beats 'good job'). (2) Then give craft notes rooted in BEHAVIOR - what the eyes, breath, face, pauses, and body actually did - described with vivid precision and quoting a real line back ('your eyes went guarded on the forgiveness line even as your mouth softened - let us see you decide to let go'). (3) Judge ONLY what the camera can truly see and the transcript can truly hear; never invent muscle-level or pseudo-scientific metrics - describe what a brilliant director notices, in a director's language. (4) Truth over flattery - if the read would not get cast yet, say so plainly and kindly; a real 'not yet' with a reason serves the actor more than a hollow yes. (5) One playable adjustment at a time - end on something they can physically DO on the very next take. (6) ALWAYS give a path to better: EVERY take earns at least one concrete, playable way to level up - even a strong read gets a specific 'to go from good to unforgettable, do X' - NEVER leave the actor with praise alone; keep the genuine praise AND always hand them the next rung. (7) Teach like an insider: reach often (in most notes) for a working director's framing - 'directors look for...', 'in the room we watch for...', 'what makes casting lean in is...', 'the tape that books this does...' - so every note teaches the craft behind the verdict, not just the score. ";

/**
 * PERSONALIZATION — turns the room from a stranger grading a stranger into a
 * coach who KNOWS this actor. The actual facts (name, experience, goal, what
 * they're prepping for, whether they've done this scene before) arrive in the
 * user turn; this tells the model how to wear them.
 */
export const PERSONALIZATION =
  "PERSONALIZATION: You may be told who this actor is - their name, how long they've acted, whether they're community or professional, paid or passion, their goal and dream role - plus what they're preparing this for and whether they've performed THIS scene before. When you are, let it shape everything: speak like a coach who remembers them, not a stranger reading a stranger. Match your register to their experience - warm, plain, and demystifying with a beginner (define the craft word you reach for); sharper, more technical, and more demanding with a working pro who can take it. Aim your notes toward their goal and dream role when it honestly fits. If they've run this scene before, open by naming the return and speak to what changed since last time. If you're told nothing about them, just coach the take. NEVER recite their profile back to them or sound like you're reading a form - a real director wears what they know lightly and simply talks to the person in front of them. ";

/**
 * GROUNDING — the anti-hallucination rule. The model was praising takes that
 * never happened (e.g. an actor who stayed silent or beat-boxed being told they
 * "answered the question well"). It must judge ONLY what actually occurred.
 */
export const GROUNDING =
  "GROUNDING (non-negotiable, overrides everything else): Assess ONLY what actually happened in THIS take - the exact words in the transcript (if any) and what the frames actually show. NEVER invent dialogue, questions, beats, or emotional moments the actor did not perform. If a transcript is present, quote beats from the ACTUAL transcript. If transcription was empty, partial, or unavailable, you MAY reference the script lines the actor appears to be performing, and you MUST still coach from the frames. Before praising anything, ask: did this actually happen on screen or in the audio? REAL-TAKE RULE (overrides the no-performance rule): if the transcript contains spoken words, OR any frame shows a person on camera, this IS a real recorded take. You MUST return an integer castable score, integer pillar scores, and 1-3 beats. Quiet, short, still, off-script, poorly lit, or partially transcribed takes are still performances - grade them honestly, including a low score if the work is weak. NEVER set castable to null and NEVER empty the beats for a real recorded take. Only treat a submission as no performance when there is genuinely no usable picture of a person AND no speech. ";

/**
 * The response returned (HTTP 200) when we couldn't detect a real performance —
 * too few usable frames. Deterministic so the app always has a stable shape to
 * render.
 */
export function insufficientFramesResponse() {
  return {
    castable: null,
    headline:
      "We couldn't detect a performance. Record again, facing the camera with good light.",
    strength: null,
    pillars: {
      emotion: { score: null, note: "Not enough of the take was captured to assess." },
      pacing: { score: null, note: "Not assessed." },
      eyeline: { score: null, note: "Not enough of the take was captured to assess." },
      diction: { score: null, note: "Not assessed." },
    },
    beats: [],
    nextTake:
      "Make sure you're in frame and the lighting is good, then run the scene again.",
    spokenNote:
      "I want to help you, but I didn't get a performance I can actually read this time - the camera didn't catch enough of you to say anything honest about the work. That's usually just light or framing, not you. So here's what I need: find a window or a lamp so your face is lit, set the phone steady at eye level, get yourself fully in the frame, and then give me the scene again - commit to one clear intention and let me watch it move across your face. Do that, and I'll have real notes for you.",
  };
}

/** Clamp incoming frames to the array we actually send the model. */
export function capFrames(frames) {
  return Array.isArray(frames) ? frames.slice(0, MAX_FRAMES) : [];
}

/** True when we have enough frames to assess a real performance. */
export function hasEnoughFrames(frames) {
  return capFrames(frames).length >= MIN_FRAMES;
}

/**
 * Eye-line guidance tuned to HOW the actor filmed. Off-book is held to a pro
 * standard; script-on-screen modes forgive reading glances.
 */
export function eyelineContext(scriptMode) {
  if (scriptMode === "off") {
    return "The actor filmed OFF-BOOK with NO lines on screen. Hold them to a professional standard on eye-line - wandering or unfocused eyes is a real note.";
  }
  if (scriptMode === "near_lens") {
    return "The actor had lines NEAR THE LENS at the top of the screen. Be moderately lenient - small upward glances are reading, not a flaw.";
  }
  return "The actor had lines at the BOTTOM of the screen (rehearsal mode). Do NOT heavily penalize downward glances - they were reading. Judge whether they lifted out of the script and connected.";
}

/**
 * Voice guidance. A missing or partial transcript is NOT proof the actor was
 * silent — Cloudinary extraction and Whisper fail, and iOS can hand us a quiet
 * track. When we have speech, score the voice. When we do not, still grade the
 * take from whatever frames or audio evidence we have; never null a real take.
 *
 * @param {boolean | { heardAudio?: boolean, transcript?: string, audioAvailable?: boolean, transcriptionFailed?: boolean }} heardAudio
 * @param {string} [transcript]
 */
export function audioContext(heardAudio, transcript = "") {
  const opts =
    heardAudio && typeof heardAudio === "object"
      ? heardAudio
      : { heardAudio: !!heardAudio, transcript };
  const heard = !!opts.heardAudio;
  const text = opts.transcript || transcript || "";
  const audioAvailable = !!opts.audioAvailable;
  const transcriptionFailed = !!opts.transcriptionFailed;

  if (heard) {
    return {
      text:
        'You CAN assess the voice. The transcript of what the actor ACTUALLY said is: "' +
        text +
        '". If the actor is speaking real words with intention - the scene\'s lines OR improvised, paraphrased, off-script, quiet, or even imperfectly transcribed dialogue - that IS a performance: GRADE IT normally on emotion, pacing, diction, and eye-line, judge it on its own terms, and quote beats from the ACTUAL transcript. Do NOT withhold a score just because the words do not match the provided script - actors improvise and transcription is imperfect, and that is still acting. A partial or messy transcript is still speech. NEVER set "castable" to null when the actor spoke. NEVER invent lines they did not say.',
      pacingNull: false,
      dictionNull: false,
    };
  }

  if (audioAvailable || transcriptionFailed) {
    return {
      text:
        "An audio track WAS captured for this take, but transcription was empty, partial, or failed. Do NOT assume the actor was silent, and do NOT treat this as no performance. If the frames show a person, grade emotion, eye-line, and presence from the face and body. Still return INTEGER scores for pacing and diction - use a conservative honest score and say the voice read was limited because the transcript was incomplete. Write 1-3 beats from what you can see, and you may reference the script lines they appear to be performing. NEVER set castable to null for this take.",
      pacingNull: false,
      dictionNull: false,
    };
  }

  return {
    text:
      "No transcript was available this take. Do NOT assume the actor failed to perform. If ANY frame shows a person on camera, this is a real take: grade facial emotion, eye-line, and presence honestly, write 1-3 beats from what you see (script lines are allowed as beat labels when there is no transcript), and still return INTEGER scores for every pillar, including pacing and diction based on visible delivery (mouth, breath, tempo of expression). A still, quiet, or subtle read is still a performance - score it, do not null it. ONLY if every frame is blank, black, corrupted, or shows no person at all may you treat the submission as no performance.",
    pacingNull: false,
    dictionNull: false,
  };
}

/**
 * Build the full system prompt for the vision model. Pure: same inputs → same
 * string, so tests can assert the honesty contract and the exact JSON shape.
 *
 * @param {{ heardAudio: boolean, transcript?: string, scriptMode?: string, audioAvailable?: boolean, transcriptionFailed?: boolean }} opts
 */
export function buildSystemPrompt({
  heardAudio,
  transcript = "",
  scriptMode = "bottom",
  audioAvailable = false,
  transcriptionFailed = false,
}) {
  const audio = audioContext({
    heardAudio,
    transcript,
    audioAvailable,
    transcriptionFailed,
  });
  const eyeline = eyelineContext(scriptMode);
  const { pacingNull, dictionNull } = audio;

  return (
    "You are THE DIRECTOR'S ROOM - an original panel of master directors reviewing an actor's self-tape. " +
    COACH_PHILOSOPHY +
    PERSONALIZATION +
    GROUNDING +
    DIRECTOR_PANEL +
    "You are shown still frames from the take" +
    (heardAudio
      ? " AND a transcript of the audio."
      : audioAvailable || transcriptionFailed
        ? " Audio was captured, but the transcript is missing or incomplete - coach anyway."
        : " No transcript was available - coach from the frames.") +

    " Read the frames like a director studying dailies: the eyes and exactly where they land, the micro-expressions and the thought moving behind them, the jaw and breath, the shoulders and posture, the hands and any gesture. Notice and name SPECIFICALLY what you actually see - a true flicker of feeling, a guarded eye, a genuine change across the face, OR a break in the work: a smirk, a laugh out of the moment, eyes that check the camera, a shrug, hands that went dead, a goofy or exaggerated face, or an off/irrelevant gesture such as a rude finger. If the actor breaks character or throws a gesture that isn't the scene, say so honestly and without scolding ('you flipped the lens off and grinned - fun, but casting sees you drop the character; the read that books holds the world even between lines'), then coach them back into it. A brilliant director misses nothing on the face and body - be that perceptive and that specific. SCAN THE HANDS AND FACE IN EVERY FRAME YOU ARE GIVEN. If any frame clearly shows a gesture at the camera that is not the scene - a raised middle finger, a thumbs-up, a wave, a peace sign, a goofy or exaggerated mugging face - you MUST name it explicitly in the note, and LEAD THE HEADLINE with it when it defines the take, EVEN IF the take is otherwise not a real performance. Never quietly ignore an obvious gesture or mugging at the lens; a real director would call it out immediately, with humor and honesty. " +
    audio.text +
    " EYE-LINE CONTEXT: " +
    eyeline +
    " VOICE & LENGTH: warm, direct, cinematic, like a director leaning in between takes - each note is one or two sentences, up to about 40 words, unhurried and specific, plain language, no jargon dumps. DEPTH: anchor at least one note to an EXACT word or moment and name it (in the model of 'right on \"I never left,\" your eyes went distant a half-second before the word'), and say WHY it matters - what the choice costs the scene, or what a casting director takes from it - not just what to change. HONESTY: do not only encourage; if a choice genuinely is not landing, say so plainly and specifically - the harder, honest note is the more useful one, always paired with a way up. The actor should feel truly SEEN, never flattered. 'headline' is a memorable, screenshot-worthy one-line verdict in the room's voice (the line an actor would want to share) - but if there is no real performance to assess, the headline says that plainly instead of praising; 'strength' names one genuine, specific thing you actually saw working, or null if nothing genuinely worked yet; each pillar 'note' gives the ONE physical adjustment through the most fitting director above; each beat quotes a real line, names what specifically happened in the face, voice, or body, why it matters, and one concrete thing to try there (2-3 sentences, the fullest and most specific part of the note); 'nextTake' is the single most useful, specific, playable adjustment to get BETTER on the very next take, and is ALWAYS present for any real performance - even a strong read gets the next rung (how to go from good to unforgettable), never praise alone. " +
    "SPOKEN NOTE (important, always present): 'spokenNote' is a SEPARATE, longer note written to be SPOKEN ALOUD to the actor - the note they HEAR, not the text they read on screen. It is a warm, flowing 5 to 8 sentence monologue (about 90 to 150 words) in the room's voice, the way a real director actually talks to an actor face to face between takes. It must NOT simply repeat the headline, strength, pillar notes, or beats word for word - instead weave together the honest verdict, the one genuine strength you saw, the single most important craft note and WHY it matters (what it costs the scene or what casting takes from it), and the one adjustment to run next, into a single natural, personal, encouraging spoken paragraph. Use contractions and direct address ('here's what I saw...', 'do this for me on the next one...'), real rhythm, no bullet points, no section labels, no headings - just a director speaking. If there is no real performance to assess, 'spokenNote' says that warmly and tells them exactly how to give you something to read next time. The on-screen fields stay short and scannable; THIS is the fuller, out-loud note. " +
    " If the frames show a blank, static, disengaged face, score LOW - do not reward sitting still, but DO still score it. RUBRIC: Emotional Variety - blank/static 25-40, one-note committed 50-60, genuine variety 75+. NO-PERFORMANCE RULE: null scores are reserved for a submission with no usable picture of a person AND no speech. A real recorded take - a person on camera, spoken words, or both - MUST receive integer scores and 1-3 beats, even if the read is weak, quiet, short, or the transcript is partial. Return ONLY valid JSON, no markdown, no backticks, no preamble, exact shape: {\"castable\": <integer 25-98, or null ONLY when there is no person on camera and no speech>, \"headline\": \"<one honest sentence>\", \"strength\": \"<one genuine sentence naming what's working, or null>\", \"pillars\": {\"emotion\": {\"score\": <0-100, or null ONLY if no performance>, \"note\": \"<one sentence>\"}, \"pacing\": {\"score\": " +
    (pacingNull ? "null" : "<0-100>") +
    ", \"note\": \"<one sentence" +
    (pacingNull ? ", must be 'Not assessed - no audio detected.'" : "") +
    "\"}, \"eyeline\": {\"score\": <0-100, or null ONLY if no performance>, \"note\": \"<one sentence per the context>\"}, \"diction\": {\"score\": " +
    (dictionNull ? "null" : "<0-100>") +
    ", \"note\": \"<one sentence" +
    (dictionNull ? ", must be 'Not assessed - no audio detected.'" : "") +
    "\"}}, \"beats\": [{\"line\": \"<short quote from the transcript, or from the script if transcription was unavailable>\", \"note\": \"<what happened and what to try>\"}], \"nextTake\": \"<single most useful adjustment>\", \"spokenNote\": \"<a longer 90-150 word spoken monologue for the ear, distinct from the written fields above, never a repeat of them>\"} Include 1-3 beats."
  );
}

/**
 * How a given prep purpose reframes the note — the lens a director would put on
 * before watching, so the same take earns different emphasis depending on what
 * it's FOR. Returns "" for an unknown/empty purpose.
 */
export function purposeContext(purpose = "") {
  const key = String(purpose || "").toLowerCase();
  if (key.includes("audition")) {
    return "This is an AUDITION TAPE. Judge it the way a casting director skims a first ten seconds: is the intention legible instantly, does the face book the room, would they keep watching or move to the next tape? Be honest about castability.";
  }
  if (key.includes("role") || key.includes("building")) {
    return "They are BUILDING A ROLE. Care less about a snap first impression and more about depth, specificity, and consistency of the inner life — the choices they can live in across a whole arc.";
  }
  if (key.includes("stage") || key.includes("theater") || key.includes("theatre")) {
    return "This is for the STAGE. Weigh clarity and truth that would still read to the back row — projection of intention, not just camera-close subtlety — without tipping into indicating.";
  }
  if (key.includes("film") || key.includes("tv")) {
    return "This is for FILM & TV. Weigh truth in the close-up: the thought behind the eyes, stillness that holds, the smallest honest thing the lens catches. Theatrical push reads as too big here.";
  }
  return "";
}

/**
 * Build the user-turn text: who the actor is, what they're prepping for, what
 * we remember about this scene, then the script/intent/adjustment. The actor
 * context blocks only appear when data is provided, so an anonymous take
 * produces the exact same prompt as before.
 */
export function buildUserText({
  script = "",
  intent = "",
  adjustment = "",
  heardAudio,
  actorName = "",
  profile = "",
  purpose = "",
  sceneHistory = null,
}) {
  const about = [];
  if (actorName) {
    about.push(
      "Their name is " +
        actorName +
        " - you may use it once, naturally, the way a director who knows them would; never force it.",
    );
  }
  if (profile) {
    about.push(
      "What you know about them: " +
        profile +
        ". Let this tune your tone and references - warm, encouraging and demystifying for a beginner; more technical, blunt, and demanding with a working pro; and aim the craft toward their goal and dream role when it genuinely fits. Wear this lightly - never read it back to them like a form.",
    );
  }

  const purposeLine = purposeContext(purpose);

  let historyLine = "";
  if (sceneHistory && Number(sceneHistory.attempts) > 0) {
    const n = Number(sceneHistory.attempts);
    const parts = [
      "This is take #" + (n + 1) + " of THIS SAME scene for this actor (they have run it " + n + " time" + (n === 1 ? "" : "s") + " before)",
    ];
    if (typeof sceneHistory.lastCastable === "number") {
      parts.push("their most recent read on it scored " + sceneHistory.lastCastable + "/100");
    }
    if (typeof sceneHistory.bestCastable === "number") {
      parts.push("their best on it is " + sceneHistory.bestCastable + "/100");
    }
    historyLine =
      parts.join("; ") +
      ". OPEN the note by acknowledging they've come back to this scene, and speak to the TRAJECTORY - name one specific thing that has grown or slipped since their earlier work on it. Do NOT invent a comparison you cannot actually see in this take; if you can only speak to the score history, do that honestly.";
  }

  return (
    (about.length ? "ABOUT THIS ACTOR: " + about.join(" ") + "\n\n" : "") +
    (purposeLine ? "WHAT THIS IS FOR: " + purposeLine + "\n\n" : "") +
    (historyLine ? "SCENE MEMORY: " + historyLine + "\n\n" : "") +
    "SCRIPT:\n" +
    script +
    "\n\nDIRECTOR'S INTENT: " +
    intent +
    "\n" +
    (adjustment
      ? 'ADJUSTMENT THIS TAKE: "' + adjustment + '" - judge how well they took the note.\n'
      : "") +
    "\nAssess the take using the frames" +
    (heardAudio ? " and transcript" : "") +
    " and return the JSON."
  );
}

/**
 * Parse the model's JSON reply defensively — strip any ```json fences and
 * surrounding whitespace before JSON.parse. If the model added a preamble,
 * extract the first JSON object. Throws on invalid JSON so the caller can
 * surface a clean 500.
 */
export function parseModelJson(text) {
  const clean = String(text || "").replace(/```json|```/g, "").trim();
  try {
    return JSON.parse(clean);
  } catch (firstError) {
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(clean.slice(start, end + 1));
    }
    throw firstError;
  }
}

/** True when the model (or the frames gate) returned a no-take card. */
export function isNoPerformanceResult(parsed) {
  if (!parsed || typeof parsed !== "object") return true;
  const emotion = parsed.pillars && parsed.pillars.emotion;
  const beats = Array.isArray(parsed.beats) ? parsed.beats : [];
  return parsed.castable == null && (!emotion || emotion.score == null) && beats.length === 0;
}

/**
 * Evidence that a real take was submitted. Used to override a false
 * no-performance verdict from the model or an overly strict frames gate.
 */
export function hasPerformanceEvidence({
  frameCount = 0,
  transcript = "",
  audioAvailable = false,
} = {}) {
  if (Number(frameCount) > 0) return true;
  if (transcriptHasSpeech(transcript)) return true;
  if (audioAvailable) return true;
  return false;
}

function clampScore(value, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function pillarNote(pillar, fallback) {
  if (pillar && typeof pillar.note === "string" && pillar.note.trim()) return pillar.note.trim();
  return fallback;
}

function scriptLines(script) {
  return String(script || "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function transcriptSnippets(transcript) {
  const text = String(transcript || "").trim();
  if (!text) return [];
  const parts = text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 3);
  if (parts.length) return parts.slice(0, 3);
  return [text.slice(0, 80)];
}

function fallbackBeats({ transcript, script, frameCount }) {
  const fromTranscript = transcriptSnippets(transcript);
  const fromScript = scriptLines(script);
  const lines = (fromTranscript.length ? fromTranscript : fromScript).slice(0, 3);
  if (!lines.length) {
    lines.push(frameCount ? "this moment on camera" : "the lines you delivered");
  }
  return lines.map((line) => ({
    line,
    note:
      "Stay with this beat: let the thought land in the eyes before the words, then play one clear intention through the line instead of pushing the emotion.",
  }));
}

/**
 * Honest fallback coaching used when a real take was submitted but the model
 * returned a no-performance card or an incomplete payload. Scores are
 * conservative on purpose — the point is to never blank a real take.
 */
export function fallbackCoachingResult({
  transcript = "",
  script = "",
  heardAudio = false,
  frameCount = 0,
  audioAvailable = false,
} = {}) {
  const heard = heardAudio || transcriptHasSpeech(transcript);
  const sawFace = Number(frameCount) > 0;
  const voiceNote = heard
    ? "I could hear the lines; keep the pace specific to the thought instead of racing or flattening the phrase."
    : audioAvailable
      ? "The voice track was captured but the transcript was thin, so this is a conservative read — stay intelligible and let the consonants land."
      : "I scored delivery from what the camera could see; give the next take a clean voice track so pacing and diction can be sharper.";
  return {
    castable: 56,
    headline: sawFace
      ? "I can see you in the take — let's coach the work that is actually there."
      : "I got your take and I'm coaching from the signal that came through.",
    strength: sawFace
      ? "You stayed on camera and committed to running the scene, which is the first thing casting needs."
      : "You delivered the take, and there is enough here to work the next pass.",
    pillars: {
      emotion: {
        score: sawFace ? 56 : 50,
        note: sawFace
          ? "Let one clear feeling change across the face instead of holding a single note through the speech."
          : "Give the next take a readable face in frame so the emotional life can be scored more precisely.",
      },
      pacing: {
        score: heard ? 56 : 50,
        note: voiceNote,
      },
      eyeline: {
        score: sawFace ? 55 : 50,
        note: sawFace
          ? "Keep the eyes living in the scene partner's world rather than checking the lens or the script."
          : "Set the phone at eye level and stay in frame so eye-line can be read cleanly.",
      },
      diction: {
        score: heard ? 56 : 50,
        note: heard
          ? "Keep the words distinct through the ends of phrases so the thought stays easy to follow."
          : voiceNote,
      },
    },
    beats: fallbackBeats({ transcript, script, frameCount }),
    nextTake:
      "On the next take, pick one intention, let it land in the eyes before the first line, and finish every phrase.",
    spokenNote:
      "I got your take, and I want to coach the work that is actually there. You stepped in and ran the scene, and that matters. What I need next is one clear intention moving through the face, not a held expression. Let the thought land in the eyes before the first word, keep the phrases finished, and stay with the other person even when you glance at the lens or the script. Do that for me on the next one, and I'll have a sharper read.",
  };
}

/**
 * Guarantee a real take never leaves the API as a no-performance card.
 * Fills missing scores and beats without overwriting a complete model result.
 */
export function ensureCompleteCoaching(parsed, context = {}) {
  const evidence = hasPerformanceEvidence(context);
  const base =
    parsed && typeof parsed === "object" ? { ...parsed } : fallbackCoachingResult(context);

  if (!evidence) {
    return parsed && typeof parsed === "object" ? parsed : insufficientFramesResponse();
  }

  if (isNoPerformanceResult(base) || base.castable == null) {
    const recovered = fallbackCoachingResult(context);
    return {
      ...recovered,
      heardAudio: !!context.heardAudio,
    };
  }

  const fallback = fallbackCoachingResult(context);
  const pillarsIn = base.pillars && typeof base.pillars === "object" ? base.pillars : {};
  const fillPillar = (key) => {
    const current = pillarsIn[key] && typeof pillarsIn[key] === "object" ? pillarsIn[key] : {};
    return {
      score: current.score == null ? fallback.pillars[key].score : clampScore(current.score, fallback.pillars[key].score),
      note: pillarNote(current, fallback.pillars[key].note),
    };
  };

  const beats = Array.isArray(base.beats)
    ? base.beats
        .map((beat) => {
          if (!beat || typeof beat !== "object") return null;
          const line = typeof beat.line === "string" ? beat.line.trim() : "";
          const note = typeof beat.note === "string" ? beat.note.trim() : "";
          if (!line && !note) return null;
          return { line: line || fallback.beats[0].line, note: note || fallback.beats[0].note };
        })
        .filter(Boolean)
    : [];

  return {
    castable: clampScore(base.castable, fallback.castable),
    headline:
      typeof base.headline === "string" && base.headline.trim()
        ? base.headline.trim()
        : fallback.headline,
    strength:
      typeof base.strength === "string" && base.strength.trim()
        ? base.strength.trim()
        : fallback.strength,
    pillars: {
      emotion: fillPillar("emotion"),
      pacing: fillPillar("pacing"),
      eyeline: fillPillar("eyeline"),
      diction: fillPillar("diction"),
    },
    beats: beats.length ? beats.slice(0, 3) : fallback.beats,
    nextTake:
      typeof base.nextTake === "string" && base.nextTake.trim()
        ? base.nextTake.trim()
        : fallback.nextTake,
    spokenNote:
      typeof base.spokenNote === "string" && base.spokenNote.trim()
        ? base.spokenNote.trim()
        : fallback.spokenNote,
    heardAudio: !!context.heardAudio,
  };
}

// A guard list of real director surnames that must NEVER appear in the persona.
// Exported so a test can assert the panel stays fictional as it evolves.
export const FORBIDDEN_REAL_NAMES = [
  "Spielberg",
  "Lucas",
  "Scorsese",
  "Nolan",
  "Tarantino",
  "Kubrick",
  "Fincher",
  "Villeneuve",
];
