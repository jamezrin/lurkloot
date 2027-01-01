import type { PlaybackControl } from "@lurkloot/shared/messages";

// Whether the farming page this runs in plays for nobody: Lurkloot's own tab,
// either out of sight or in front only because Lurkloot put it there, and the
// user has not taken it over. A tab of the user's, a farming tab the user looks
// at and a background that does not answer are all attended. Only for the
// ISOLATED world: the keep-alive spoofs `document.hidden` in the page's own.
export function isUnattended(control: PlaybackControl | undefined): boolean {
  return Boolean(control?.ownTab && (document.hidden || control.broughtToFront) && !takenOver());
}

// Nobody but the user can click or type in the page, and from then on it is
// theirs until the next load, in sight or not: they may have picked a quality,
// or listen to it. Picture-in-picture shows the video of a hidden tab. Firefox
// does not tell a page about its own.
function takenOver(): boolean {
  return (
    (navigator.userActivation?.hasBeenActive ?? false) || document.pictureInPictureElement != null
  );
}
