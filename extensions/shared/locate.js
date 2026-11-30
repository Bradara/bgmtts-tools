// Where in the source text is the sentence being spoken? The engine changes the text on its way (stress marks,
// numbers to words, other Cyrillic letters), so match on letters and digits only, lower case, without
// diacritics, searching forward from the previous position.

const KEEP = /[\p{L}\p{N}]/u;
const fold = (c) => c.normalize("NFD")[0].toLowerCase()[0];

/** text -> {norm, map}: norm[i] is a folded letter/digit, map[i] its index in `text`. */
export function foldIndex(text) {
  const norm = [];
  const map = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (KEEP.test(c)) { norm.push(fold(c)); map.push(i); }
  }
  return { norm: norm.join(""), map };
}

const foldStr = (s) => { let o = ""; for (const c of s) if (KEEP.test(c)) o += fold(c); return o; };

/** A tracker over `text` that starts at character `from`. next(sentence) -> index in `text` or null. */
export function createLocator(text, from = 0) {
  let idx = null;
  let cursor = -1; // folded index
  const ensure = () => {
    if (idx) return;
    idx = foldIndex(text);
    cursor = 0;
    while (cursor < idx.map.length && idx.map[cursor] < from) cursor++;
  };
  return {
    next(sentence) {
      ensure();
      const s = foldStr(sentence || "");
      if (!s) return null;
      const W = 8;
      const limit = cursor + s.length * 3 + 3000;
      // short pieces along the sentence: numbers and abbreviations are spelled out by the engine, the words
      // between them survive. The earliest piece found in the text wins.
      let best = null;
      const step = s.length <= W ? 1 : Math.max(3, Math.floor((s.length - W) / 12));
      for (let k = 0; k <= Math.max(0, s.length - W); k += step) {
        const w = s.slice(k, k + W);
        const p = idx.norm.indexOf(w, cursor);
        if (p < 0 || p > limit) continue;
        if (!best || p < best.p) best = { p, k, len: w.length };
        if (k === 0) break; // the start itself
      }
      if (!best) return null;
      // the start of the sentence when its beginning matched, else the matched piece: in the same sentence
      cursor = Math.min(idx.map.length, best.p + best.len);
      return idx.map[best.p];
    },
  };
}

// a dot after these is not a sentence end (the engine writes them out: "4000 г. пр. Хр.", "ул. Раковски")
const ABBR_END = /(?:^|[^\p{L}])(?:г|год|гр|пр|сл|хр|х|в|вв|ул|бул|пл|проф|доц|акад|ген|св|с|ок|вж|стр|чл|ал|напр|др|им|изд|срв|мин|макс|бел|ред|изп|вр|гл|ас|ст|лв|млн|млрд|хил|кв|км|ч|сек|тел|бр|вкл|нар|сп)\.\s*$/iu;
const INITIAL = /(?:^|\s)\p{Lu}\.\s*$/u; // "Х.", "Й. Йовков"

/** Display units: every non-empty line, cut at sentence ends (as the engine cuts blocks), but not after an
 *  abbreviation or an initial, nor before a lower-case word. [{start, end, para}] */
export function units(text) {
  const out = [];
  let para = 0;
  let off = 0;
  for (const line of text.split("\n")) {
    if (line.trim()) {
      let open = null;
      for (const m of line.matchAll(/.*?(?:[.!?…]+["»“”)]?(?=\s|$)|$)\s*/gsu)) {
        if (!m[0].trim()) continue;
        const start = off + m.index;
        const end = start + m[0].length;
        if (open && (ABBR_END.test(open.text) || INITIAL.test(open.text) || /^[\p{Ll}\d]/u.test(m[0]))) {
          open.end = end;
          open.text += m[0];
          continue;
        }
        open = { start, end, para, text: m[0] };
        out.push(open);
      }
      for (const u of out) delete u.text;
      para++;
    }
    off += line.length + 1;
  }
  return out;
}
