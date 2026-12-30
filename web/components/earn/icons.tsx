/** The Earn page's line icons, drawn on a 24px grid in currentColor. */
const PATHS = {
  moon: <path d="M20.9 14A9 9 0 0 1 10 3.1 9 9 0 1 0 20.9 14Z" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
    </>
  ),
  chevron: <path d="m6 9 6 6 6-6" />,
  close: <path d="m6 6 12 12M6 18 18 6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2.25" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5m0-9v.4" />
    </>
  ),
  book: <path d="M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14" />,
  reset: <path d="M4 11a8 8 0 1 1 2 7M4 5v6h6" />,
  tick: <path d="m5 12 5 5L19 7" strokeWidth="2.6" />,
  wallet: <path d="M18 8V4H5a2 2 0 0 0 0 4h15v12H5a2 2 0 0 1-2-2V6m18 6h-5a2 2 0 0 0 0 4h5z" />,
  menu: <path d="M3 6h18M3 12h18M3 18h18" />,
  arrow: <path d="M4 12h15m-6-6 6 6-6 6" />,
  paper: <path d="M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21zM9 8h6M9 12h4" />,
  save: <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />,
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m16.5 16.5 4 4" />
    </>
  ),
  drop: <path d="M12 3s6.5 6.6 6.5 11.2a6.5 6.5 0 0 1-13 0C5.5 9.6 12 3 12 3Z" />,
};

export function Icon({ name, small = false }: { name: keyof typeof PATHS; small?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={small ? "earn-i earn-i-s" : "earn-i"} aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

export function BtcCoin() {
  return (
    <svg viewBox="0 0 32 32" className="earn-i earn-coin" aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#f7931a" stroke="none" />
      <path
        fill="white"
        stroke="none"
        d="M23.19 14.02c.32-2.13-1.31-3.28-3.54-4.04l.72-2.89-1.76-.44-.7 2.81c-.46-.11-.94-.22-1.4-.33l.7-2.83-1.76-.44-.72 2.89-3.53-.87-.47 1.89 1.28.32c.71.18.84.65.82 1.03l-1.98 7.94c-.09.21-.3.53-.8.41l-1.28-.32-.88 2.03 3.52.89-.73 2.92 1.76.44.72-2.89c.48.13.95.25 1.4.36l-.72 2.88 1.77.44.72-2.92c3 .57 5.26.34 6.21-2.38.76-2.19-.04-3.46-1.62-4.28 1.15-.27 2.02-1.02 2.27-2.62zm-4.05 5.7c-.54 2.19-4.23 1.01-5.42.72l.97-3.89c1.19.3 5.02.89 4.45 3.17zm.55-5.74c-.5 1.99-3.57.98-4.57.73l.88-3.52c1 .25 4.21.72 3.69 2.79z"
      />
    </svg>
  );
}

/** The shape of each side's result against the final BTC price. */
export function PlotMark({ isPut }: { isPut: boolean }) {
  return (
    <svg viewBox="0 0 58 42" className="earn-i earn-plotmark" aria-hidden="true">
      {isPut ? (
        <>
          <path d="M3 6 25 28 54 28V39H3Z" fill="currentColor" opacity=".075" stroke="none" />
          <path d="M3 28H55" strokeDasharray="2 4" opacity=".6" />
          <path d="M3 6 25 28H54" strokeWidth="2.6" />
          <circle cx="25" cy="28" r="3.6" fill="var(--surface)" strokeWidth="2.3" />
        </>
      ) : (
        <>
          <path d="M3 32 30 6 54 6V39H3Z" fill="currentColor" opacity=".075" stroke="none" />
          <path d="M3 6H54" strokeDasharray="2 4" opacity=".6" />
          <path d="M3 32 30 6H54" strokeWidth="2.6" />
          <circle cx="30" cy="6" r="3.6" fill="var(--surface)" strokeWidth="2.3" />
        </>
      )}
    </svg>
  );
}

const WAVES = Array.from({ length: 31 }, (_, i) => {
  const t = i / 30;
  return `M-6 ${119 + 42 * t} C83 ${87 - 26 * t} 130 ${225 - 92 * t} 177 ${124 - 90 * t} S238 ${18 + 102 * t} 267 ${27 + 108 * t}`;
}).join("");

/** The engraved lines behind the premium. */
export function Engraving() {
  return (
    <svg preserveAspectRatio="none" viewBox="0 0 242 152" className="earn-i earn-wave" aria-hidden="true">
      <path d={WAVES} />
    </svg>
  );
}
