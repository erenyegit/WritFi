import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Early access",
  description:
    "Complete a few steps, invite friends and climb the board. Writ Points measure early participation.",
};

export default function EarlyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
