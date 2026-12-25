/** Times as the terminal shows them, always UTC and saying so. */
const iso = (t: number) => new Date(t * 1000).toISOString();

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 25" of a time in seconds. */
export const fmtDay = (t: number) => `${MONTHS[new Date(t * 1000).getUTCMonth()]} ${new Date(t * 1000).getUTCDate()}`;
/** "08:00 UTC" */
export const fmtTime = (t: number) => `${iso(t).slice(11, 16)} UTC`;
/** "07:58:55 UTC", for a moment that is not on the minute. */
export const fmtSeconds = (t: number) => `${iso(t).slice(11, 19)} UTC`;
/** "Dec 25, 14:03:22 UTC", for a row that may be days old. */
export const fmtStamp = (t: number) => `${fmtDay(t)}, ${fmtSeconds(t)}`;
