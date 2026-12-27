import { cn } from "@/lib/utils";

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="inline-flex items-center gap-2 text-xs font-medium disabled:opacity-50 cursor-pointer"
    >
      <span
        className={cn(
          "relative inline-flex h-5 w-9 shrink-0 rounded-full border border-transparent transition-colors",
          checked ? "bg-primary" : "bg-muted border-border",
        )}
      >
        <span
          className={cn(
            "pointer-events-none block h-4 w-4 rounded-full bg-background shadow transition-transform mt-[1px]",
            checked ? "translate-x-[17px]" : "translate-x-[1px]",
          )}
        />
      </span>
      {label ? <span className="text-foreground">{label}</span> : null}
    </button>
  );
}
