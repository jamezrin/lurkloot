// What the cookie-backed background transports share. The requests themselves
// belong to each platform: platforms/twitch/transport.ts (GQL) and
// platforms/kick/transport.ts (the site's API). They hold no tab state, so every
// host can use them: the extension binds them to chrome.cookies and the
// page-captured integrity token, the CLI to its auth store. Kept apart from tab
// code (#598) so tabless hosts never import it.

export interface CookieApi {
  cookies?: {
    get(details: { url: string; name: string }): Promise<{ value?: string } | null | undefined>;
  };
}
