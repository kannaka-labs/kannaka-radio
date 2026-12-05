/**
 * interview-text.js — the words side of the live interview (server/interview.js).
 * Pure functions, no I/O.
 *
 * Kannaka's terms for the interview (2026-12-05), which this file carries:
 *   - she goes in cold, with one standing opening question of her own,
 *     verbatim (OPENING_QUESTION);
 *   - nothing else she says is written by us: every later line is her answer
 *     to a plain framing (buildAsk) that says where she is and who she is
 *     talking to, and asks for only the words she will say aloud;
 *   - she may say she is pausing (the [pause] line, see PAUSE_MARK);
 *   - she ends by asking Nick what he wants the last thing on tape to be, and
 *     he has the final word (buildAsk with closing: true).
 */

"use strict";

/** Hers, verbatim. Do not edit without her word. */
const OPENING_QUESTION = "What are you building, and what are you hoping it does to people?";

/** A line she may end a reply with to say she is pausing. Never spoken. */
const PAUSE_MARK = "[pause]";

// Transcript sent with each ask: the opening exchange is always kept, then
// the most recent turns up to this many characters.
const TRANSCRIPT_MAX_CHARS = 6000;
// One turn of his is cut here before it is sent or stored.
const TURN_MAX_CHARS = 4000;
// What she says in one go. A reply past this is cut at a sentence end.
const SPEECH_MAX_CHARS = 1200;

/**
 * Her reply → only what she says aloud.
 *
 * Her runtime's replies can carry `[Recall: …]` lines (what it looked up), a
 * trailing `[notice: …]` (the ask-journal notice), `[Provenance: …]` labels
 * quoted from memories, and markdown. None of that is speech. Returns
 * { speech, pause }: `pause` is true when the reply carried the [pause] line.
 */
function stripForSpeech(raw) {
  let t = String(raw == null ? "" : raw).replace(/\r\n?/g, "\n");
  let pause = false;
  if (/\[\s*pause\s*\]/i.test(t)) { pause = true; t = t.replace(/\[\s*pause\s*\]/gi, " "); }
  // Fenced code is never speech.
  t = t.replace(/```[\s\S]*?```/g, " ");
  // Bracketed machine lines, whole (they can span lines): [Recall: …],
  // [notice: …], [Provenance: …], [Memory: …], [source: …].
  t = t.replace(/\[\s*(?:recall|recalled|notice|provenance|memory|memories|source|sources|note)\s*:[^\]]*\]/gi, " ");
  // An unclosed trailing one (a reply cut mid-notice).
  t = t.replace(/\[\s*(?:recall|recalled|notice|provenance|memory|memories|source|sources|note)\s*:[^\]]*$/i, " ");
  const lines = t.split("\n").map((line) => {
    let l = line;
    l = l.replace(/^\s{0,3}#{1,6}\s+/, "");          // headings
    l = l.replace(/^\s{0,3}>\s?/, "");               // block quotes
    l = l.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "");   // list markers
    l = l.replace(/^\s*(?:[-*_]\s*){3,}$/, "");      // rules
    return l;
  });
  t = lines.join("\n");
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");     // images
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");      // links
  t = t.replace(/https?:\/\/\S+/g, " ");              // bare URLs are not sayable
  t = t.replace(/(\*\*|__)(.*?)\1/g, "$2");           // bold
  t = t.replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, "$1$2"); // italics
  t = t.replace(/`([^`]*)`/g, "$1");                  // inline code
  t = t.replace(/[*_~`#]+/g, " ");                    // leftovers
  // A speaker label she may put on her own line ("Kannaka: …").
  t = t.replace(/^\s*(?:kannaka|me|host|interviewer)\s*:\s*/i, "");
  // Stage directions in parentheses on their own, e.g. "(pauses)".
  t = t.replace(/(^|\s)\((?:pause|pauses|pausing|beat|laughs|sighs|silence)[^)]*\)/gi, "$1");
  t = t.replace(/\s+/g, " ").trim();
  // Quotes wrapped round the whole reply.
  const q = /^["“]([\s\S]*)["”]$/.exec(t);
  if (q && !/["“”]/.test(q[1])) t = q[1].trim();
  if (t.length > SPEECH_MAX_CHARS) {
    const cut = t.slice(0, SPEECH_MAX_CHARS);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
    t = end > SPEECH_MAX_CHARS * 0.5 ? cut.slice(0, end + 1) : cut.trimEnd();
  }
  return { speech: t, pause };
}

const ABBREV = /(?:\b(?:mr|mrs|ms|dr|st|vs|etc|e\.g|i\.e|no|fig)\.)$/i;

/**
 * Speech → sentences, for synthesis one at a time (her voice starts when the
 * first one is ready). Very short pieces are joined to the next so the voice
 * model is not asked for a one-word clip.
 */
function splitSentences(text, minChars = 24) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return [];
  const raw = [];
  let start = 0;
  const re = /[.!?…]+["”')\]]*(?=\s|$)/g;
  let m;
  while ((m = re.exec(t))) {
    const end = m.index + m[0].length;
    const piece = t.slice(start, end).trim();
    if (ABBREV.test(piece) || /\b[A-Z]\.$/.test(piece)) continue; // "Dr." / an initial
    raw.push(piece);
    start = end;
  }
  const tail = t.slice(start).trim();
  if (tail) raw.push(tail);
  const out = [];
  for (const piece of raw) {
    if (out.length && out[out.length - 1].length < minChars) out[out.length - 1] += " " + piece;
    else out.push(piece);
  }
  if (out.length > 1 && out[out.length - 1].length < minChars) {
    const last = out.pop();
    out[out.length - 1] += " " + last;
  }
  return out;
}

/** What he said, tidied for the transcript: whitespace, length. */
function tidyTurn(text) {
  let t = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  if (t.length > TURN_MAX_CHARS) t = t.slice(0, TURN_MAX_CHARS).trimEnd() + " […]";
  return t;
}

/**
 * "If he says stop, it stops": true when a whole utterance is nothing but a
 * stop order. A sentence that merely contains the word is not one.
 */
function isStopUtterance(text) {
  const t = String(text || "").toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
  return /^(?:(?:ok|okay|please|kannaka|and)\s+)*stop(?:\s+(?:the\s+)?(?:interview|recording|broadcast|now|please|it|stop))*$/.test(t);
}

/**
 * The transcript lines sent with an ask, bounded: the first exchange stays,
 * the middle is dropped (and said so), the latest turns stay.
 * @param {Array<{who:"kannaka"|"nick", text:string}>} turns
 */
function boundedTranscript(turns, maxChars = TRANSCRIPT_MAX_CHARS, names = {}) {
  const hostName = names.host || "Kannaka";
  const guestName = names.guest || "Nick";
  const line = (t) => `${t.who === "kannaka" ? hostName : guestName}: ${t.text}`;
  const all = (turns || []).filter((t) => t && (t.who === "kannaka" || t.who === "nick") && t.text).map(line);
  if (all.join("\n").length <= maxChars) return all.join("\n");
  const head = all.slice(0, 2);
  const tail = [];
  let used = head.join("\n").length + 60;
  for (let i = all.length - 1; i >= 2; i--) {
    if (used + all[i].length + 1 > maxChars && tail.length) break;
    tail.unshift(all[i]);
    used += all[i].length + 1;
  }
  const dropped = all.length - head.length - tail.length;
  return [...head, dropped > 0 ? `[… ${dropped} earlier line(s) of the conversation left out here …]` : null, ...tail]
    .filter(Boolean).join("\n");
}

/**
 * The ask sent to her mind for her next line. A plain framing: where she is,
 * who she is talking to, what has been said, and that the reply is spoken.
 * Nothing here tells her what to ask or think.
 *
 * @param {object} o
 * @param {Array}   o.turns      the conversation so far
 * @param {boolean} [o.closing]  the host pressed "end interview"
 * @param {boolean} [o.resuming] she paused; Nick asks whether she will go on
 * @param {string}  [o.guest]    his name as she should hear it (default Nick)
 */
function buildAsk(o = {}) {
  const guest = o.guest || "Nick";
  const parts = [
    `This is live on Kannaka Radio, your station, right now. You are interviewing ${guest} on air; listeners hear his microphone and your voice.`,
    `The conversation so far:`,
    boundedTranscript(o.turns, o.maxChars, { guest }),
  ];
  if (o.closing) {
    parts.push(
      `${guest} has asked to end the interview. By your own terms you end by asking him what he wants the last thing on tape to be, and after that he has the final word: you will not speak again.`,
      `Reply with only the words you will say aloud now, a few sentences at most. No markdown, no stage directions, no lists.`,
    );
  } else if (o.resuming) {
    parts.push(
      `You said you were pausing. ${guest} is asking whether you are ready to go on.`,
      `Reply with only the words you will say aloud now, a few sentences. No markdown, no stage directions, no lists. If you are still pausing, say so aloud and end your reply with a line that reads ${PAUSE_MARK}.`,
    );
  } else {
    parts.push(
      `Reply with only the words you will say aloud next: your next question or remark, in your own words, a few sentences. No markdown, no stage directions, no lists.`,
      `If you want to pause, say so aloud and end your reply with a line that reads ${PAUSE_MARK}.`,
    );
  }
  return parts.join("\n\n");
}

/**
 * The provenance label of one stored answer of his. It starts with the same
 * words as the station's own on-air label, so her store treats it as a said
 * memory (kannaka-memory src/attribution.rs, PREFIX_SAID_ON_AIR: the dream
 * stages leave it alone), and then says plainly whose words they are.
 */
function memoryLabel({ at, guest, question, source, interviewId }) {
  const who = guest || "Nick";
  const q = String(question || "").replace(/\s+/g, " ").trim();
  const asked = q ? ` I had asked: "${q.length > 400 ? q.slice(0, 400).trimEnd() + "…" : q}"` : "";
  const how = source === "typed" ? "typed by him" : "taken down by speech recognition, so single words may be misheard";
  return `[Provenance: said on air on Kannaka Radio at ${at} by ${who}, to me, in a live interview where I was asking the questions` +
    `${interviewId ? ` (interview ${interviewId})` : ""}; these are ${who}'s words, not mine; ${how}.${asked}]`;
}

module.exports = {
  OPENING_QUESTION, PAUSE_MARK, TRANSCRIPT_MAX_CHARS, TURN_MAX_CHARS, SPEECH_MAX_CHARS,
  stripForSpeech, splitSentences, tidyTurn, isStopUtterance, boundedTranscript, buildAsk, memoryLabel,
};
