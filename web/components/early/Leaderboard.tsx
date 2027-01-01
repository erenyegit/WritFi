"use client";

import type { Account, Board } from "@/lib/early/types";

import { shortWallet } from "./wallet";

const fmt = (n: number) => n.toLocaleString("en-US");

/** The top of the board, under this pass's own line when it stands further down. */
export function Leaderboard({ board, account }: { board: Board | null; account: Account | null }) {
  const you = account?.rank ?? null;
  // By wallet, not rank: the board and the pass are read at different moments,
  // and a rank can belong to someone else by the time the board comes in.
  const me = account ? shortWallet(account.address) : null;
  const below = !!me && you !== null && !!board && !board.top.some((r) => r.wallet === me);

  return (
    <section aria-labelledby="leaderboard" data-testid="leaderboard">
      <div className="pts-head">
        <h2 id="leaderboard">Leaderboard</h2>
        {board && (
          <span>
            {fmt(board.total)} {board.total === 1 ? "wallet" : "wallets"}
          </span>
        )}
      </div>
      {!board ? (
        <p className="pts-none">Loading the board…</p>
      ) : board.top.length === 0 ? (
        <p className="pts-none">No wallets yet. Sign in to be first.</p>
      ) : (
        <table className="pts-board">
          <thead>
            <tr>
              <th scope="col">Rank</th>
              <th scope="col">Wallet</th>
              <th scope="col">WP</th>
            </tr>
          </thead>
          {below && (
            <tbody>
              <Line rank={you} wallet={me} points={account!.points} you />
              <tr className="pts-top">
                <th scope="rowgroup" colSpan={3}>
                  Top {board.top.length}
                </th>
              </tr>
            </tbody>
          )}
          <tbody>
            {board.top.map((r) => (
              <Line key={r.rank} rank={r.rank} wallet={r.wallet} points={r.points} you={r.wallet === me} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Line({ rank, wallet, points, you }: { rank: number; wallet: string; points: number; you: boolean }) {
  return (
    <tr className={you ? "pts-you" : undefined}>
      <td>{fmt(rank)}</td>
      <td>
        {wallet}
        {you && <b>You</b>}
      </td>
      <td>{fmt(points)}</td>
    </tr>
  );
}
