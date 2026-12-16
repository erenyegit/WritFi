import "./globals.css";
import "./desktop.css";

export const metadata = {
  title: "Writ Trader · Testnet",
  description: "BTC options orderbook prototype on GIWA Sepolia (test USDC, single-tick test series).",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* General Sans and Satoshi load from Fontshare (their licence keeps the
            files out of this public repo); Manrope from Google Fonts. */}
        <link rel="preconnect" href="https://api.fontshare.com" />
        <link rel="preconnect" href="https://cdn.fontshare.com" crossOrigin="anonymous" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=general-sans@500,600,700&f[]=satoshi@400,500,700&display=swap" />
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400..700&display=swap" />
      </head>
      <body>{children}</body>
    </html>
  );
}
