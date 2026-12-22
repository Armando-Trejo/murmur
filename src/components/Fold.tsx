import { useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { haptic } from "../core/haptics";

/**
 * A section that opens under its own heading. It replaces the browser's <details>: it grows and
 * folds back smoothly, and what is folded cannot be tabbed into or read aloud.
 */
export function Fold({ title, hint, icon, className = "", children }: {
  title: string;
  hint?: string;
  icon?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={"fold " + className} data-open={open}>
      <button type="button" className="fold-head" aria-expanded={open} aria-controls={id}
        onClick={() => { haptic(); setOpen(!open); }}>
        {icon}
        <span><strong>{title}</strong>{hint && <small>{hint}</small>}</span>
        <ChevronDown size={18} className="fold-chevron" />
      </button>
      <div className="fold-body" id={id}><div>{children}</div></div>
    </div>
  );
}
