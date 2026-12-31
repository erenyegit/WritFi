"use client";

import { useAccount } from "wagmi";

import { DialogPanel } from "@/components/earn/EarnDialog";
import { WalletButton } from "@/components/WalletButton";
import type { SignIn } from "@/lib/early/client";
import type { Step } from "@/lib/early/passView";
import type { Account } from "@/lib/early/types";

import { shortWallet } from "./wallet";

/**
 * The one way in: connects the wallet when it is not connected, and the
 * signature follows on its own.
 */
export function SignInButton({ auth, className, connectLabel }: { auth: SignIn; className: string; connectLabel?: string }) {
  const { address, isConnected } = useAccount();
  return isConnected && address ? (
    <button type="button" className={className} onClick={auth.signIn} disabled={auth.busy}>
      {auth.busy ? "Check your wallet…" : `Sign in as ${shortWallet(address)}`}
    </button>
  ) : (
    <WalletButton
      connectClassName={className}
      connectLabel={connectLabel}
      panel={DialogPanel}
      requireGiwa={false}
      onConnect={auth.signInAfterConnect}
    />
  );
}

/** Beside the empty pass: the way in, and what it costs. */
export function SignedOut({ invited, auth }: { invited: boolean; auth: SignIn }) {
  return (
    <div className="pts-signin">
      {invited && <p>You were invited by a friend. Sign in to accept.</p>}
      <SignInButton auth={auth} className="pf-new" />
      <small>Free. One signature, no transaction.</small>
      {auth.error && (
        <p className="earn-error" role="alert">
          {auth.error}
        </p>
      )}
    </div>
  );
}

/** Under the title: how far the tasks are, a stripe for each listed one, and the friends. Each opens its tab. */
export function PassStats({
  account,
  steps,
  onTasks,
  onFriends,
}: {
  account: Account;
  steps: Step[];
  onTasks: () => void;
  onFriends: () => void;
}) {
  return (
    <div className="pts-stats">
      <button type="button" className="pts-progress" onClick={onTasks}>
        <span>Tasks done</span>
        <strong>
          {steps.filter((s) => s.state === "done").length} <i>/ {steps.length}</i>
        </strong>
        <span className="pts-stripes" aria-hidden="true">
          {steps.map((s) => (
            <i key={s.quest.id} className={s.state === "done" ? "pts-on" : undefined} />
          ))}
        </span>
      </button>
      <button type="button" className="pts-friends" onClick={onFriends}>
        <span>Friends</span>
        <strong>{friendsLine(account)}</strong>
      </button>
    </div>
  );
}

/** Whose pass it is: the X account, the wallet, and the way out. */
export function Identity({ account, connect, auth }: { account: Account; connect: boolean; auth: SignIn }) {
  const { address } = useAccount();
  const switched = !!address && address.toLowerCase() !== account.address.toLowerCase();
  return (
    <div className="pts-identity">
      <div>
        <span>X account</span>
        <span title={account.x ? `@${account.x}` : undefined}>
          {account.x ? `@${account.x}` : connect ? "Not linked. Connect it in Tasks" : "Not linked"}
        </span>
      </div>
      <div>
        <span>{shortWallet(account.address)}</span>
        <button type="button" className="pf-link" onClick={auth.signOut}>
          Sign out
        </button>
      </div>
      {switched && (
        <p>
          Your wallet is now on {shortWallet(address!)}.{" "}
          <button type="button" className="pf-link" onClick={auth.signIn} disabled={auth.busy}>
            {auth.busy ? "Check your wallet…" : "Sign in with this wallet"}
          </button>
        </p>
      )}
      {auth.error && (
        <p className="earn-error" role="alert">
          {auth.error}
        </p>
      )}
    </div>
  );
}

/** "5 joined · 2 qualified": the same words under the title and under the invite link. */
export const friendsLine = ({ referrals }: Account) =>
  `${referrals.joined.toLocaleString("en-US")} joined · ${referrals.counted.toLocaleString("en-US")} qualified`;
