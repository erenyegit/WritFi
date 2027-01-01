"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useAccount, WagmiProvider } from "wagmi";

import { countOnce } from "@/lib/countOnce";
import { useSignOutOnDisconnect } from "@/lib/early/signOutOnDisconnect";
import { wagmiConfig } from "@/lib/wagmi";

/** Disconnecting the wallet on any page ends the Early access session too. */
function SignOutOnDisconnect() {
  useSignOutOnDisconnect();
  return null;
}

/** The day's visit and connected wallet, as totals only (lib/siteCounts.ts). */
function CountVisit() {
  const { isConnected } = useAccount();
  useEffect(() => countOnce("visit"), []);
  useEffect(() => {
    if (isConnected) countOnce("connect");
  }, [isConnected]);
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <SignOutOnDisconnect />
        <CountVisit />
        {children}
      </QueryClientProvider>
    </WagmiProvider>
  );
}
