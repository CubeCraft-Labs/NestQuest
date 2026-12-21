import { useEffect, useId, useRef, type ReactNode } from "react";
import { inertOutside, trapTab } from "./schedule/OverrideEditor";

export default function AdminDialog({ title, busy = false, onClose, children }: {
  title: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    const restore = panel.current ? inertOutside(panel.current) : undefined;
    heading.current?.focus();
    return () => {
      restore?.();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <div className="admin-dialog-overlay">
      <div className="admin-dialog" ref={panel} role="dialog" aria-modal="true" aria-labelledby={id}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !busy) {
            event.preventDefault();
            onClose();
          } else {
            trapTab(event, panel.current);
          }
        }}>
        <header className="admin-dialog-heading">
          <h2 ref={heading} tabIndex={-1} id={id}>{title}</h2>
          <button type="button" className="admin-secondary" disabled={busy} onClick={onClose}>Close</button>
        </header>
        {children}
      </div>
    </div>
  );
}
