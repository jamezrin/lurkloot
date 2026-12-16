// Loaded only by the smoke-test process. Keep fake accounts completely offline.
const { Socket } = require("node:net");
Socket.prototype.connect = () => {
  throw new Error("Unexpected outbound socket in Android smoke test");
};
let polls = 0;
globalThis.fetch = async (url, init) => {
  if (/^https:\/\/kick\.com\/api\/tv\/link\/authenticate\/[A-F0-9-]+$/.test(url)) {
    if (init.method !== "POST" || !/^\d{6}$/.test(JSON.parse(init.body).key)) {
      throw new Error("Invalid link request");
    }
    return ++polls === 1
      ? Response.json({ message: "Invalid setup UUID and Key" }, { status: 403 })
      : Response.json({ token: "fixture-session" });
  }
  if (
    url === "https://kick.com/api/v1/user"
    && new Headers(init.headers).get("authorization") === "Bearer fixture-session"
  ) {
    return Response.json({ id: 12345, username: "fixture" });
  }
  throw new Error("No fixture for this request");
};
