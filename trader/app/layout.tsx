import "./globals.css";
import "./desktop.css";

export const metadata = {
  title: "Writ Trader · Testnet",
  description: "BTC options orderbook prototype on GIWA Sepolia (test USDC, single-tick test series).",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head><link rel="preload" href="/fonts/InterVariable.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /></head>
      <body>{children}</body>
    </html>
  );
}
