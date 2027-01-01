"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

const ALIGN = { left: "left-0", right: "right-0", center: "left-1/2 -translate-x-1/2" } as const;

export interface PanelProps {
  /** Names the panel; a dialog in its place shows it as the heading. */
  title?: string;
  trigger: (open: boolean, toggle: () => void) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: "left" | "right" | "center";
  panelClassName?: string;
  /** Opens the panel each time this becomes a new, truthy value: an error with nowhere else to show. */
  openOn?: unknown;
}

/** A button that opens a panel below it; closes on outside click and Escape. */
export function Popover({ title, trigger, children, align = "right", panelClassName = "w-72", openOn }: PanelProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (openOn) setOpen(true);
  }, [openOn]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      {trigger(open, () => setOpen((v) => !v))}
      {open && (
        <div
          role="group"
          aria-label={title}
          className={`sheet absolute z-40 mt-2 p-4 ${ALIGN[align]} ${panelClassName}`}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
