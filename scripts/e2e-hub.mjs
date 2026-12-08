// End-to-end test for a table opened from the House Tandem games hub on a TV (src/hub/).
// Usage: node scripts/e2e-hub.mjs [baseUrl]
// Expects `npm run preview` (wrangler dev) to be serving baseUrl.
//
// The hub's pad relay and the hub's pages are stood in for here (nothing reaches
// play.housetandem.com or its relay):
// 1. The TV opens the game with the hub's room in the fragment: no name prompt,
//    "← Games" shows, and the hub's first phone (only) is sent this table's phone link.
// 2. That phone connects as the TV player's phone controller; its Menu moves the
//    focus ring on the TV and presses buttons (the 📱 sheet opens, Back closes it).
// 3. Keyboard arrows move the same focus ring on the TV.
// 4. "← Games" on the phone sends the phone to the hub's phone page and the TV back to the hub.
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const HUB = "https://play.housetandem.com/";
const ROOM = { code: "HUBTEST", hostKey: "0123456789abcdef0123456789abcdef", shared: "fedcba9876543210fedcba9876543210" };
const fail = (msg) => {
  throw new Error(msg);
};
const poll = { polling: 200 };

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"],
});
const errors = [];
const watch = (page, label) => {
  page.on("pageerror", (e) => errors.push(`[${label}] ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !/ERR_|status of 4/.test(m.text()) && errors.push(`[${label}] console: ${m.text()}`));
};

/** The hub's pages, stood in for: record where each browser was sent. */
async function fakeHubPages(ctx, visits) {
  await ctx.route("https://play.housetandem.com/**", (route) => {
    visits.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>hub</title>hub" });
  });
}

try {
  // ---- 1. The TV, handed the hub's room ----
  const tvCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const tvVisits = [];
  await fakeHubPages(tvCtx, tvVisits);
  const padFrames = [];
  // The hub's pad relay: two hub phones are connected; the game should send only the first one.
  await tvCtx.routeWebSocket(/tandemonium-remote\.housetandem\.com\/pad/, (ws) => {
    const url = new URL(ws.url());
    if (url.searchParams.get("code") !== ROOM.code || url.searchParams.get("k") !== ROOM.hostKey) fail(`pad relay opened with ${url}`);
    ws.onMessage((m) => padFrames.push(JSON.parse(String(m))));
    ws.send(JSON.stringify({ type: "phone-controller-joined", phoneController: 1 }));
    ws.send(JSON.stringify({ type: "phone-controller-joined", phoneController: 3 }));
    ws.send(JSON.stringify({ type: "relay" }));
  });
  const tv = await tvCtx.newPage();
  watch(tv, "tv");
  await tv.goto(`${base}/?nomotion&debug#play=1.${ROOM.code}.${ROOM.hostKey}.${ROOM.shared}`);
  await tv.waitForFunction(() => window.dice?.room?.players?.length > 0, null, { timeout: 30_000, ...poll });
  if (await tv.$("#name-prompt:not([hidden])")) fail("the TV asked for a name");
  const tvName = await tv.evaluate(() => window.dice.room.players[0].name);
  if (tvName !== "TV") fail(`TV player is named ${tvName}`);
  if (tv.url().includes("play=")) fail(`the hand-off stayed in the address: ${tv.url()}`);
  if (!(await tv.isVisible("#games-btn"))) fail("no ← Games button");
  const deadline = Date.now() + 10_000;
  while (!padFrames.some((f) => f.type === "phone-controller-key") && Date.now() < deadline) await tv.waitForTimeout(100);
  const gos = padFrames.filter((f) => f.type === "to-phone-controller");
  if (gos.length !== 1 || gos[0].phoneController !== 1 || gos[0].msg?.type !== "go") fail(`hub phones sent: ${JSON.stringify(gos)}`);
  const link = gos[0].msg.url;
  if (!link.startsWith(`${base}/phone?`) || !link.includes("#k=")) fail(`bad phone link ${link}`);
  console.log("TV took the hand-off; first hub phone sent to", link.replace(/#k=.*/, "#k=…"));

  // ---- 2. The phone controller and its Menu ----
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const phoneVisits = [];
  await fakeHubPages(phoneCtx, phoneVisits);
  const phone = await phoneCtx.newPage();
  watch(phone, "phone");
  await phone.goto(link);
  await phone.click("#pc-connect");
  await tv.waitForFunction(() => window.dice.room.players[0].phoneControllerAvailable === true, null, { timeout: 15_000, ...poll });
  await phone.waitForSelector("#pc-menu:not([hidden])", { timeout: 10_000 });
  await phone.click("#pc-menu");
  await phone.waitForSelector("#pc-nav:not([hidden])");
  await phone.waitForSelector("#pc-games:not([hidden])", { timeout: 5_000 });

  const focused = () => tv.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
  const ring = () => tv.evaluate(() => !!document.activeElement?.classList.contains("nav-focus"));
  // First press focuses the lobby's main button (Start game).
  await phone.click('[data-nav="down"]');
  await tv.waitForFunction(() => document.activeElement?.id === "start", null, { timeout: 5_000, ...poll });
  if (!(await ring())) fail("no focus ring on the TV");
  await tv.screenshot({ path: "scripts/out/hub-tv-focus.png" });
  await phone.click('[data-nav="up"]');
  await tv.waitForFunction(() => document.activeElement?.id === "target", null, { timeout: 5_000, ...poll });
  console.log("phone Menu moves the TV focus: start → target");
  // Find the 📱 button by moving up into the top bar and right, then OK opens the sheet; Back closes it.
  for (const a of ["up", "right", "right", "right"]) {
    await phone.click(`[data-nav="${a}"]`);
    await tv.waitForTimeout(150);
    if ((await focused()) === "phone-controller-btn") break;
  }
  if ((await focused()) !== "phone-controller-btn") fail(`couldn't reach 📱 (at ${await focused()})`);
  await phone.click('[data-nav="ok"]');
  await tv.waitForSelector("#phone-sheet:not([hidden])", { timeout: 5_000 });
  await phone.click('[data-nav="back"]');
  await tv.waitForSelector("#phone-sheet", { state: "hidden", timeout: 5_000 });
  console.log("phone OK opened the 📱 sheet on the TV, Back closed it");

  // ---- 3. Keyboard on the TV ----
  await tv.click("#stage", { position: { x: 5, y: 400 } }).catch(() => {});
  await tv.evaluate(() => document.activeElement?.blur());
  await tv.keyboard.press("ArrowDown");
  if (!["start", "target"].includes(await focused())) fail(`ArrowDown focused ${await focused()}`);
  console.log("TV arrow keys move focus:", await focused());

  // ---- 4. ← Games from the phone ----
  await phone.click("#pc-nav-close");
  await phone.waitForSelector("#pc-nav", { state: "hidden" });
  await phone.click("#pc-menu");
  await phone.click("#pc-games");
  // A request never carries the fragment, so read where each page ended up.
  await tv.waitForURL((u) => u.href.startsWith(HUB), { timeout: 8_000 });
  await phone.waitForURL((u) => u.href.startsWith(HUB + "phone"), { timeout: 8_000 });
  if (!tv.url().includes(`#play=1.${ROOM.code}.`)) fail(`TV went to ${tv.url()}`);
  if (!phone.url().includes(`code=${ROOM.code}`) || !phone.url().endsWith(`#k=${ROOM.shared}`)) fail(`phone went to ${phone.url()}`);
  if (!tvVisits.length || !phoneVisits.length) fail("the hub pages were not asked for");
  console.log("← Games: TV back to the hub with its room, phone to the hub's phone page");

  if (errors.length) fail(`page errors:\n${errors.join("\n")}`);
  console.log("e2e hub: OK");
} finally {
  await browser.close();
}
