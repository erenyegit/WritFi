"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { trapFocus } from "../lib/dialog";

/** The open dialogs, the one in front last: a wallet prompt can open over another dialog. */
const open: HTMLElement[] = [];

/** What lies behind the front dialog cannot be reached. The messages (`data-live`) stay, so they are still read out. */
function syncInert(app: HTMLElement) {
  const front = open.at(-1);
  for (const el of app.children) if (el instanceof HTMLElement && !el.hasAttribute("data-live")) el.inert = !!front && el !== front;
}

const CONTROLS = "button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], summary";

/**
 * A dialog over the terminal: it takes the focus, keeps Tab inside, and gives
 * the focus back when it closes. `onClose` is what Escape does; leave it out
 * while the dialog must not be dismissed. `labelledBy`: the id of its heading.
 */
export default function Modal({
  labelledBy,
  onClose,
  className = "",
  testId,
  children,
}: {
  labelledBy: string;
  onClose?: () => void;
  className?: string;
  testId?: string;
  children: ReactNode;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const el = overlay.current!;
    const app = el.parentElement!;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    open.push(el);
    syncInert(app);
    card.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (open.at(-1) !== el) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close.current?.();
        return;
      }
      if (e.key !== "Tab") return;
      const controls = [...(card.current?.querySelectorAll<HTMLElement>(CONTROLS) ?? [])];
      const to = trapFocus(controls.length, controls.indexOf(document.activeElement as HTMLElement), e.shiftKey);
      if (to == null) return;
      e.preventDefault();
      controls[to].focus();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      open.splice(open.indexOf(el), 1);
      syncInert(app);
      if (before?.isConnected) before.focus();
    };
  }, []);

  // A control that is disabled or replaced while it has the focus (Confirm,
  // while the order is on its way) drops it to the page: take it back.
  useEffect(() => {
    const el = overlay.current;
    if (!el?.parentElement || open.at(-1) !== el) return;
    syncInert(el.parentElement);
    if (!document.activeElement || document.activeElement === document.body) card.current?.focus();
  });

  return (
    <div className="overlay" ref={overlay}>
      <div className={`modal ${className}`} ref={card} role="dialog" aria-modal="true" aria-labelledby={labelledBy} tabIndex={-1} data-testid={testId}>
        {children}
      </div>
    </div>
  );
}
