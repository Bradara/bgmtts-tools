// Rule-based voice tags for books: the narrator reads the narration, other voices read the direct speech.
//
// Bulgarian books mark direct speech with a dash at the start of the paragraph, and the author's words with dashes
// inside it:
//     — Здравей — каза тя. — Как си?
// gives
//     [жена] Здравей [мъж] каза тя. [жена] Как си?
// Several dialogue voices take turns paragraph by paragraph (a guess for two people talking).
import { voiceName } from "../core/engine.js";

const TAG = { woman: "жена", man: "мъж", woman2: "жена2", man2: "мъж2", woman3: "жена3" };
/** The tag the engine reads for a voice: "woman2" -> "[жена2]". */
export const tagOf = (voice) => `[${TAG[voiceName(voice)]}]`;

const LEAD = /^[—–-]\s*/u;          // a replica starts the paragraph
const SEP = /\s+[—–-]\s+/u;         // a dash between a replica and the author's words
const LOWER = /^[\p{Ll}]/u;
const SENTENCE_END = /[.!?…]["“”»]?$/u;
const EXCLAIM_END = /[!?]["“”»]?$/u;

/** One paragraph -> [{kind: "speech" | "narration", text}].
 *  A piece after a dash is the author's words when it starts with a small letter ("— Да — каза тя.") or when the
 *  replica before it ended a sentence ("— Да. — Иван стана."). Otherwise the dash is a pause inside the replica
 *  ("— Аз — Иван?"), and so is a piece in small letters that ends with ! or ? ("— Аз — никога!"). */
export function splitParagraph(paragraph) {
  const p = paragraph.trim();
  if (!LEAD.test(p)) return p ? [{ kind: "narration", text: p }] : [];
  const pieces = p.replace(LEAD, "").split(SEP);
  const out = [{ kind: "speech", text: pieces[0] }];
  for (let i = 1; i < pieces.length; i++) {
    const piece = pieces[i];
    const prev = out[out.length - 1];
    if (prev.kind === "narration") { out.push({ kind: "speech", text: piece }); continue; }
    // the author's words seldom end with ! or ?: such a piece in small letters goes on with the replica
    const author = (LOWER.test(piece) || SENTENCE_END.test(prev.text)) && !(LOWER.test(piece) && EXCLAIM_END.test(piece));
    if (author) out.push({ kind: "narration", text: piece });
    else prev.text += ` — ${piece}`;
  }
  return out.filter((s) => s.text.trim());
}

/**
 * Paragraphs -> their parts with voices: [[{voice, text}]], one array per paragraph (next parts with the same voice
 * are joined).
 * @param {string[]} paragraphs
 * @param {object} o
 * @param {string} [o.narrator="man"]       voice of the narration
 * @param {string[]} [o.dialogue=["woman"]] voices of the direct speech, taking turns paragraph by paragraph
 */
export function voiceParagraphs(paragraphs, { narrator = "man", dialogue = ["woman"] } = {}) {
  const nar = voiceName(narrator);
  const dia = dialogue.map(voiceName);
  let turn = 0;
  return paragraphs.map((para) => {
    const parts = splitParagraph(para);
    const speech = dia[turn % dia.length];
    if (parts.some((s) => s.kind === "speech")) turn++;
    const out = [];
    for (const s of parts) {
      const voice = s.kind === "speech" ? speech : nar;
      if (out.length && out[out.length - 1].voice === voice) out[out.length - 1].text += ` ${s.text}`;
      else out.push({ voice, text: s.text });
    }
    return out;
  });
}

/** [{voice, text}] -> "[жена] Здравей [мъж] каза тя." */
export const joinTagged = (parts) => parts.map((s) => `${tagOf(s.voice)} ${s.text}`).join(" ");

/** Paragraphs -> tagged paragraphs, e.g. "[жена] Здравей [мъж] каза тя." (options as in voiceParagraphs) */
export function tagParagraphs(paragraphs, opts) {
  return voiceParagraphs(paragraphs, opts).filter((p) => p.length).map(joinTagged);
}

const ORD = "(?:първ|втор|трет|четвърт|пет|шест|седм|осм|девет|десет|единадесет|дванадесет|тринадесет|четиринадесет|" +
  "петнадесет|шестнадесет|седемнадесет|осемнадесет|деветнадесет|двадесет)[аио]?";
const END = "(?=$|[^\\p{L}])";
const HEADING = new RegExp(`^(?:(?:глава|част|книга)\\s+(?:\\d{1,3}|[IVXLC]+|${ORD})${END}` +
  `|(?:пролог|епилог|послеслов|предговор)${END}|(?:[IVXLC]+|\\d{1,3})\\.?$|${ORD}\\s+(?:глава|част|книга)${END})`, "iu");
const TAGS = /^(?:\s*\[[^\]\n]{1,12}\]\s*)+/u;
// chitanka.info appends the book's data after the text
const FOOTER = /^\s*(?:\$id\s*=|Информация за текста\s*$|Свалено от „Моята библиотека“)/mu;

/** Is this line a chapter heading? ("Глава 3", "ПЪРВА ЧАСТ", "XII", "7.", "Пролог"; voice tags before it are ignored) */
export function isHeading(line, re = HEADING) {
  const s = line.replace(TAGS, "").trim();
  return s.length > 0 && s.length <= 80 && re.test(s);
}

/** Book text -> [{title, paragraphs, lines, heading}]: one entry per chapter (the heading is its first paragraph);
 *  text before the first heading is its own entry ("Начало"). `lines` are the paragraphs' line numbers (from 0) in the
 *  text. `re` overrides the heading pattern; `one` keeps the book whole. */
export function splitChapters(text, { re = HEADING, one = false } = {}) {
  const foot = text.search(FOOTER);
  const body = foot > 0 ? text.slice(0, foot) : text;
  const all = body.split(/\r?\n/).map((l, n) => ({ p: l.trim(), n })).filter((x) => x.p);
  if (one) return [{ title: "", paragraphs: all.map((x) => x.p), lines: all.map((x) => x.n), heading: false }];
  const out = [];
  for (const { p, n } of all) {
    if (isHeading(p, re)) out.push({ title: p.replace(TAGS, "").trim(), paragraphs: [p], lines: [n], heading: true });
    else if (out.length) { out[out.length - 1].paragraphs.push(p); out[out.length - 1].lines.push(n); }
    else out.push({ title: "Начало", paragraphs: [p], lines: [n], heading: false });
  }
  return out;
}

/** Bytes of a text file: UTF-8, or Windows-1251 (older Bulgarian .txt files) when they are not valid UTF-8. */
export function decodeText(bytes) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch {
    return new TextDecoder("windows-1251").decode(bytes);
  }
}
