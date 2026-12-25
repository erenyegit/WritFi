import { X_HANDLE } from "@/lib/site";

/**
 * Early access: the steps that earn Writ Points. Shared by the page and the
 * API, so the number on a card is always the number that gets credited.
 */
export type QuestId =
  | "waitlist"
  | "follow_x"
  | "post_x"
  | "like_x"
  | "repost_x"
  | "read_options_rewritten"
  | "beta_announcement"
  | "final_wave"
  | "explain_option"
  | "friday_settlement"
  | "december_settlements"
  | "testnet";

/** Where a step is done: on Writ itself, on X, or on the desk on GIWA Sepolia. The board lists the steps in these groups. */
export type QuestGroup = "start" | "social" | "onchain";

export const QUEST_GROUPS: readonly { id: QuestGroup; title: string; where: string }[] = [
  { id: "start", title: "Start", where: "Writ" },
  { id: "social", title: "Social", where: "X" },
  { id: "onchain", title: "On-chain", where: "GIWA Sepolia" },
];

export interface Quest {
  id: QuestId;
  group: QuestGroup;
  title: string;
  body: string;
  points: number;
  /** Marked New on its card until it is done. */
  isNew?: boolean;
  /** A contest's prizes, shown in place of points: it credits nothing itself (contest.ts). */
  prize?: string;
}

export const QUESTS: readonly Quest[] = [
  {
    id: "waitlist",
    group: "start",
    title: "Join Early Access",
    body: "Sign in with your wallet and enter the board.",
    points: 100,
  },
  {
    id: "follow_x",
    group: "social",
    title: "Follow us on X",
    body: `Follow @${X_HANDLE} for product updates and launch news.`,
    points: 100,
  },
  {
    id: "post_x",
    group: "social",
    title: "Post about us on X",
    body: "Share your invite link with your followers, then paste the link to your post.",
    points: 100,
  },
  {
    id: "like_x",
    group: "social",
    title: "Like our post on X",
    body: "Like our early access announcement.",
    points: 100,
  },
  {
    id: "repost_x",
    group: "social",
    title: "Repost our post on X",
    body: "Repost our early access announcement to your followers.",
    points: 100,
  },
  {
    id: "read_options_rewritten",
    group: "social",
    title: "Read Options, Rewritten",
    body: "Read our new article, like it on X, and answer one question.",
    points: 200,
    isNew: true,
  },
  {
    id: "beta_announcement",
    group: "social",
    title: "The First 50 Are In",
    body: "The first beta wave is live on GIWA Sepolia. Like, repost and reply to our announcement on X.",
    points: 50,
    isNew: true,
  },
  {
    id: "final_wave",
    group: "social",
    title: "The Final 200 Are In",
    body: "200 more from the leaderboard are in: our last early wave before public launch. Like, repost and reply to our announcement on X.",
    points: 50,
    isNew: true,
  },
  {
    id: "explain_option",
    group: "social",
    title: "Explain a BTC option to a friend",
    body: "Quote our challenge post on X with your own explanation and your invite link, then send us the link to your quote post.",
    points: 0,
    isNew: true,
    prize: "Top 10 earn WP · Top 5 also share 300 USDC",
  },
  {
    id: "friday_settlement",
    group: "social",
    title: "Friday settlement on X",
    body: "Like the post and reply on X. If you had a position, tell us how it settled. If you didn't, tell us what you'd like to know about Writ Earn. Screenshots are optional.",
    points: 50,
    isNew: true,
  },
  {
    id: "december_settlements",
    group: "social",
    title: "December settlements on X",
    body: "Every BTC option expiring on December 11 and December 18 has settled on Writ Earn. Like our post on X.",
    points: 50,
    isNew: true,
  },
  {
    id: "testnet",
    group: "onchain",
    title: "Write your first option",
    body: "Open a position on the GIWA Sepolia desk with free test funds.",
    points: 200,
  },
];

/**
 * Bring the Signal: what a qualified referral pays the inviter. A friend
 * qualifies once they have joined through the link with a wallet and linked an
 * X account at least MIN_X_ACCOUNT_DAYS old. The inviter's first
 * REFERRAL_BASE_LIMIT qualified referrals pay REFERRAL_BASE_WP each; the Signal
 * Bonuses (audience tier and verified account) are paid on every one, with no
 * limit. Scored once, from the X profile snapshot taken when the friend links X.
 */
export const REFERRAL_BASE_WP = 120;
export const REFERRAL_BASE_LIMIT = 10;
export const MIN_X_ACCOUNT_DAYS = 30;
export const VERIFIED_BONUS_WP = 75;

/** Audience Signal Bonus by followers. Only the highest tier reached applies. */
export const AUDIENCE_TIERS = [
  { min: 1_000_000, wp: 5000, label: "1M+" },
  { min: 500_000, wp: 3000, label: "500K+" },
  { min: 100_000, wp: 1500, label: "100K+" },
  { min: 25_000, wp: 750, label: "25K+" },
  { min: 10_000, wp: 350, label: "10K+" },
  { min: 2_500, wp: 150, label: "2.5K+" },
  { min: 500, wp: 50, label: "500+" },
] as const;

export const audienceTier = (followers: number) => AUDIENCE_TIERS.find((t) => followers >= t.min) ?? null;

/** The most one referral can carry in Signal Bonuses: the top audience tier, verified. */
export const MAX_SIGNAL_WP = AUDIENCE_TIERS[0].wp + VERIFIED_BONUS_WP;

export const questById = (id: string) => QUESTS.find((q) => q.id === id);

/** The steps checked against the linked X account: once one is credited, that link is fixed. */
export const X_STEPS: readonly QuestId[] = [
  "follow_x",
  "post_x",
  "like_x",
  "repost_x",
  "read_options_rewritten",
  "beta_announcement",
  "final_wave",
  "friday_settlement",
  "december_settlements",
];

/**
 * The steps that ask for a like, a repost and a direct reply on one of our
 * posts on X, all three checked in one go (confirmAnnouncement), each on a different post.
 */
export const ANNOUNCEMENT_STEPS = ["beta_announcement", "final_wave"] as const satisfies readonly QuestId[];
export type AnnouncementId = (typeof ANNOUNCEMENT_STEPS)[number];
export const isAnnouncementId = (id: unknown): id is AnnouncementId => ANNOUNCEMENT_STEPS.some((s) => s === id);

/**
 * What a Sign in with X is for when it reads a like instead of linking an
 * account: the like step, the article step, an announcement step, the Friday
 * settlement step (like and reply), or the December settlements step (like only).
 */
export const X_CHECKS = ["like", "article", "announce", "reply", "settled"] as const;
export type XCheck = (typeof X_CHECKS)[number];
export const isXCheck = (v: unknown): v is XCheck => X_CHECKS.some((c) => c === v);

/**
 * The article step's question. Its answer is checked on the server and kept
 * there, out of the page.
 */
export const ARTICLE_QUESTION = {
  text: "What is Writ designed around?",
  options: [
    { id: "a", text: "Leveraged perpetual trading" },
    { id: "b", text: "Fully collateralized on-chain options" },
    { id: "c", text: "Passive lending pools" },
    { id: "d", text: "Spot token swaps" },
  ],
} as const;

/** Which of the gated steps can be done right now; the others are listed but closed. */
export interface OpenSteps {
  /** The desk's maker is funded for the testnet round. */
  testnet: boolean;
  /** The first position's WP wait for the end of its UTC day before they are added (wpPending.ts). */
  firstOptionWaits: boolean;
  /** The site can check follows of @Writ_Fi on X. */
  follow: boolean;
  /** The site can look posts up on X, which also finds reposts. */
  post: boolean;
  /** X accounts can be linked with Sign in with X, which also reads the person's likes. */
  connect: boolean;
  /**
   * The final wave's announcement on X, once the server has its link
   * (EARLY_FINAL_WAVE_POST). Until then its step is not listed (listedQuests) and cannot be done.
   */
  finalWavePost: string | null;
  /**
   * The Friday settlement post on X, once the server has its link
   * (EARLY_FRIDAY_SETTLEMENT_POST). Until then its step is not listed and cannot be done.
   */
  fridayPost: string | null;
  /**
   * The December settlements post on X, once the server has its link
   * (EARLY_DECEMBER_SETTLEMENTS_POST). Until then its step is not listed and cannot be done.
   */
  settledPost: string | null;
  /** The X contest, once its challenge post is set in /early/admin; null until then. */
  contest: { post: string; closesAt: string | null; open: boolean } | null;
}

/**
 * The steps the pass lists. The final wave's step waits, unlisted, until the
 * server has its post (EARLY_FINAL_WAVE_POST), and the X contest until its
 * challenge post is set in /early/admin, so neither shows before its post does;
 * a wallet that has one done keeps it listed.
 */
export function listedQuests(open: OpenSteps, done: readonly string[]): readonly Quest[] {
  return QUESTS.filter((q) => {
    if (done.includes(q.id)) return true;
    if (q.id === "final_wave") return !!open.finalWavePost;
    if (q.id === "friday_settlement") return !!open.fridayPost;
    if (q.id === "december_settlements") return !!open.settledPost;
    // The contest shows once its challenge post is set, and stays (closed) after it closes.
    if (q.id === "explain_option") return !!open.contest;
    return true;
  });
}

export function isStepOpen(id: QuestId, open: OpenSteps) {
  if (id === "testnet") return open.testnet;
  if (id === "follow_x") return open.follow;
  if (id === "post_x" || id === "repost_x") return open.post;
  if (id === "like_x" || id === "read_options_rewritten") return open.connect;
  // The like is read by signing in to X; the repost and the reply are found with the site's own X keys.
  if (id === "beta_announcement") return open.connect && open.post;
  if (id === "final_wave") return open.connect && open.post && !!open.finalWavePost;
  // The like is read by signing in to X; the reply, from its pasted link, with the site's own X keys.
  if (id === "friday_settlement") return open.connect && open.post && !!open.fridayPost;
  // Only a like, read by signing in to X: nothing is searched with the site's own X keys.
  if (id === "december_settlements") return open.connect && !!open.settledPost;
  // An entry needs a linked X account; nothing is read from X.
  if (id === "explain_option") return open.connect && !!open.contest?.open;
  return true;
}

/**
 * The contest closed without this wallet's entry. It stays listed, but nobody can
 * do it any more, so it counts neither as a step to come nor in the steps' total.
 */
export const missedContest = (id: QuestId, open: OpenSteps, done: readonly string[]) =>
  id === "explain_option" && !!open.contest && !open.contest.open && !done.includes(id);

/**
 * Invite codes: six characters from an alphabet without look-alikes (no 0/O,
 * no 1/I/L), so a code read off a screen or typed by hand survives.
 */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const isCode = (s: string) => /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/.test(s);

/**
 * Text for the X post. The invite link is how the post is matched to its
 * author's account; it is shown on the bare domain, which forwards to www.
 */
export function postText(inviteUrl: string) {
  return (
    `I just joined early access for @${X_HANDLE}.\n\n` +
    `Writ is building fully collateralized on-chain options on GIWA, with premiums paid upfront and clear defined outcomes.\n\n` +
    inviteUrl.replace("://www.", "://")
  );
}
