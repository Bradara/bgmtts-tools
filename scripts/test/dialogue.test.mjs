import { test } from "node:test";
import assert from "node:assert/strict";
import { splitParagraph, tagParagraphs, splitChapters, isHeading, decodeText, tagOf } from "../dialogue.mjs";

const sp = (p) => splitParagraph(p).map((s) => `${s.kind[0]}:${s.text}`);

test("splitParagraph: narration, replicas and the author's words", () => {
  assert.deepEqual(sp("Беше късна есен."), ["n:Беше късна есен."]);
  assert.deepEqual(sp("— Здравей!"), ["s:Здравей!"]);
  assert.deepEqual(sp("— Здравей — каза тя. — Как си?"), ["s:Здравей", "n:каза тя.", "s:Как си?"]);
  assert.deepEqual(sp("– Добре. – Иван стана. – Да вървим."), ["s:Добре.", "n:Иван стана.", "s:Да вървим."]);
  assert.deepEqual(sp("- Да - отвърна той."), ["s:Да", "n:отвърна той."]);
  assert.deepEqual(sp("—Без интервал — рече старецът."), ["s:Без интервал", "n:рече старецът."]);
});

test("splitParagraph: a dash inside the replica stays in it", () => {
  assert.deepEqual(sp("— Аз — Иван? Не вярвам."), ["s:Аз — Иван? Не вярвам."]);
  assert.deepEqual(sp("— Аз — никога!"), ["s:Аз — никога!"]);
  assert.deepEqual(sp("— Аз — никога не бих! — Иван се отмести."), ["s:Аз — никога не бих!", "n:Иван се отмести."]);
  assert.deepEqual(sp("Морето — синьо и тихо — ни чакаше."), ["n:Морето — синьо и тихо — ни чакаше."]);
  assert.deepEqual(sp("— Чакай-чакай — каза той."), ["s:Чакай-чакай", "n:каза той."]);
});

test("tagParagraphs: tags, and dialogue voices taking turns", () => {
  assert.equal(tagOf("woman2"), "[жена2]");
  assert.deepEqual(tagParagraphs(["Тя почука.", "— Може ли? — попита тя.", "— Влизай."]),
    ["[мъж] Тя почука.", "[жена] Може ли? [мъж] попита тя.", "[жена] Влизай."]);
  assert.deepEqual(tagParagraphs(["— А.", "Пауза.", "— Б.", "— В."], { narrator: "woman3", dialogue: ["жена", "мъж2"] }),
    ["[жена] А.", "[жена3] Пауза.", "[мъж2] Б.", "[жена] В."]);
});

test("chapter headings", () => {
  for (const h of ["Глава 3", "ГЛАВА ПЪРВА", "Глава трета: Завръщане", "Част II", "Втора част", "XII", "7.", "Пролог",
    "[мъж] Епилог"]) assert.ok(isHeading(h), h);
  for (const h of ["Глава на семейството беше баща ми.", "Частта беше малка.", "1999 г.", "Иван"]) assert.ok(!isHeading(h), h);
});

test("splitChapters", () => {
  const book = "Заглавие\r\nАвтор\r\n\r\nГлава 1\r\n\tТекст едно.\r\n\r\nГлава 2\r\n\tТекст две.\r\n\r\n\tИнформация за текста\r\n$id = 1";
  const ch = splitChapters(book);
  assert.deepEqual(ch.map((c) => [c.title, c.paragraphs]), [
    ["Начало", ["Заглавие", "Автор"]], ["Глава 1", ["Глава 1", "Текст едно."]], ["Глава 2", ["Глава 2", "Текст две."]]]);
  assert.equal(splitChapters(book, { one: true }).length, 1);
  assert.equal(splitChapters(book, { re: /^Автор$/iu }).length, 2);
});

test("decodeText: UTF-8 and Windows-1251", () => {
  assert.equal(decodeText(new TextEncoder().encode("Здравей")), "Здравей");
  assert.equal(decodeText(new Uint8Array([0xc7, 0xe4, 0xf0, 0xe0, 0xe2, 0xe5, 0xe9])), "Здравей");
});
