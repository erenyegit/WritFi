import s from "./evidence.module.css";

// A fixed record of the internal preview on GIWA Sepolia, 30 Nov and 1 Dec
// 2026. The transaction facts were read back from the chain (receipt, input
// data and state at those blocks); the team's off-chain checks are labeled as
// such. The page reads neither the chain nor the env, so config cannot change it.

export const metadata = {
  title: "Preview evidence · Writ Trader",
  description: "GIWA Sepolia transactions from the Writ orderbook preview, each with what it proves.",
};

// Prerendered at build time; fail the build if anything dynamic slips in.
export const dynamic = "error";

const EXPLORER = "https://sepolia-explorer.giwa.io";
const NEW_TAB = "(opens in a new tab)";

type Row =
  | { kind: "tx"; n: number; what: string; when: string; proves: string; hash: string }
  | { kind: "note"; what: string; when: string; proves: string };

const TRADE: Row[] = [
  {
    kind: "tx",
    n: 1,
    what: "Buy",
    when: "block 42657474 · 01:36:30 UTC",
    proves:
      "The tester's 3-lot buy, signed by its session key, matched the team maker's 1-lot ask: 1 lot filled at 1,853 (18.53 tUSDC), and the filler sent the fill on chain.",
    hash: "0xf79e986b45f4ca72a1d3624f0fcb896831e85e49a18f01114f0473df6b4c8b22",
  },
  {
    kind: "note",
    what: "Cancel",
    when: "off chain",
    proves:
      "The tester cancelled the 2 unfilled lots in the matcher, as the screen recording and the matcher's event log show. On chain the signed order reads 1 of 3 filled, and it expired unused at 02:03 UTC.",
  },
  {
    kind: "tx",
    n: 2,
    what: "Close",
    when: "block 42657503 · 01:36:59 UTC",
    proves:
      "Before expiry the tester pressed Close: a reduce-only IOC sell (limit 876) filled at the team maker's bid of 1,668 (16.68 tUSDC), and the position is back to zero.",
    hash: "0x3d66bdd50291e52e7c5db09883822c2febeaf332b2641db50dd5d41314e3ecc4",
  },
];

const SETTLEMENT: Row[] = [
  {
    kind: "tx",
    n: 3,
    what: "Settlement price",
    when: "block 42659134 · 02:04:10 UTC · T + 10 s",
    proves:
      "The keeper submitted the first Pyth BTC/USD price published at T (its previous tick is T − 1 s); the Clearing checked the Pyth signatures through the adapter and finalized the series at 59,835.63876221.",
    hash: "0x8855afe00f7a107abea55aec3154332ff7efaebb88ace9baabf0bd65f2e5d72d",
  },
  {
    kind: "tx",
    n: 4,
    what: "Payout",
    when: "block 42659140 · 02:04:16 UTC · T + 16 s",
    proves:
      "With no transaction or signature from the tester, the keeper settled its 2 lots: a gross payout of +16.712774 tUSDC (2 × 8.356387) to Spendable (free), debited from the team maker, which was short them.",
    hash: "0xb9772ac5b85ba8df42d06033e937346a8d4481b0556c282e7b88ebb510bca8d3",
  },
];

// The two buys that gave the tester its 2 lots of the settled series.
const LOT_BUYS = [
  "0xb1969d10fd52ca3f9fd73ca2c5b6bfaf6094d771546f209a76e37309c72c5ed6",
  "0xcde14927acd7c1633e96758c64256dc556e0a2c4880501de66391a6485b64587",
];

// 1 Dec 2026: a wallet with no ETH joins, trades and closes; the relayer pays the gas.
const JOIN_WALLET = "0xaC116149569fD62d40a4E0C4bd4056F3392F42F1";
const REVOKE_WALLET = "0x608856Ff1c6A2BABA44D8Cfe11d2440Bb541812b";
const REVOKE_TX = "0xa4b93868931cb43eed60db7392c0af581138e6f44133b9022afd82dfa98e2cd8";
// The second wallet's own zero-ETH join, which gave it the session it then closed.
const REVOKE_JOIN_TX = "0x6e75f82fd1152bac7d0471c5a0a8dc7954db27c0e9db55b7728061d929fe0e01";

const ZERO_ETH: Row[] = [
  {
    kind: "tx",
    n: 5,
    what: "Join",
    when: "block 42791747 · 14:54:23 UTC",
    proves:
      "The wallet signed one SessionGrant and sent nothing; the relayer's join sender sent authorizeSessionBySig and paid the gas. The same transaction credited 25,000 tUSDC from the faucet to its Clearing balance (FaucetCredited) and authorized its session key (SessionAuthorized).",
    hash: "0xd36df134a4fa559ab4ec393d19b3db3d3a035bef1e6d3ba9e509d0b470601a29",
  },
  {
    kind: "tx",
    n: 6,
    what: "Buy",
    when: "block 42791773 · 14:54:49 UTC",
    proves:
      "Its 3-lot buy, signed by the session key, matched the team maker's 1-lot ask: 1 lot filled at 1,984 (19.84 tUSDC), and the filler sent the fill on chain.",
    hash: "0x59d6df1843a7875b2f4cd9a2b0ff8a89a4367d9b73d9fc7486ebeb8bdc93986d",
  },
  {
    kind: "note",
    what: "Cancel",
    when: "off chain",
    proves:
      "The 2 unfilled lots were cancelled in the matcher, as the screen recording shows. On chain the signed order reads 1 of 3 filled.",
  },
  {
    kind: "tx",
    n: 7,
    what: "Close",
    when: "block 42791800 · 14:55:16 UTC",
    proves:
      "A reduce-only IOC sell of that lot (limit 994) filled at the team maker's bid of 1,786 (17.86 tUSDC), and the position is back to zero.",
    hash: "0x1907f6dff8889eacdc9800baf13b8bf1e2866f23e7e66186697ae6c0af88edad",
  },
];

const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;

function Ext({ path, label, children }: { path: string; label: string; children: React.ReactNode }) {
  return (
    <a href={`${EXPLORER}/${path}`} target="_blank" rel="noreferrer" aria-label={`${label} ${NEW_TAB}`}>
      {children}
    </a>
  );
}

function Wallet({ addr }: { addr: string }) {
  return (
    <Ext path={`address/${addr}`} label={`Wallet ${addr} on the explorer`}>
      {short(addr)}
    </Ext>
  );
}

const ADDRESSES: [label: string, addr: string, role?: string][] = [
  ["Clearing", "0x0E3B4065dA400e7f37f5A809b269f26f4A1a5779"],
  ["Test USDC (tUSDC)", "0xBbae9a703Dd40BC397B0D957a196e56BA7Fc08Ef"],
  ["Pyth adapter", "0x228F8c0570870108144A0c7Bd4773C55E542958E"],
  ["Deployer and owner", "0x6Eb122C423127C238865aA035acEE0d83685d558"],
  ["Filler", "0x6eDbd6CBFd002aB6DE98F75F5841D384A30C9e2A", "team service; the only address allowed to send fills"],
  ["Keeper", "0x1E2FD8C827D108bC439F7fe51833EbE3e441f26D", "team bot; settlement calls are open to anyone"],
  ["Relayer join sender", "0xe014497fB09aeC70E5aA17dB65B9709a38Ae4488", "team relayer; pays the gas for signed session grants"],
  ["Relayer revoke sender", "0x47be0DA24C5888Fa2E899ea7991b2Ddd34E3e6D7", "team relayer; pays the gas for signed revokes"],
  ["Team maker", "0xDF4937012A4347Cf508502730E894e3516042F18"],
  ["Team maker session key", "0xdA1e740788aed419891115543C2910f64E408C24"],
  ["Tester", "0x1C750D0562d68041b1430B3DE8BC1326C7a0CBdb"],
  ["Tester session key", "0xce37FE5217331DD51789cE94Bc709088ACAc0765"],
];

function Rows({ rows }: { rows: Row[] }) {
  return (
    <ul className={s.txs} role="list">
      {rows.map((r) => (
        <li key={r.what} className={r.kind === "tx" ? s.tx : `${s.tx} ${s.note}`}>
          <div className={s.head}>
            {r.kind === "tx" && <span className={s.n}>{r.n}</span>}
            <h3 className={s.what}>{r.what}</h3>
            <span className={s.when}>{r.when}</span>
          </div>
          <p className={s.proves}>{r.proves}</p>
          {r.kind === "tx" && (
            <a
              className={s.hash}
              href={`${EXPLORER}/tx/${r.hash}`}
              target="_blank"
              rel="noreferrer"
              aria-label={`${r.what} transaction ${r.hash} on the GIWA Sepolia explorer ${NEW_TAB}`}
            >
              {r.hash}
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

function Tag() {
  return <span className={s.tag}>Single-tick test series</span>;
}

export default function Evidence() {
  return (
    <main className={s.wrap}>
      <header className={s.top}>
        <span className={s.brand}>
          Writ Trader <small>BTC options · GIWA Sepolia testnet</small>
        </span>
        <a href="/">
          Open the terminal <span aria-hidden="true">→</span>
        </a>
      </header>

      <h1 className={s.title}>Preview evidence</h1>
      <p className={s.lede}>
        An internal demo of a BTC options orderbook prototype on GIWA Sepolia (chain 91342), with test USDC (tUSDC). The
        tester is a fresh wallet the team set up; no outside users have been invited yet. The team maker is the team&apos;s
        own market maker and the only counterparty here, so its depth is not organic volume. Single-tick test series
        settle on one Pyth price at expiry. Each link opens the GIWA Sepolia explorer in a new tab.
      </p>

      <section className={s.section} aria-labelledby="trade">
        <h2 id="trade">Trade and close before expiry</h2>
        <p className={s.series}>
          <code>BTC-20261130T0204-58000-C</code> · series 10 <Tag /> · 1 lot = 0.01 BTC · prices in tUSDC per 1 BTC
        </p>
        <Rows rows={TRADE} />
      </section>

      <section className={s.section} aria-labelledby="settlement">
        <h2 id="settlement">Settlement at expiry</h2>
        <p className={s.series}>
          <code>BTC-20261130T0204-59000-C</code> · series 12 <Tag /> · expiry T = 30 Nov 2026 02:04 UTC · the tester
          held 2 lots, bought at 879 each (17.58 tUSDC in premium:{" "}
          {LOT_BUYS.map((h, i) => (
            <span key={h}>
              {i > 0 && ", "}
              <a
                href={`${EXPLORER}/tx/${h}`}
                target="_blank"
                rel="noreferrer"
                aria-label={`Buy ${i + 1} of the 2 lots, transaction ${h} ${NEW_TAB}`}
              >
                buy {i + 1}
              </a>
            </span>
          ))}
          )
        </p>
        <Rows rows={SETTLEMENT} />
      </section>

      <section className={s.section} aria-labelledby="checks">
        <h2 id="checks">What the team checked off chain</h2>
        <ul className={s.checks}>
          <li>
            The team&apos;s evidence script found the recorded price equal to Pyth Hermes&apos; first BTC/USD tick at T.
            Hermes needs an API key; without one, the same tick can be decoded from the input data of transaction 3.
          </li>
          <li>
            In a read-only call (no transaction), the same adapter also accepted the genuine Hermes proof for exactly
            T&nbsp;+&nbsp;5&nbsp;min, the fallback anchor: 59,858.04, rounded to cents. The fallback was not used.
          </li>
          <li>
            The script compared the tester&apos;s free balance and position exactly, in 6-decimal units, with a
            snapshot taken before expiry (block 42657983) plus the payout the product formula gives. All values matched
            (script verdict: VERIFIED).
          </li>
        </ul>
      </section>

      <section className={s.section} aria-labelledby="zero-eth">
        <h2 id="zero-eth">Zero-ETH join</h2>
        <p className={s.series}>
          1 Dec 2026 · a fresh team wallet with no ETH, <Wallet addr={JOIN_WALLET} /> · <code>BTC-20261211-61000-C</code> ·
          series 20 <Tag /> · expiry 11 Dec 2026 08:00 UTC · prices in tUSDC per 1 BTC
        </p>
        <Rows rows={ZERO_ETH} />
        <ul className={`${s.checks} ${s.after}`}>
          <li>
            Closing a session without gas was shown with another fresh team wallet, <Wallet addr={REVOKE_WALLET} />,
            which first joined the same way (
            <Ext path={`tx/${REVOKE_JOIN_TX}`} label={`Join transaction ${REVOKE_JOIN_TX} on the GIWA Sepolia explorer`}>
              {short(REVOKE_JOIN_TX)}
            </Ext>
            , block 42791305). Then the relayer&apos;s revoke sender sent revokeBySig (
            <Ext path={`tx/${REVOKE_TX}`} label={`Revoke transaction ${REVOKE_TX} on the GIWA Sepolia explorer`}>
              {short(REVOKE_TX)}
            </Ext>
            , block 42791351, 14:47:47 UTC) and SessionRevoked removed its session key.
          </li>
          <li>
            Read at block 42794016 (15:32:12 UTC), after every transaction above: <Wallet addr={JOIN_WALLET} /> and{" "}
            <Wallet addr={REVOKE_WALLET} /> each hold 0 ETH and have nonce 0, so neither has ever sent a transaction.
          </li>
        </ul>
      </section>

      <section className={s.section} aria-labelledby="addresses">
        <h2 id="addresses">Contracts and wallets</h2>
        <dl className={s.contracts}>
          {ADDRESSES.map(([label, addr, role]) => (
            <div key={addr} className={s.pair}>
              <dt>
                {label}
                {role && <small className={s.role}>{role}</small>}
              </dt>
              <dd>
                <a
                  href={`${EXPLORER}/address/${addr}`}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`${label}, address ${addr} on the explorer ${NEW_TAB}`}
                >
                  {addr}
                </a>
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <footer className={s.foot}>Testnet prototype. Test tokens have no value.</footer>
    </main>
  );
}
