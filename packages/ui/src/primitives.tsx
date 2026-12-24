import React from "react";
import { move } from "@dnd-kit/helpers";
import type { DragDropProvider } from "@dnd-kit/react";
import { motion, PresenceContext } from "motion/react";
import { Switch } from "@base-ui/react/switch";
import { ChevronRight, GripVertical, Plus, Search, X, type LucideIcon } from "lucide-react";
import { Tip, ZoomTip } from "./tooltip";

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

/** The `onDragEnd` payload, derived from the provider so it tracks the library
 * rather than pinning a hand-written shape. */
export type SortableDragEndEvent = Parameters<
  NonNullable<React.ComponentProps<typeof DragDropProvider>["onDragEnd"]>
>[0];

/** @dnd-kit/react projects the dragged row into its new slot before drop, so
 * the pointer is often still over that same row (`source.id === target.id`).
 * Matching ids is a no-op if we only look at source/target ids; `move()` uses
 * the sortable's projected `source.index` instead. */
export function reorderFromDragEnd<T extends { id: string }>(
  list: T[],
  event: SortableDragEndEvent,
): T[] {
  if (event.canceled) return list;
  return move(list, event);
}

export type CommitRankResult = { action: "cancel" } | { action: "move"; toIndex: number };

export function commitRank(raw: string, currentIndex: number, count: number): CommitRankResult {
  const trimmed = raw.trim();
  if (count < 1 || !/^\d+$/.test(trimmed)) return { action: "cancel" };
  const n = Number(trimmed);
  if (n < 1) return { action: "cancel" };
  const toIndex = Math.min(n, count) - 1;
  if (toIndex === currentIndex) return { action: "cancel" };
  return { action: "move", toIndex };
}

// `compact` only trims the vertical padding — the icon offset and left padding
// classes stay put because styles.css mirrors those exact class names for RTL.
export function SearchBox({
  value,
  onChange,
  placeholder,
  autoFocus = false,
  compact = false,
}: {
  value: string;
  onChange(value: string): void;
  placeholder: string;
  autoFocus?: boolean;
  compact?: boolean;
}) {
  return (
    <div className="relative">
      <Search
        size={13}
        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
      />
      <input
        type="search"
        autoFocus={autoFocus}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={placeholder}
        placeholder={placeholder}
        className={cn(
          "w-full rounded-xl border border-zinc-200 bg-white pl-8 pr-3 text-label leading-4 font-medium text-zinc-900 outline-none focus:border-[var(--accent-ring)] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100",
          compact ? "py-1" : "py-2",
        )}
      />
    </div>
  );
}

/** Links and images inside a sortable row are natively draggable, so grabbing a
 * row by its body starts an HTML5 drag (a link/image ghost follows the cursor)
 * instead of doing nothing. Reordering is driven by the grip handle and dnd-kit's
 * own pointer sensor, so native drag has no purpose here. `dragstart` bubbles,
 * so suppressing it on the sortable wrapper covers every descendant — including
 * links and images added later. */
export const preventNativeDrag = (event: React.DragEvent): void => event.preventDefault();

export function ImageWithFallback({
  src,
  alt,
  className,
  fit = "cover",
  fallback,
  zoom = false,
}: {
  src?: string;
  alt: string;
  className?: string;
  fit?: "cover" | "contain";
  fallback: React.ReactNode;
  /** Show a larger copy while the pointer rests on the image. */
  zoom?: boolean;
}) {
  const [failed, setFailed] = React.useState(false);
  if (!src || failed) return <>{fallback}</>;
  const image = (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      className={cn(
        "h-full w-full",
        fit === "cover" ? "object-cover" : "object-contain",
        className,
      )}
      onError={() => setFailed(true)}
    />
  );
  return zoom ? <ZoomTip src={src}>{image}</ZoomTip> : image;
}

// A Base UI Switch drawn as the popup's switch. `sm` is sized to sit inside a
// row without growing it. A switch is ink by default; `color` gives it a
// platform's colour instead. It renders a real <button>, so `disabled` is the
// native attribute and the switch takes part in keyboard focus like one.
export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
  size = "md",
  color,
}: {
  checked: boolean;
  onChange(value: boolean): void | Promise<void>;
  label: string;
  disabled?: boolean;
  size?: "sm" | "md";
  color?: string;
}) {
  const small = size === "sm";
  return (
    <Switch.Root
      data-ui="switch"
      checked={checked}
      onCheckedChange={(value) => void onChange(value)}
      disabled={disabled}
      aria-label={label}
      nativeButton
      render={<button type="button" />}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-full bg-zinc-300 p-0.5 outline-none transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-70 dark:bg-zinc-600",
        small ? "h-[18px] w-[31px]" : "h-[22px] w-[38px]",
      )}
      style={checked ? { backgroundColor: color ?? "var(--ink)" } : undefined}
    >
      {/* A CSS transform, not a Motion layout animation: a layout-animated
          element makes Motion measure the page on every update. The thumb starts
          at the inline start, so in RTL it moves left; dir-rtl (styles.css)
          explains why this is not :dir(rtl). */}
      <Switch.Thumb
        className={cn(
          "rounded-full shadow-sm transition-transform duration-200 ease-out motion-reduce:transition-none",
          checked && !color ? "bg-[var(--ink-contrast)]" : "bg-white",
          small
            ? "h-[14px] w-[14px] data-[checked]:translate-x-[13px] dir-rtl:data-[checked]:-translate-x-[13px]"
            : "h-[18px] w-[18px] data-[checked]:translate-x-[16px] dir-rtl:data-[checked]:-translate-x-[16px]",
        )}
      />
    </Switch.Root>
  );
}

export function Pill({
  children,
  tone = "muted",
}: {
  children: React.ReactNode;
  tone?: "muted" | "accent" | "live" | "warning" | "danger" | "outline";
}) {
  const tones = {
    muted: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
    outline: "border border-zinc-200 text-zinc-500 dark:border-zinc-700 dark:text-zinc-400",
    accent: "bg-[var(--accent-soft)] text-[var(--accent-text)]",
    live: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
    warning: "bg-amber-500/12 text-amber-700 dark:text-amber-400",
    danger: "bg-red-500/12 text-red-600 dark:text-red-400",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-meta font-semibold leading-none whitespace-nowrap",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

export function IconButton({
  children,
  label,
  active,
  busy,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  active?: boolean;
  // Working on the last press. It takes no other one, and keeps the keyboard
  // focus that a disabled button would lose.
  busy?: boolean;
  disabled?: boolean;
  onClick(): void;
}) {
  return (
    <Tip label={label}>
      <button
        type="button"
        aria-label={label}
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        onClick={busy ? undefined : onClick}
        disabled={disabled}
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
          disabled
            ? "text-zinc-300 dark:text-zinc-700"
            : active
              ? "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
              : "text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200",
        )}
      >
        {children}
      </button>
    </Tip>
  );
}

export function RemoveRowButton({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <Tip label={label}>
      <button
        type="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors outline-none hover:bg-red-500/10 hover:text-red-600 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-zinc-500 dark:hover:text-red-400"
      >
        <X size={13} />
      </button>
    </Tip>
  );
}

/** The grip. The new dnd-kit wires the activator through a single `handleRef`
 * — there are no `attributes`/`listeners` props to spread any more. */
export function DragHandle({
  handleRef,
  label,
}: {
  handleRef(element: Element | null): void;
  label: string;
}) {
  return (
    <button
      ref={handleRef}
      type="button"
      aria-label={label}
      onClick={(event) => event.stopPropagation()}
      className="flex cursor-grab touch-none items-center justify-center rounded-md text-zinc-300 transition-colors outline-none hover:text-zinc-500 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] active:cursor-grabbing dark:text-zinc-600 dark:hover:text-zinc-400"
      style={{ touchAction: "none", userSelect: "none" }}
    >
      <GripVertical size={16} />
    </button>
  );
}

export function RankInput({
  index,
  count,
  label,
  onMove,
  size,
}: {
  index: number;
  count: number;
  label: string;
  onMove?: (toIndex: number) => void;
  size: "row" | "rail";
}) {
  const [editing, setEditing] = React.useState(false);
  const [value, setValue] = React.useState(String(index + 1));
  const inputRef = React.useRef<HTMLInputElement>(null);
  const skipBlur = React.useRef(false);
  const textClass =
    size === "rail"
      ? "flex w-4 items-center justify-center text-center text-meta font-bold tabular leading-none"
      : "w-4 text-center text-body font-bold tabular";
  const color: React.CSSProperties = { color: "var(--ink-text)" };

  React.useEffect(() => {
    if (!editing) return;
    skipBlur.current = false;
    inputRef.current?.select();
  }, [editing]);

  if (!onMove) {
    return (
      <span className={textClass} style={color}>
        {index + 1}
      </span>
    );
  }

  // Local binding so nested `close` keeps the narrowed non-optional type.
  const move = onMove;

  if (!editing) {
    return (
      <button
        type="button"
        aria-label={`Set rank of ${label}`}
        onClick={(event) => {
          event.stopPropagation();
          setValue(String(index + 1));
          setEditing(true);
        }}
        onPointerDown={(event) => event.stopPropagation()}
        className={cn(
          textClass,
          "rounded-sm outline-none hover:text-zinc-700 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:hover:text-zinc-200",
        )}
        style={color}
      >
        {index + 1}
      </button>
    );
  }

  function close(commit: boolean): void {
    skipBlur.current = !commit;
    setEditing(false);
    if (!commit) return;
    const result = commitRank(value, index, count);
    if (result.action === "move") move(result.toIndex);
  }

  return (
    <input
      ref={inputRef}
      autoFocus
      inputMode="numeric"
      aria-label={`Set rank of ${label}`}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => {
        if (skipBlur.current) {
          skipBlur.current = false;
          return;
        }
        close(true);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close(false);
        } else if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      className={cn(
        textClass,
        "bg-transparent p-0 outline-none focus:ring-1 focus:ring-[var(--accent-ring)]",
      )}
      style={color}
    />
  );
}

/** Collapsible group heading, used to fold the Watchlist under the drops
 * list instead of hiding it behind a tab. `action` is a sibling of the toggle,
 * not a child: the section's own actions belong on its heading, and a button
 * cannot nest inside a button. */
export function SectionHeader({
  label,
  count,
  expanded,
  icon: Icon,
  onToggle,
  action,
  collapsible = true,
}: {
  label: string;
  count: string;
  expanded: boolean;
  icon: LucideIcon;
  onToggle(): void;
  action?: React.ReactNode;
  collapsible?: boolean;
}) {
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        // In a destination of its own the section cannot fold away, so the
        // toggle would be a control that does nothing.
        {...(collapsible ? {} : { disabled: true, tabIndex: -1, "aria-hidden": true })}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 py-1 text-body font-semibold text-zinc-500 outline-none transition-colors hover:text-zinc-800 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-zinc-400 dark:hover:text-zinc-100"
      >
        {collapsible ? (
          <motion.span
            animate={{ rotate: expanded ? 90 : 0 }}
            transition={{ duration: 0.18 }}
            className="flex shrink-0 items-center"
          >
            <ChevronRight size={13} />
          </motion.span>
        ) : null}
        <Icon size={13} className="shrink-0" style={{ color: "var(--accent-text)" }} />
        <span className="truncate">{label}</span>
        <span className="ml-auto shrink-0 tabular text-zinc-400 dark:text-zinc-500">{count}</span>
      </button>
      {action}
    </div>
  );
}

/** How far left a ProgressBar's full-width fill sits, in percent of its own
 * width: the part not done yet. Any progress shows at least a sliver (4%). */
export function progressFillOffset(value: number): number {
  const shown = Math.min(100, Math.max(value, value > 0 ? 4 : 0));
  return shown - 100;
}

export function ProgressBar({
  value,
  size = "md",
  glow = false,
}: {
  value: number;
  size?: "sm" | "md" | "edge";
  glow?: boolean;
}) {
  const edge = size === "edge";
  // Fills in when it appears, except where Motion would not animate either: a
  // bar already there when its AnimatePresence first rendered with
  // initial={false}, such as an open card's bars when the popup opens.
  const fillsIn = React.useContext(PresenceContext)?.initial !== false;
  return (
    <div
      data-ui="progress-track"
      className={cn(
        "w-full overflow-hidden bg-zinc-200/70 dark:bg-zinc-700/60",
        edge ? "h-[2px]" : "rounded-full",
        size === "sm" ? "h-1" : size === "md" ? "h-1.5" : "",
      )}
    >
      <div
        data-progress-fill=""
        data-ui="progress-fill"
        className={cn(
          "lurk-progress h-full w-full",
          fillsIn && "lurk-progress-in",
          !edge && "rounded-full",
        )}
        style={{
          transform: `translateX(${progressFillOffset(value)}%)`,
          backgroundColor: "var(--accent)",
          boxShadow: glow && value > 0 ? "0 0 10px -1px var(--accent-glow)" : undefined,
        }}
      />
    </div>
  );
}

export function EmptyPanel({
  fill = false,
  children,
}: {
  // Centers the message in all the height its container has, with no box of
  // its own: the card around it is the box.
  fill?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      data-empty-panel={fill ? "fill" : ""}
      className={cn(
        "grid place-items-center p-4 text-center text-sm font-semibold text-zinc-400",
        fill
          ? "min-h-full"
          : "min-h-24 rounded-2xl border border-dashed border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900",
      )}
    >
      {children}
    </div>
  );
}

/** What an empty list asks for: why it is empty, and the button that starts
 * filling it. */
export function EmptyPanelAction({
  message,
  label,
  onClick,
  attributes,
}: {
  message: string;
  label: string;
  onClick(): void;
  attributes?: Readonly<Record<`data-${string}`, string>>;
}) {
  return (
    <div className="flex flex-col items-center gap-3">
      <p className="max-w-xs text-balance">{message}</p>
      <button
        {...attributes}
        type="button"
        onClick={onClick}
        className="inline-flex items-center gap-1 rounded-lg bg-[var(--ink)] px-3 py-1.5 text-label leading-4 font-semibold text-[var(--ink-contrast)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface)]"
      >
        <Plus size={13} aria-hidden /> {label}
      </button>
    </div>
  );
}

export function CompactRow({
  avatar,
  avatarImageUrl,
  avatarStyle,
  index,
  rankLabel,
  rankCount,
  onRankMove,
  title,
  titleHref,
  subtitle,
  trailing,
  dragHandle,
  isOverlay = false,
  dimmed = false,
}: {
  avatar: string;
  avatarImageUrl?: string;
  avatarStyle: React.CSSProperties;
  // The rank/drag affordances are optional together: a list whose order carries
  // no meaning (the exclude-mode category denylist) renders neither, rather than
  // showing a rank box and a drag handle that reorder nothing.
  index?: number;
  rankLabel?: string;
  rankCount?: number;
  onRankMove?(toIndex: number): void;
  title: string;
  titleHref?: string;
  subtitle?: React.ReactNode;
  trailing: React.ReactNode;
  dragHandle?: React.ReactNode;
  isOverlay?: boolean;
  dimmed?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-xl border bg-white px-2 py-2 dark:bg-zinc-900",
        isOverlay
          ? "border-transparent shadow-2xl shadow-black/25"
          : "border-zinc-200 shadow-sm dark:border-zinc-800",
        dimmed && "opacity-40",
      )}
    >
      {dragHandle}
      {index === undefined ? null : (
        <RankInput
          index={index}
          count={rankCount ?? 0}
          label={rankLabel ?? title}
          onMove={onRankMove}
          size="row"
        />
      )}
      <span
        className={cn(
          "flex h-8 w-8 shrink-0 items-center justify-center text-body font-bold",
          avatarImageUrl ? "overflow-hidden rounded-lg" : "rounded-full",
        )}
        style={avatarStyle}
      >
        <ImageWithFallback src={avatarImageUrl} alt="" fit="cover" fallback={avatar} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {titleHref ? (
          <a
            href={titleHref}
            target="_blank"
            rel="noreferrer"
            className="truncate text-title font-medium leading-tight text-zinc-900 outline-none hover:text-[var(--accent-text)] hover:underline focus-visible:text-[var(--accent-text)] dark:text-zinc-100"
          >
            {title}
          </a>
        ) : (
          <span className="truncate text-title font-medium leading-tight text-zinc-900 dark:text-zinc-100">
            {title}
          </span>
        )}
        {subtitle ? (
          <span className="truncate text-body leading-tight text-zinc-500 dark:text-zinc-400">
            {subtitle}
          </span>
        ) : null}
      </span>
      {trailing}
    </div>
  );
}

/** The page's own zoom (zoom.css), from an element's computed style. A rect is
 * a length on screen: divide it by this for a length in the element's own CSS
 * pixels. Read from the property, not currentCSSZoom, which WebKit, the desktop
 * app's engine, does not have. */
export function pageZoom(style: CSSStyleDeclaration): number {
  return Number.parseFloat(style.getPropertyValue?.("--window-zoom")) || 1;
}

/** Bring an element to the top of the popup's scrolling panel, and nothing else.
 *
 * `scrollIntoView` scrolls every scrollable ancestor, including ones a script
 * may scroll though a user cannot — the popup frame and the extension page
 * itself — so jumping to a Settings group used to shift the whole popup out of
 * its window. This moves only the panel marked `data-scroll-panel`, or the
 * popup rail's own entries. */
export function scrollIntoPanel(
  element: Element | null | undefined,
  behavior: ScrollBehavior = "auto",
): void {
  const panel = element?.closest<HTMLElement>("[data-scroll-panel], [data-rail-entries]");
  if (!element || !panel) return;
  // Honour scroll-margin-top, so a target below a sticky header lands under it.
  const style = getComputedStyle(element);
  const margin = Number.parseFloat(style.scrollMarginTop) || 0;
  const distance = element.getBoundingClientRect().top - panel.getBoundingClientRect().top;
  const top = distance / pageZoom(style) + (panel.scrollTop || 0) - margin;
  panel.scrollTo?.({ top: Math.max(0, top), behavior });
}
