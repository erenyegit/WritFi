"use client";

import { Detail, EarnDialog, Note } from "@/components/earn/EarnDialog";
import {
  AUDIENCE_TIERS,
  MIN_X_ACCOUNT_DAYS,
  REFERRAL_BASE_LIMIT,
  REFERRAL_BASE_WP,
  VERIFIED_BONUS_WP,
} from "@/lib/early/quests";

const fmt = (n: number) => n.toLocaleString("en-US");

/** Every line a referral can pay, in the order the tiers climb. */
const ROWS: [string, number][] = [
  ["Qualified referral*", REFERRAL_BASE_WP],
  ...[...AUDIENCE_TIERS].reverse().map((t): [string, number] => [`${t.label} followers`, t.wp]),
  ["Verified X account", VERIFIED_BONUS_WP],
];

/** What a referral pays, tier by tier. */
export function SignalModal({ onClose }: { onClose: () => void }) {
  return (
    <EarnDialog title="How Signal Bonuses work" onClose={onClose}>
      <p>Better-established X accounts carry more signal.</p>
      {ROWS.map(([label, wp]) => (
        <Detail key={label} label={label}>
          +{fmt(wp)} WP
        </Detail>
      ))}
      <Note>
        * Base referral WP applies to your first {REFERRAL_BASE_LIMIT} qualified referrals. Signal Bonuses have no
        referral limit.
      </Note>
      <Note>
        Signal Bonuses are calculated from the X profile snapshot captured when the referral qualifies and may be subject
        to authenticity checks. X accounts less than {MIN_X_ACCOUNT_DAYS} days old do not qualify for referral rewards.
      </Note>
    </EarnDialog>
  );
}
