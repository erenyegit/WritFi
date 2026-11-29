import "./globals.css";

export const metadata = {
  title: "Writ Trader · Testnet",
  description: "BTC options orderbook prototype on GIWA Sepolia (test USDC, single-tick test series).",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
