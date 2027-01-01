"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import type { PanelProps } from "../Popover";
import { Icon } from "./icons";

/**
 * The one window every Earn detail opens in. Shown for as long as it is
 * rendered; Escape, the backdrop and the cross ask to close it. A new title
 * is a new screen: it starts at its top with the focus on the cross.
 */
export function EarnDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const cross = useRef<HTMLButtonElement>(null);
  const id = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!el.open) el.showModal();
    return () => {
      el.close();
      // Closing by leaving the page's tree skips the browser's own return of the focus.
      from?.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = 0;
    cross.current?.focus({ preventScroll: true });
  }, [title]);

  return (
    <dialog
      ref={ref}
      className="earn-modal"
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        const box = e.currentTarget.getBoundingClientRect();
        if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) onClose();
      }}
    >
      <div className="earn-dialog">
        <div className="earn-row">
          <h2 id={id}>{title}</h2>
          <button ref={cross} type="button" className="earn-icon" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

/** The site's popovers as dialogs, for the wallet and test fund buttons in this page's header. */
export function DialogPanel({ title = "", trigger, children, openOn }: PanelProps) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openOn) setOpen(true);
  }, [openOn]);
  const close = () => setOpen(false);
  return (
    <>
      {trigger(open, () => setOpen((v) => !v))}
      {open && (
        <EarnDialog title={title} onClose={close}>
          <div className="earn-panel">{children(close)}</div>
        </EarnDialog>
      )}
    </>
  );
}

export function Detail({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="earn-row earn-detail">
      <span>{label}</span>
      <strong>{children}</strong>
    </div>
  );
}

export const Note = ({ children }: { children: ReactNode }) => <p className="earn-note">{children}</p>;

export function More({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details>
      <summary>{title}</summary>
      <p>{children}</p>
    </details>
  );
}
