"use client";

import { sourcesOf, waitingWp, type Step } from "@/lib/early/passView";
import type { Account } from "@/lib/early/types";

const fmt = (n: number) => `${n.toLocaleString("en-US")} WP`;

/** What the pass is made of: a bar of its sources over a line for each, and the total. */
export function PointsCard({ account, steps }: { account: Account; steps: Step[] }) {
  const sources = sourcesOf(account, steps);
  const waiting = waitingWp(account);
  const sum = sources?.reduce((n, s) => n + s.wp, 0) ?? 0;
  return (
    <section className="earn-sheet pts-box pts-sources" aria-labelledby="your-points">
      <h2 id="your-points">Your points</h2>
      {sources && sum > 0 && (
        <div className="pts-bar" aria-hidden="true">
          {sources
            .filter((s) => s.wp > 0)
            .map((s) => (
              <i key={s.id} className={`pts-from-${s.id}`} style={{ flexGrow: s.wp / sum }} />
            ))}
        </div>
      )}
      <dl>
        {sources?.map((s) => (
          <div key={s.id} className="pts-source">
            <dt>
              <i className={`pts-from-${s.id}`} aria-hidden="true" />
              {s.label}
            </dt>
            <dd>{fmt(s.wp)}</dd>
          </div>
        ))}
        {waiting > 0 && (
          <div className="pts-source pts-quiet">
            <dt>Pending, not in your total</dt>
            <dd>{fmt(waiting)}</dd>
          </div>
        )}
        <div className="pts-source pts-sum">
          <dt>Total points</dt>
          <dd>{fmt(account.points)}</dd>
        </div>
      </dl>
    </section>
  );
}
