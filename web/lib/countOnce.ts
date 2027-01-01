import type { CountName } from "./siteCounts";

const KEY = "writ-counted";
/** Already told on this page, whatever the storage says: a refusal is not tried again until the next page. */
const told = new Set<string>();

/**
 * Tells the site that this browser did `name` today, at most once a day (UTC).
 * Only the name is sent. The day it was last sent stays in this browser, and
 * a browser that keeps nothing counts once per page. Failing is silent: a
 * count is never worth a visitor's attention.
 */
export function countOnce(name: CountName): void {
  const day = new Date().toISOString().slice(0, 10);
  if (told.has(`${day} ${name}`)) return;
  told.add(`${day} ${name}`);
  const sent = (): Record<string, string> => {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
      return v && typeof v === "object" ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  if (sent()[name] === day) return;
  fetch("/api/count", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ names: [name] }), credentials: "omit", keepalive: true })
    .then((res) => {
      if (res.ok) localStorage.setItem(KEY, JSON.stringify({ ...sent(), [name]: day }));
    })
    .catch(() => {});
}
