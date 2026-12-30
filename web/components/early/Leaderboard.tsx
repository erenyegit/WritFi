"use client";

import type { Account, Board } from "@/lib/early/types";

import { shortWallet, WalletAvatar } from "./WalletAvatar";

const fmt = (n: number) => n.toLocaleString("en-US");

/** The top of the board, and where this pass stands when it is further down. */
export function Leaderboard({ board, account }: { board: Board | null; account: Account | null }) {
  const you = account?.rank ?? null;
  // By wallet, not rank: the board and the pass are read at different moments,
  // and a rank can belong to someone else by the time the board comes in.
  const me = account ? shortWallet(account.address) : null;
  const youOnBoard = !!me && !!board?.top.some((r) => r.wallet === me);

  return (
    <section className="earn-sheet pts-box pts-standings" aria-labelledby="leaderboard" data-testid="leaderboard">
      <div className="pts-head">
        <h2 id="leaderboard">Leaderboard</h2>
        {board && (
          <span>
            {fmt(board.total)} {board.total === 1 ? "person" : "people"} in line
          </span>
        )}
      </div>
      {!board ? (
        <p className="pts-none">Loading the board…</p>
      ) : board.top.length === 0 ? (
        <p className="pts-none">No one is in line yet. Sign in to be first.</p>
      ) : (
        <table className="pts-board">
          <thead>
            <tr>
              <th scope="col">Rank</th>
              <th scope="col">Wallet</th>
              <th scope="col">WP</th>
            </tr>
          </thead>
          <tbody>
            {board.top.map((r) => (
              <Line key={r.rank} rank={r.rank} wallet={r.wallet} points={r.points} you={r.wallet === me} />
            ))}
          </tbody>
          {me && account && you !== null && !youOnBoard && (
            <tbody className="pts-below">
              <Line rank={you} wallet={me} points={account.points} you />
            </tbody>
          )}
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
        <span className="pts-wallet">
          <WalletAvatar seed={wallet} />
          {wallet}
          {you && <b>You</b>}
        </span>
      </td>
      <td>{fmt(points)}</td>
    </tr>
  );
}
