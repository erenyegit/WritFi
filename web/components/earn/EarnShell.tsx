"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

import { MARK_PATH } from "@/components/Logo";
import { TestFunds } from "@/components/TestFunds";
import { useTheme } from "@/components/ThemeToggle";
import { WalletButton } from "@/components/WalletButton";
import { addressUrl } from "@/lib/addresses";
import { deployment } from "@/lib/deployments";
import { CONTACT_EMAIL, X_HANDLE, X_URL } from "@/lib/site";

import { DialogPanel, EarnDialog, Note } from "./EarnDialog";
import { HowEarnWorks } from "./HowEarnWorks";
import { Icon } from "./icons";

const TRADER_URL = "https://demo.writ.fi/";

const SECTIONS = [
  { href: "/earn", label: "Earn" },
  { href: "/positions", label: "Portfolio" },
  { href: "/settlements", label: "Settlements" },
  { href: "/early", label: "Writ Points" },
];

/** The frame of the pages on the V3 design: header, footer and colours around the page. */
export function EarnShell({
  homeHref,
  soon = false,
  children,
}: {
  homeHref: string;
  /** Pre-launch, when only Writ Points is open: the wallet is for signing in alone, on any chain. */
  soon?: boolean;
  children: React.ReactNode;
}) {
  const [theme, flip] = useTheme();
  const [open, setOpen] = useState<"menu" | "trader" | "how" | null>(null);
  const close = () => setOpen(null);
  const pathname = usePathname();
  // "/" is Earn too.
  const here = SECTIONS.find((s) => pathname === s.href || pathname.startsWith(`${s.href}/`)) ?? SECTIONS[0];

  // The explainer has an address, /#how, which the other pages' footers link to.
  useEffect(() => {
    const look = () => window.location.hash === "#how" && setOpen("how");
    look();
    window.addEventListener("hashchange", look);
    return () => window.removeEventListener("hashchange", look);
  }, []);
  const closeHow = () => {
    close();
    if (window.location.hash === "#how") {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  };

  const otherTheme = theme === "night" ? "light" : "dark";
  const trader = (e: React.MouseEvent) => {
    // A new tab asked for with the keyboard or the middle button goes straight there.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    setOpen("trader");
  };

  return (
    <div className="earn-shell earn-ui">
      <header className="earn-head">
        <div className="earn-wrap earn-bar">
          <Link href={homeHref} className="earn-brand" aria-label="Writ Fi home">
            <svg viewBox="48 120 304 200" className="earn-i earn-mark" aria-hidden="true">
              <path d={MARK_PATH} fill="currentColor" />
            </svg>
            <b>Writ Fi</b>
          </Link>
          <nav className="earn-nav" aria-label="Sections">
            {SECTIONS.map((s) =>
              s === here ? (
                <span key={s.href} className="earn-current" aria-current="page">
                  {s.label}
                </span>
              ) : (
                <Link key={s.href} href={s.href} title={soon && s.href !== "/early" ? "Coming soon" : undefined}>
                  {s.label}
                </Link>
              ),
            )}
            <a href={TRADER_URL} target="_blank" rel="noopener noreferrer" onClick={trader}>
              Trader ↗
            </a>
          </nav>
          <div className="earn-tools">
            <span className="earn-network">GIWA Sepolia</span>
            {!soon && (
              <TestFunds
                className="earn-tools-link"
                panel={DialogPanel}
                label={
                  <>
                    <Icon name="drop" />
                    <span>Test funds</span>
                  </>
                }
              />
            )}
            <button
              type="button"
              className="earn-icon"
              onClick={flip}
              aria-label={`Switch to ${otherTheme} theme`}
              title={`Switch to ${otherTheme} theme`}
            >
              <Icon name={theme === "night" ? "sun" : "moon"} />
            </button>
            <WalletButton
              listenForRequests
              requireGiwa={!soon}
              panel={DialogPanel}
              icon={<Icon name="wallet" />}
              trailing={<Icon name="chevron" small />}
              connectClassName="earn-account"
              switchClassName="earn-account"
              accountClassName="earn-account earn-linked"
            />
            <button type="button" className="earn-icon earn-menu-button" aria-label="Menu" onClick={() => setOpen("menu")}>
              <Icon name="menu" />
            </button>
          </div>
        </div>
      </header>

      <main className="earn-page">{children}</main>

      <footer className="earn-wrap">
        <div className="earn-foot">
          <span>GIWA Sepolia testnet · Unaudited · Not investment advice</span>
          <nav aria-label="Footer">
            <button type="button" onClick={() => setOpen("how")}>
              How it works
            </button>
            {SECTIONS.map((s) => (
              <Link key={s.href} href={s.href}>
                {s.label}
              </Link>
            ))}
          </nav>
        </div>
        <div className="earn-foot earn-foot-more">
          <a href={addressUrl(deployment.core)} target="_blank" rel="noreferrer">
            Options market ↗
          </a>
          <a href={addressUrl(deployment.oracle)} target="_blank" rel="noreferrer">
            Price oracle ↗
          </a>
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
          <a href={X_URL} target="_blank" rel="noopener noreferrer">
            @{X_HANDLE} on X
          </a>
          <span>Selected for GASOK Phase 3 · GIWA incubation program</span>
        </div>
      </footer>

      {open === "how" && <HowEarnWorks onClose={closeHow} />}
      {open === "menu" && (
        <EarnDialog title="Writ Fi" onClose={close}>
          {SECTIONS.filter((s) => s !== here).map((s) => (
            <Link key={s.href} className="earn-list" href={s.href} onClick={close}>
              {s.label}
              {soon && s.href !== "/early" && <small>Coming soon</small>}
            </Link>
          ))}
          <button type="button" className="earn-list" onClick={() => setOpen("trader")}>
            Trader ↗
          </button>
          <button type="button" className="earn-list" onClick={() => setOpen("how")}>
            How Earn works
          </button>
          <button type="button" className="earn-secondary" onClick={close}>
            Back to {here.label}
          </button>
        </EarnDialog>
      )}
      {open === "trader" && (
        <EarnDialog title="Open Writ Trader?" onClose={close}>
          <p>
            Trader runs on a separate site with its own session and tUSDC balance. Its positions appear in Trader, not in
            your Earn portfolio.
          </p>
          <Note>This opens demo.writ.fi in a new tab.</Note>
          <a href={TRADER_URL} target="_blank" rel="noopener noreferrer" className="earn-primary" onClick={close}>
            Open Trader ↗
          </a>
          <button type="button" className="earn-secondary" onClick={close}>
            Stay in {here.label}
          </button>
        </EarnDialog>
      )}
    </div>
  );
}
