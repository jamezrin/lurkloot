/** Reads an on/off variable; undefined when it is unset or blank. Anything but
 * an answer is refused, so a typo neither goes unnoticed nor is guessed at. */
export function readSwitch(name: string, value: string | undefined): boolean | undefined {
  switch (value?.trim().toLowerCase() ?? "") {
    case "1":
    case "true":
      return true;
    case "0":
    case "false":
      return false;
    case "":
      return undefined;
    default:
      throw new Error(`${name} must be 1 or 0`);
  }
}
