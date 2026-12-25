/** API 位址的 origin（給 <link rel="preconnect"> 用）；沒設或不是合法的 http(s) 網址 → null。 */
export function apiOriginOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}
