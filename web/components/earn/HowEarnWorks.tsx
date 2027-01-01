"use client";

import { SETTLE_AFTER_SEC } from "@/lib/expiry";

import { EarnDialog, More } from "./EarnDialog";

export function HowEarnWorks({ onClose }: { onClose: () => void }) {
  return (
    <EarnDialog title="How Earn works" onClose={onClose}>
      <p>
        Pick a Bitcoin price and a Friday. You receive a premium today for agreeing to trade at that price if the
        condition is met at expiry.
      </p>
      <More title="Buy BTC lower · cash-secured put">
        Lock USDC. If BTC finishes below your target, you buy BTC at the target even if the market is much lower.
        Otherwise your USDC comes back.
      </More>
      <More title="Sell BTC higher · covered call">
        Lock BTC. If BTC finishes above your target, you sell BTC at the target and miss any further upside. Otherwise
        your BTC comes back. You still bear the risk of a falling BTC price.
      </More>
      <More title="Does touching the price count?">
        Only the price at expiry matters. A move during the week does not trigger the trade. At exactly your target, the
        collateral is returned.
      </More>
      <More title="Is the premium my profit?">
        The premium is paid once and stays yours in both cases. Compare the final value with simply holding USDC or BTC
        to see the difference: it can be a loss larger than the premium. Writ takes no fee; you pay network gas.
      </More>
      <More title="Where do the prices come from?">
        The board shows estimates from a volatility model. A maker&apos;s signed quote fixes the exact premium before you
        approve or sign anything.
      </More>
      <More title="How does it settle?">
        On the first verifiable Pyth BTC/USD price at or after 08:00 UTC on the expiry day. The keeper settles
        automatically; from {SETTLE_AFTER_SEC === 60 ? "a minute" : `${SETTLE_AFTER_SEC} seconds`} after expiry you can
        also settle it yourself in Portfolio. Until then your collateral stays locked: a position cannot be closed early.
      </More>
      <More title="Is this real money?">
        No. Earn runs on GIWA Sepolia, a test network, with test tokens that have no value. The contracts are unaudited.
      </More>
      <button type="button" className="earn-primary" onClick={onClose}>
        Back to Earn
      </button>
    </EarnDialog>
  );
}
