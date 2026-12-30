"use client";

import { useAccount } from "wagmi";

import { DialogPanel } from "@/components/earn/EarnDialog";
import { WalletButton } from "@/components/WalletButton";
import type { SignIn } from "@/lib/early/client";
import { isStepOpen, listedQuests, type OpenSteps } from "@/lib/early/quests";
import type { Account } from "@/lib/early/types";

import { shortWallet } from "./WalletAvatar";

interface Props {
  loading: boolean;
  account: Account | null;
  invited: boolean;
  open: OpenSteps;
  auth: SignIn;
}

/** Under the pass: sign in when signed out, where you stand when signed in. */
export function AccountPanel({ loading, account, invited, open, auth }: Props) {
  if (loading) return <p className="pts-loading">Loading your account…</p>;
  return account ? <SignedIn account={account} open={open} auth={auth} /> : <SignedOut invited={invited} auth={auth} />;
}

/**
 * The one way in, under the pass and on the first step: connects the wallet
 * when it is not connected, and the signature follows on its own.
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

function SignedOut({ invited, auth }: { invited: boolean; auth: Props["auth"] }) {
  return (
    <div className="pts-signin">
      {invited && <p className="pts-invited">You were invited by a friend. Sign in to accept.</p>}
      <SignInButton auth={auth} className="pf-button pf-solid" />
      <small>Free. One signature, no transaction.</small>
      {auth.error && (
        <p className="earn-error" role="alert">
          {auth.error}
        </p>
      )}
    </div>
  );
}

function SignedIn({ account, open, auth }: { account: Account; open: OpenSteps; auth: Props["auth"] }) {
  const { address } = useAccount();
  const switched = !!address && address.toLowerCase() !== account.address.toLowerCase();
  // Out of every listed step, as the steps board counts; one not open yet is "soon", not missing.
  const listed = listedQuests(open, account.done);
  const available = listed.filter((q) => isStepOpen(q.id, open) || account.done.includes(q.id));
  const done = listed.filter((q) => account.done.includes(q.id)).length;
  const toDo = available.filter((q) => !account.done.includes(q.id) && !(q.id === "testnet" && account.pending?.firstOption)).length;
  const progress = toDo > 0 ? "Keep going" : done < listed.length ? "Next step soon" : "All done";

  return (
    <>
      <dl className="pts-stats">
        <Stat label="Tasks done" value={`${done} / ${listed.length}`} sub={progress} />
        <Stat label="Friends" value={friendsLine(account)} />
        <Stat
          label="X account"
          value={account.x ? `@${account.x}` : "Not linked"}
          sub={account.x ? "Connected" : open.connect ? "Connect it in Tasks" : "Opens soon"}
        />
      </dl>
      <div className="pts-session">
        <span>Signed in as {shortWallet(account.address)}</span>
        <button type="button" className="pf-link" onClick={auth.signOut}>
          Sign out
        </button>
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
    </>
  );
}

/** "5 joined · 2 qualified": the same words on the pass and under the invite link. */
export const friendsLine = ({ referrals }: Account) =>
  `${referrals.joined.toLocaleString("en-US")} joined · ${referrals.counted.toLocaleString("en-US")} qualified`;

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd title={value}>{value}</dd>
      {sub && <dd>{sub}</dd>}
    </div>
  );
}
