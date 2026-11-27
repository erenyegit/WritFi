/**
 * Reads a post id from a setting such as EARLY_FINAL_WAVE_POST: a bare id, or a
 * status link in the forms X hands out (x.com or twitter.com, www or mobile,
 * x.com/<account>/status/<id> or x.com/i/status/<id>, with ?s=… or a trailing
 * slash after it). It checks the text only, against pasting the wrong link: a
 * link whose path names an account other than `handle` gives null, and so does
 * anything that is not a status link. Nothing here asks X who wrote the post.
 * X opens a status link whatever account its path names, and a bare id or the
 * i/status form names none, so the post's author is never checked. It has no
 * imports, so the tests read it as it is.
 */
export function postIdFromSetting(raw: string, handle: string): string | null {
  const s = raw.trim();
  if (/^\d{1,25}$/.test(s)) return s;
  const m = s.match(
    /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:[/?#].*)?$/i,
  );
  if (!m) return null;
  const who = m[1].toLowerCase();
  return who === handle.toLowerCase() || who === "i" || who === "i/web" ? m[2] : null;
}
