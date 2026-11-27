"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { WagmiProvider } from "wagmi";

import { useSignOutOnDisconnect } from "@/lib/early/signOutOnDisconnect";
import { wagmiConfig } from "@/lib/wagmi";

/** Disconnecting the wallet on any page ends the Early access session too. */
function SignOutOnDisconnect() {
  useSignOutOnDisconnect();
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <SignOutOnDisconnect />
        {children}
      </QueryClientProvider>
    </WagmiProvider>
  );
}
