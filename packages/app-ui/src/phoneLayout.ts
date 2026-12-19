/** When the app uses its phone layout: a menu drawer and a bar of the main
 * pages instead of the sidebar. A narrow screen gets it, and so does a short
 * one, such as a phone held sideways, which is wide enough for the sidebar but
 * too short for its entries and the window's header above the content.
 *
 * styles.css repeats this query for the drawer's styles; a test keeps the two
 * the same. */
export const PHONE_LAYOUT_QUERY = "(max-width: 600px), (max-height: 500px)";
