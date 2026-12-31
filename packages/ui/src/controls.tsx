import type React from "react";
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { Toggle as BaseToggle } from "@base-ui/react/toggle";
import { Switch } from "@base-ui/react/switch";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import { Check, Pause, Play } from "lucide-react";
import { useT } from "./context";
import { cn } from "./primitives";
import { Tip } from "./tooltip";

/** The one look of every single-choice switch: a tinted track, and the chosen
 * option filled with ink. Segmented, the Settings choices, the Activity tabs
 * and the window header's platform switch all draw from these, whichever Base
 * UI part they sit on, so none of them reads the choice differently (the
 * platform switch once showed it as a white chip where the rest used ink).
 * Each part marks its choice with its own attribute: pressed, active or
 * checked. */
export const SEGMENT_TRACK_CLASS =
  "rounded-lg border border-zinc-200 bg-zinc-100/70 p-0.5 dark:border-zinc-800 dark:bg-black/30";
export const SEGMENT_OPTION_CLASS =
  "rounded-md font-semibold text-zinc-500 outline-none transition focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] not-data-[pressed]:not-data-[active]:not-data-[checked]:hover:text-zinc-800 dark:text-zinc-400 dark:not-data-[pressed]:not-data-[active]:not-data-[checked]:hover:text-zinc-100 data-[pressed]:bg-[var(--ink)] data-[pressed]:text-[var(--ink-contrast)] data-[active]:bg-[var(--ink)] data-[active]:text-[var(--ink-contrast)] data-[checked]:bg-[var(--ink)] data-[checked]:text-[var(--ink-contrast)]";

/** A quiet action in a section's header row (Unpin all, Edit, Hide all):
 * underlined text, one look wherever a header carries one. */
export const TEXT_ACTION_CLASS =
  "shrink-0 rounded-md px-1.5 py-0.5 text-meta font-semibold text-zinc-700 underline decoration-zinc-300 underline-offset-2 hover:bg-[var(--ink-soft)] hover:decoration-current dark:text-zinc-200 dark:decoration-zinc-600";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  // Extra content after the label, drawn dimmer (a count).
  count?: React.ReactNode;
  // Cut short first where the row is too narrow, such as a username. Without
  // one such option the whole group keeps its width.
  shrink?: boolean;
  // What the option does: its tooltip, and its description for a screen reader.
  hint?: string;
}

/** A single-choice row of pressed buttons — the queue facets, the Games mode,
 * the Completed tabs — on Base UI's ToggleGroup, which adds arrow-key movement
 * between the options. Pressing the current one again is ignored rather than
 * leaving the group empty. Without a value no option is pressed, and pressing
 * any of them is a pick. `itemAttribute` names a data- attribute each option
 * carries with its value. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  itemAttribute,
  attributes,
}: {
  label: string;
  value: T | undefined;
  options: Array<SegmentedOption<T>>;
  onChange(value: T): void;
  disabled?: boolean;
  itemAttribute?: string;
  // Extra attributes for the group itself, such as a data- hook.
  attributes?: Record<string, string>;
}): React.ReactElement {
  const shrinks = options.some((option) => option.shrink);
  return (
    <ToggleGroup
      {...attributes}
      aria-label={label}
      disabled={disabled}
      value={value === undefined ? [] : [value]}
      onValueChange={(next) => {
        const picked = next[0] as T | undefined;
        if (picked && picked !== value) onChange(picked);
      }}
      className={cn(
        "inline-flex w-fit items-center gap-0.5",
        shrinks && "min-w-0 max-w-full",
        disabled && "pointer-events-none opacity-60",
        SEGMENT_TRACK_CLASS,
      )}
    >
      {options.map((option) => (
        <Tip key={option.value} label={option.hint}>
          <BaseToggle
            aria-description={option.hint}
            value={option.value}
            {...(itemAttribute ? { [itemAttribute]: option.value } : {})}
            className={cn(
              "px-2.5 py-0.5 text-meta",
              // The huge factor leaves the others whole until this one is at its
              // minimum: a smaller one takes a fraction of a pixel, and an ellipsis.
              shrinks && (option.shrink ? "min-w-12 shrink-[99999]" : "min-w-23"),
              shrinks && "truncate",
              SEGMENT_OPTION_CLASS,
            )}
          >
            {option.label}
            {option.count !== undefined ? (
              <span className="ms-1 font-mono text-micro tabular opacity-70">{option.count}</span>
            ) : null}
          </BaseToggle>
        </Tip>
      ))}
    </ToggleGroup>
  );
}

/** A small square checkbox on Base UI's Checkbox. */
export function Checkbox({
  checked,
  onChange,
  label,
  attributes,
}: {
  checked: boolean;
  onChange(value: boolean): void;
  label: string;
  attributes?: Record<string, string>;
}): React.ReactElement {
  return (
    <BaseCheckbox.Root
      checked={checked}
      onCheckedChange={(value) => onChange(value)}
      aria-label={label}
      nativeButton
      render={<button type="button" />}
      {...attributes}
      className={cn(
        "grid h-4 w-4 shrink-0 place-items-center rounded-[5px] border border-zinc-300 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:border-zinc-600",
        "data-[checked]:border-[var(--ink)] data-[checked]:bg-[var(--ink)] data-[checked]:text-[var(--ink-contrast)]",
      )}
    >
      <BaseCheckbox.Indicator className="flex">
        <Check size={10} strokeWidth={3} />
      </BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
}

/** A checkbox with its text, both inside the one button, so the text is part
 * of the control rather than a separate label. */
export function TextCheckbox({
  checked,
  onChange,
  children,
  attributes,
}: {
  checked: boolean;
  onChange(value: boolean): void;
  children: React.ReactNode;
  attributes?: Record<string, string>;
}): React.ReactElement {
  return (
    <BaseCheckbox.Root
      checked={checked}
      onCheckedChange={(value) => onChange(value)}
      nativeButton
      render={<button type="button" />}
      {...attributes}
      className="group inline-flex items-center gap-1.5 rounded-md text-meta font-semibold text-zinc-600 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-zinc-300"
    >
      <span className="grid h-4 w-4 shrink-0 place-items-center rounded-[5px] border border-zinc-300 group-data-[checked]:border-[var(--ink)] group-data-[checked]:bg-[var(--ink)] group-data-[checked]:text-[var(--ink-contrast)] dark:border-zinc-600">
        <BaseCheckbox.Indicator className="flex">
          <Check size={10} strokeWidth={3} aria-hidden />
        </BaseCheckbox.Indicator>
      </span>
      {children}
    </BaseCheckbox.Root>
  );
}

/** Starts and stops farming on one platform: play and pause in one segmented
 * track. One switch, not two buttons, so a click anywhere flips it. Only
 * running fills with ink, so a stopped platform reads as off at a glance
 * rather than as the other choice. */
export function RunSwitch({
  running,
  pending,
  label,
  onChange,
}: {
  running: boolean;
  pending: boolean;
  label: string;
  onChange(value: boolean): void | Promise<void>;
}): React.ReactElement {
  const t = useT();
  const cell = "flex items-center rounded-md px-2 py-1 transition-colors";
  const idle = "text-zinc-400 dark:text-zinc-500";
  return (
    <Tip label={`${label}: ${t(running ? "automationRunning" : "pausedStatus")}`}>
      <Switch.Root
        data-ui="switch"
        data-run-switch
        checked={running}
        onCheckedChange={(value) => void onChange(value)}
        disabled={pending}
        aria-label={label}
        nativeButton
        render={<button type="button" />}
        className={cn(
          "flex shrink-0 gap-0.5 text-label outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-70",
          SEGMENT_TRACK_CLASS,
        )}
      >
        {/* The zero-width space gives an icon cell a text cell's height, so
          the track is as tall as one with labels. */}
        <span
          aria-hidden
          className={cn(cell, running ? "bg-[var(--ink)] text-[var(--ink-contrast)]" : idle)}
        >
          {"\u200b"}
          <Play size={12} fill="currentColor" />
        </span>
        <span
          aria-hidden
          className={cn(
            cell,
            running ? idle : "bg-zinc-300 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100",
          )}
        >
          {"\u200b"}
          <Pause size={12} fill="currentColor" />
        </span>
      </Switch.Root>
    </Tip>
  );
}
