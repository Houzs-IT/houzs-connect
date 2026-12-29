// The send-a-contact / new-chat picker lists nobody until enough is typed.
// Chinese names are often two characters, so two are enough there.

export const PICKER_HINT = { en: "Type at least 3 characters of a name or number.", zh: "请输入至少 3 个字符（中文姓名 2 个字）。" };

export function pickerTerm(query: string): string | null {
  // LIKE wildcards are stripped, and the length capped, before counting.
  const q = query.replace(/[%_\\]/g, "").trim().slice(0, 60);
  return q.length >= (/\p{Script=Han}/u.test(q) ? 2 : 3) ? q : null;
}
