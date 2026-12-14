import { confirmAnnouncement, confirmArticle, confirmFridayReply, confirmLike, type LikeSource } from "./store";
import type { XAuth } from "./session";

/** A step check that reads X: which step, for which wallet, with what the person sent along. */
export type XCheck = Required<Pick<XAuth, "address" | "check">> & Pick<XAuth, "answer" | "step" | "reply">;

/**
 * Runs a step check, with the wallet's kept X sign-in (from the connect route)
 * or a fresh one (back at the callback). Returns the page's ?x= outcome, or
 * "needx" when the kept sign-in cannot be used and X must be signed in to.
 */
export function runXCheck(c: XCheck, source: LikeSource): Promise<string> {
  switch (c.check) {
    case "like":
      return confirmLike(c.address, source);
    case "article":
      return confirmArticle(c.address, c.answer, source);
    case "announce":
      return confirmAnnouncement(c.address, c.step ?? "beta_announcement", source);
    case "reply":
      return c.reply ? confirmFridayReply(c.address, c.reply, source) : Promise.resolve("replybad");
  }
}
