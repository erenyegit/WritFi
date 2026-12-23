import type { QuestId } from "./quests";

/** What the signed-in person sees about themselves. */
export interface Account {
  /** Checksummed wallet. */
  address: string;
  /** Invite code; the link is /r/<code>. */
  code: string;
  points: number;
  /** Place on the board, 1 is first. Null when the account is held back for review. */
  rank: number | null;
  /** Everyone on the board. */
  total: number;
  referrals: {
    /** Qualified referrals: joined through the link and linked an X account old enough. */
    counted: number;
    /** Everyone who joined through the link. */
    joined: number;
    /** WP your referrals have earned you, base and Signal Bonuses together. */
    points: number;
    /** The latest qualified referrals with their breakdown, newest first. */
    recent: Signal[];
  };
  /** The linked X account's username, once Sign in with X has linked it. */
  x: string | null;
  done: QuestId[];
  /** Joined through someone's invite link. */
  invited: boolean;
  /** Opened the article step's article from the page, which shows the step's question. */
  articleOpened: boolean;
  /** WP from gifts the team gave, such as the beta's first wave (store.ts, giftPoints). */
  gifts: number;
  /** Positions on the desk counted for Writ Points (tradePoints.ts). */
  trades: {
    /** Positions counted, those past a day's limit included. */
    counted: number;
    /** WP beyond the first-position step: what each credited position after the first brought (tradePoints.ts). */
    extra: number;
  };
  /**
   * WP that are not on the pass yet: the first position's, until its UTC day has
   * been checked (wpPending.ts), and those of friends whose own are waiting. In
   * no balance and in no rank. Null when nothing waits.
   */
  pending: {
    /** The first position's; 0 when only friends' wait. */
    firstOption: number;
    /** When the first position's day ends (ISO); they are added some time after it. */
    after: string | null;
    friends: number;
    friendsPoints: number;
  } | null;
  /** This wallet's entry in the X contest (contest.ts), as sent; null before it sends one. */
  contest: { url: string; submittedAt: string } | null;
  /**
   * False when the pass shows its total alone (heldView.ts): the WP figures
   * above (referrals.points, trades.extra, gifts) are then 0, and the page
   * shows no breakdown of the total.
   */
  breakdown: boolean;
}

/** One qualified referral as its inviter sees it. */
export interface Signal {
  /** The friend's X username when they qualified. */
  username: string;
  base: number;
  audience: number;
  verified: number;
  total: number;
  /** Audience tier reached, like "100K+"; null under 500 followers. */
  tier: string | null;
  at: string;
}

export interface BoardRow {
  rank: number;
  /** Shortened, so the board never publishes a full address. */
  wallet: string;
  points: number;
  referrals: number;
}

export interface Board {
  total: number;
  top: BoardRow[];
}

/** One line of the private export the team picks early users from. */
export interface ExportRow {
  rank: number | null;
  address: string;
  x: string | null;
  xPost: string | null;
  points: number;
  referrals: number;
  invited: number;
  invitedBy: string | null;
  quests: string;
  joinedAt: string;
  hidden: boolean;
  /** The X profile snapshot taken when the account linked X. */
  xFollowers: number | null;
  xVerified: boolean | null;
  xCreatedAt: string | null;
  /** How this account's own referral was scored: qualified, pending, account_too_new, self_referral, or why it pays nothing. */
  referralStatus: string | null;
  /** WP this account earned from its referrals. */
  referralWp: number;
}
