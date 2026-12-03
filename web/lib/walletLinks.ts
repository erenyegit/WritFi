export const WALLET_CONNECT_REQUEST = "writ:wallet-connect-request";
export const WALLET_PAGE_CHANGED = "writ:wallet-page-changed";

/** The kept invite is already validated by inviteCodeHere (first invite wins). */
export function walletPageUrl(href: string, keptInvite: string | null = null) {
  const url = new URL(href);
  if (keptInvite) url.searchParams.set("ref", keptInvite);
  return url.href;
}

/** Reuse the header's provider detection, connection state and no-wallet panel. */
export function requestWalletConnect() {
  window.dispatchEvent(new Event(WALLET_CONNECT_REQUEST));
}

export const WALLET_APPS: { name: string; open: (url: string) => string }[] = [
  { name: "MetaMask", open: url => `https://link.metamask.io/dapp/${url.replace(/^https?:\/\//, "")}` },
  { name: "Trust Wallet", open: url => `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(url)}` },
  { name: "OKX Wallet", open: url => `https://www.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${encodeURIComponent(url)}`)}` },
  { name: "Bitget Wallet", open: url => `https://bkcode.vip?action=dapp&url=${encodeURIComponent(url)}` },
  { name: "Coinbase Wallet", open: url => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(url)}` },
];
