// A failed request is read as a sentence: never a bare code, a status number or
// the browser's own network message.
import { DICTS } from "../src/lib/i18n/dict.ts";
import { failWords } from "../src/lib/failure-words.ts";

let n = 0;
const assert = (ok, what) => {
  if (!ok) throw new Error(`ASSERT FAILED: ${what}`);
  n++;
};

for (const lang of ["en", "zh"]) {
  const L = DICTS[lang].fail;
  for (const code of ["forbidden", "unauthorized", "not found", "Not found", "blocked", "no_channel", "not_sent", "missing"]) {
    const said = failWords(L, code);
    assert(said !== code && said !== L.general && !said.includes("{code}"), `${lang}: "${code}" has its own sentence (${said})`);
  }
  assert(failWords(L, "Failed to fetch") === L.offline, `${lang}: a dropped connection says so`);
  assert(failWords(L, "Request failed (500)") === L.unknown.replace("{code}", "500"), `${lang}: a status number becomes a sentence`);
  assert(failWords(L, "switch_locked") === L.unknown.replace("{code}", "switch_locked"), `${lang}: an unknown code says to tell IT, with the code`);
  assert(failWords(L, "") === L.general && failWords(L, undefined) === L.general, `${lang}: no reason given`);
  assert(failWords(L, "Write a reply or attach a file.") === "Write a reply or attach a file.", `${lang}: a sentence from the server passes through`);
}
console.log(`smoke-failure-words: ok (${n} assertions)`);
