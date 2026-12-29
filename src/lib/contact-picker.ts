// The send-a-contact / new-chat picker lists nobody until enough is typed.
// Chinese names are often two characters, so two are enough there.

export const PICKER_HINT = { en: "Type at least 3 characters of a name or number.", zh: "请输入至少 3 个字符（中文姓名 2 个字）。" };

/** Said when a whole number is typed that is someone else's customer. Names nobody. */
export const PICKER_NOT_MINE = {
  en: { colleague: "A colleague looks after this customer. Ask your supervisor for help.", unassigned: "This customer is not assigned to you yet. Ask your supervisor for help." },
  zh: { colleague: "这位客户由其他同事跟进。请找你的主管协助。", unassigned: "这位客户还没有分配给你。请找你的主管协助。" },
};

export function pickerTerm(query: string): string | null {
  // LIKE wildcards are stripped, and the length capped, before counting.
  const q = query.replace(/[%_\\]/g, "").trim().slice(0, 60);
  return q.length >= (/\p{Script=Han}/u.test(q) ? 2 : 3) ? q : null;
}
