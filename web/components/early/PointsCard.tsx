"use client";

import { useState } from "react";

import { EarnDialog } from "@/components/earn/EarnDialog";
import { Icon } from "@/components/earn/icons";
import { sourcesOf, waitingWp, type Source, type Step } from "@/lib/early/passView";
import { MAX_EXTRA_WP_PER_DAY } from "@/lib/early/tradePoints";
import type { Account } from "@/lib/early/types";

interface Props {
  account: Account;
  steps: Step[];
}

const fmt = (n: number) => `${n.toLocaleString("en-US")} WP`;

/** What a line does not say by its name. */
function noteOf(id: Source["id"]): string | null {
  if (id === "gifts") return "Points Writ gave directly, apart from tasks, friends and positions.";
  if (id === "positions")
    return `Your first option counts toward Tasks. This is what the positions counted after it brought, up to ${MAX_EXTRA_WP_PER_DAY} WP per UTC day.`;
  return null;
}

/** A bar of the pass's sources over a line for each, and the total. `explained` writes the notes out, inside the dialog. */
function Lines({ account, steps, explained = false, onAbout }: Props & { explained?: boolean; onAbout?: (s: Source) => void }) {
  const sources = sourcesOf(account, steps);
  const waiting = waitingWp(account);
  const sum = sources?.reduce((n, s) => n + s.wp, 0) ?? 0;
  return (
    <>
      {sources && sum > 0 && (
        <div className="pts-bar" aria-hidden="true">
          {sources
            .filter((s) => s.wp > 0)
            .map((s) => (
              <i key={s.id} className={`pts-from-${s.id}`} style={{ flexGrow: s.wp / sum }} />
            ))}
        </div>
      )}
      <dl className="pts-lines">
        {sources?.map((s) => {
          const note = noteOf(s.id);
          return (
            <div key={s.id}>
              <dt>
                <i className={`pts-from-${s.id}`} aria-hidden="true" />
                {s.label}
                {note && onAbout && (
                  <button type="button" className="pts-about" aria-label={`About ${s.label}`} onClick={() => onAbout(s)}>
                    <Icon name="info" small />
                  </button>
                )}
              </dt>
              <dd>{fmt(s.wp)}</dd>
              {note && explained && <dd className="pts-note">{note}</dd>}
            </div>
          );
        })}
        {waiting > 0 && (
          <div className="pts-quiet">
            <dt>Pending, not in your total</dt>
            <dd>{fmt(waiting)}</dd>
          </div>
        )}
        <div className="pts-sum">
          <dt>Total points</dt>
          <dd>{fmt(account.points)}</dd>
        </div>
      </dl>
    </>
  );
}

/** What the pass is made of, beside the page's tabs. */
export function PointsCard(props: Props) {
  const [about, setAbout] = useState<Source | null>(null);
  return (
    <section aria-labelledby="your-points">
      <h2 id="your-points">Your points</h2>
      <Lines {...props} onAbout={setAbout} />
      {about && (
        <EarnDialog title={about.label} onClose={() => setAbout(null)}>
          <p>{noteOf(about.id)}</p>
        </EarnDialog>
      )}
    </section>
  );
}

/** The same from the pass itself, where the lines are a scroll away. */
export const PointsDialog = ({ onClose, ...props }: Props & { onClose: () => void }) => (
  <EarnDialog title="Your points" onClose={onClose}>
    <Lines {...props} explained />
  </EarnDialog>
);
