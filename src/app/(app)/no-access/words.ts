export function noAccessWords(lang: "en" | "zh", name: string | null, adminOnly: boolean): { title: string; ask: string; back: string } {
  const zh = lang === "zh";
  const page = adminOnly ? (zh ? "角色、团队与权限" : "Roles, Team and Access") : name;
  return {
    title: zh ? `您不能打开${page ? `“${page}”` : "这个页面"}` : `You cannot open ${page ?? "this page"}`,
    ask: adminOnly ? (zh ? "这一页只给老板和管理员。请向他们询问。" : "Only owners and admins can open it. Ask one of them.") : zh ? "请向老板或管理员申请权限。" : "Ask an owner or admin to give you access.",
    back: zh ? "回到我的首页" : "Go to my home page",
  };
}
