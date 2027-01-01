import * as React from "react";
import { Switch as SwitchPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export function Switch({
  checked,
  onChange,
  label,
  ariaLabel,
  disabled,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
}) {
  const id = React.useId();

  const control = (
    <SwitchPrimitive.Root
      id={label ? id : undefined}
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={label ? undefined : ariaLabel}
      className={cn(
        "peer relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent transition-colors motion-reduce:transition-none cursor-pointer before:content-[''] before:absolute before:-inset-y-1 before:inset-x-0",
        "data-[state=checked]:bg-primary data-[state=unchecked]:bg-input data-[state=unchecked]:border-border",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none block h-4 w-4 rounded-full shadow-elev-xs ring-0 transition-transform motion-reduce:transition-none",
          "data-[state=checked]:translate-x-[17px] data-[state=checked]:bg-primary-foreground",
          "data-[state=unchecked]:translate-x-[1px] data-[state=unchecked]:bg-foreground",
        )}
      />
    </SwitchPrimitive.Root>
  );

  if (!label) {
    return <span className="relative inline-flex shrink-0">{control}</span>;
  }

  return (
    <label
      htmlFor={id}
      className={cn(
        "relative inline-flex items-center gap-2 text-xs font-medium text-foreground select-none cursor-pointer",
        disabled && "cursor-not-allowed opacity-50",
      )}
    >
      {control}
      <span>{label}</span>
    </label>
  );
}
