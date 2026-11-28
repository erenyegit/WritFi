// The maker's room and the open-position cap, as every wallet in this process
// shares them.
//
// Each tick's chain read is the base: the maker's free USDC and BTC, and the
// positions the bots hold, at one block. Whatever a wallet has committed since,
// and the chain does not show yet (a quote it is about to write, a transaction
// not mined, a position mined after that read), is held here and counted
// against both. A wallet takes its share before it asks for a quote, in one
// synchronous step, so wallets acting at the same time never both take the last
// of it. The share goes back when the write does not happen; it is dropped once
// a chain read at or after its block shows it. Real users' positions show in
// the next read; the server's own floors (BETA_FLOOR_USDC, BETA_FLOOR_BTC) stay
// the hard limit underneath.

const usdcUnits = (n) => BigInt(Math.round(n * 1e6));
const btcUnits = (n) => BigInt(Math.round(n * 1e8));
const show = (v, decimals) =>
  (Number(v) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: decimals === 6 ? 2 : 4 });

export function createCapacity({ reserveUsdc, reserveBtc, maxOpen }) {
  const floorUsdc = usdcUnits(reserveUsdc);
  const floorBtc = btcUnits(reserveBtc);
  let view = null;
  /** id -> { wallet, usdc, btc, minedAt }: committed, and not in the last read yet. */
  const held = new Map();
  let seq = 0;

  const sum = () => {
    let usdc = 0n;
    let btc = 0n;
    for (const h of held.values()) {
      usdc += h.usdc;
      btc += h.btc;
    }
    return { usdc, btc, count: held.size };
  };
  const add = (wallet, need, minedAt = null) => {
    const id = ++seq;
    held.set(id, { wallet: wallet.toLowerCase(), usdc: BigInt(need.usdc), btc: BigInt(need.btc), minedAt });
    return id;
  };

  return {
    /** A chain read: the maker's free balances and the bots' open positions, all at `block`. */
    observe({ block, usdcFree, btcFree, open }) {
      view = { block: BigInt(block), usdcFree: BigInt(usdcFree), btcFree: BigInt(btcFree), open };
      for (const [id, h] of held) if (h.minedAt !== null && h.minedAt <= view.block) held.delete(id);
    },

    /** Room for one more position needing `need` ({ usdc, btc } in token units), or why not. */
    take(wallet, need) {
      if (!view) return { ok: false, why: "the maker's book has not been read yet" };
      const s = sum();
      const open = view.open + s.count;
      if (open + 1 > maxOpen) {
        return { ok: false, why: `${open} positions open or being written: the --max-open limit (${maxOpen})` };
      }
      const usdcLeft = view.usdcFree - s.usdc - BigInt(need.usdc);
      if (usdcLeft < floorUsdc) {
        return { ok: false, why: `the maker would keep ${show(usdcLeft, 6)} USDC free, under the bots' reserve of ${reserveUsdc}` };
      }
      const btcLeft = view.btcFree - s.btc - BigInt(need.btc);
      if (btcLeft < floorBtc) {
        return { ok: false, why: `the maker would keep ${show(btcLeft, 8)} BTC free, under the bots' reserve of ${reserveBtc}` };
      }
      return { ok: true, id: add(wallet, need) };
    },

    /** A write sent before a restart, still pending: counted, whatever the limits say now. */
    restore(wallet, need) {
      return add(wallet, need);
    },

    /** The write was mined at `block`: held until a read at or after that block shows it. */
    mined(id, block) {
      const h = held.get(id);
      if (h) h.minedAt = BigInt(block);
    },

    /** The write did not happen: the room goes back. */
    release(id) {
      held.delete(id);
    },

    /** For the status page. */
    summary() {
      const s = sum();
      return {
        heldPositions: s.count,
        heldUsdc: show(s.usdc, 6),
        heldBtc: show(s.btc, 8),
        makerUsdcFree: view ? show(view.usdcFree, 6) : null,
        makerBtcFree: view ? show(view.btcFree, 8) : null,
        openAtLastRead: view?.open ?? null,
        maxOpen,
      };
    },
  };
}

/**
 * What one position takes from the maker's free book: a put reserves its size
 * in BTC, a covered call its strike in USDC, and either pays its premium in
 * USDC, counted here at the most the maker's cap allows, since the quote is
 * not known yet.
 */
export function makerNeed({ isPut, strike, qty }, maxPremiumPerBtc) {
  const notional = (strike * qty + 10n ** 10n - 1n) / 10n ** 10n;
  const premium = maxPremiumPerBtc > 0n ? (maxPremiumPerBtc * qty + 99_999_999n) / 100_000_000n : notional / 100n;
  return isPut ? { usdc: premium, btc: qty } : { usdc: notional + premium, btc: 0n };
}
