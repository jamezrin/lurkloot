/** The platform's hidden Completed list after hiding or showing `ids`.
 *
 * Only ids of campaigns that are finished now are kept: one that became
 * incomplete again, or that the platform no longer reports, drops out on this
 * save, so the list never grows past what Completed has shown. */
export function setCompletedHidden(
  stored: readonly string[],
  finishedIds: ReadonlySet<string>,
  ids: readonly string[],
  hidden: boolean,
): string[] {
  const kept = stored.filter((id) => finishedIds.has(id));
  if (!hidden) return kept.filter((id) => !ids.includes(id));
  return [...new Set([...kept, ...ids.filter((id) => finishedIds.has(id))])];
}
