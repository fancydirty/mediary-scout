/** Show only two characters at either end, including on numeric accounts. */
export function maskProviderUid(uid: string): string {
  const account = Array.from((uid ?? "").trim().split("@", 1)[0] ?? "");
  if (!account.length) return "";
  if (account.length < 5) return "•••";
  return account.slice(0, 2).join("") + "•••" + account.slice(-2).join("");
}
