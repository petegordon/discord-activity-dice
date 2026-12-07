// End-to-end test for phone as controller (PHONE-CONTROLLER.md).
// Usage: node scripts/e2e-phone-controller.mjs [baseUrl] [relay|peerjs]
// Expects `npm run preview` (wrangler dev) to be serving baseUrl.
//
// 1. A phone controller opened before anyone is at the table must not become host
//    or a player: the first player to arrive runs the table.
// 2. Bob (desktop, no motion) connects a phone; the phone throws for him with
//    synthetic DeviceMotion shakes and flicks, while Alice uses Quick roll.
// 3. Alice, who runs the table, leaves; Bob takes over and his phone keeps working.
// 4. "New link" on the table makes the old phone link stop working.
//
// "Runs the table" is `room.canControl` (src/net/room.ts). In a peer-to-peer room
// that is the host. In a relay room the relay is the host and no player ever is,
// so it is the earliest-joined player (`room.ownerId`).
// 5. The page's old address, /remote, still gets a phone to the page (the Worker redirects it).
import { chromium } from "playwright-core";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const transport = process.argv[3] ?? "relay";
const room = `RMT${Date.now().toString(36).toUpperCase()}`;
const outDir = "scripts/out";
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"],
});
const errors = [];
const watch = (page, label) => {
  page.on("pageerror", (e) => errors.push(`[${label}] ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !/is taken|Aborting|Could not connect to peer|ERR_|status of 4/.test(m.text()) && errors.push(`[${label}] console: ${m.text()}`));
};
const fail = (msg) => {
  throw new Error(msg);
};
const poll = { polling: 200 };

async function table(name) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  await ctx.addInitScript((n) => localStorage.setItem("dice.name", n), name);
  const page = await ctx.newPage();
  watch(page, name);
  await page.goto(`${base}/?room=${room}&t=${transport}&nomotion&debug`);
  await page.waitForFunction(() => window.dice?.room?.players?.length > 0, null, { timeout: 30_000, ...poll }).catch(async (e) => {
    console.log(name, "never joined; status:", await page.textContent("#status"), "canControl:", await page.evaluate(() => window.dice?.room?.canControl));
    throw e;
  });
  return page;
}

/** A phone: touch, mobile viewport, and a steady stream of DeviceMotion events we can steer. */
async function phone(url, label) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => {
    // Headless Chrome has no DeviceMotionEvent; a stand-in with the same fields is enough for our reader.
    if (typeof DeviceMotionEvent === "undefined") {
      window.DeviceMotionEvent = class extends Event {
        constructor(type, init = {}) {
          super(type);
          Object.assign(this, { acceleration: null, accelerationIncludingGravity: null, rotationRate: null, interval: 16 }, init);
        }
      };
    }
    window.__motion = { x: 0, y: 0, z: 0, rot: 0 };
    setInterval(() => {
      const m = window.__motion;
      window.dispatchEvent(
        new DeviceMotionEvent("devicemotion", {
          acceleration: { x: m.x, y: m.y, z: m.z },
          accelerationIncludingGravity: { x: m.x, y: m.y + 9.8, z: m.z },
          rotationRate: { alpha: m.rot, beta: 0, gamma: 0 },
          interval: 16,
        }),
      );
    }, 16);
  });
  const page = await ctx.newPage();
  watch(page, label);
  await page.goto(url);
  await page.click("#pc-connect");
  return page;
}

/** Hold the cup, shake, then flick the phone forward; the flick alone throws. */
async function shakeAndFlick(page) {
  await page.waitForSelector("#zone.mine", { timeout: 15_000 });
  const sub = await page.textContent("#zone .zone-sub");
  if (!/Shake your phone/.test(sub)) fail(`phone isn't using motion: "${sub}"`);
  const box = await page.locator("#zone").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 30; i++) {
      window.__motion = { x: i % 2 ? 16 : -16, y: i % 2 ? -6 : 6, z: 0, rot: 400 };
      await sleep(20);
    }
    window.__motion = { x: 0, y: 0, z: -32, rot: 300 };
    await sleep(64);
    window.__motion = { x: 0, y: 0, z: 0, rot: 0 };
    await sleep(260);
  });
  // The flick, not the release, should have thrown: the cup is no longer held.
  const flicked = !(await page.$("#zone.holding"));
  await page.mouse.up();
  return flicked;
}

const selfId = (page) => page.evaluate(() => window.dice.self.id);
const game = (page) => page.evaluate(() => window.dice.room.game);

try {
  // ---- 1. A phone controller that shows up first never becomes host ----
  const early = await phone(`${base}/phone?room=${room}&t=${transport}&debug#k=${randomBytes(16).toString("hex")}`, "early-phone");
  await early.waitForTimeout(1500);
  const alice = await table("Alice");
  await alice.waitForFunction(() => window.dice.room.canControl && window.dice.room.ownerId === window.dice.self.id, null, { timeout: 30_000, ...poll });
  const first = await alice.evaluate(() => ({ serverHosted: window.dice.room.serverHosted, isHost: window.dice.room.isHost, players: window.dice.room.players.length }));
  if (first.serverHosted !== (transport === "relay")) fail(`a ${transport} room should ${transport === "relay" ? "" : "not "}be hosted by the relay`);
  if (first.isHost === first.serverHosted) fail("exactly one of the relay and the first player should be host");
  if (first.players !== 1) fail(`the early phone controller counts as a player (${first.players} players)`);
  await early.waitForSelector("#pc-message:not([hidden])", { timeout: 15_000 });
  console.log(`unbound phone controller first: Alice runs the table (${first.serverHosted ? "the relay is host" : "she is host"}), phone says:`, await early.textContent("#pc-msg-title"));
  await early.context().close();

  // ---- 2. Bob (not the host) connects a phone from the lobby and plays with it ----
  const bob = await table("Bob");
  await alice.waitForFunction(() => window.dice.room.players.length === 2, null, { timeout: 30_000, ...poll });
  await bob.click("#lobby-phone");
  await bob.waitForSelector("#phone-sheet:not([hidden]) #phone-sheet-qr svg", { timeout: 5_000 });
  const link = (await bob.textContent("#phone-sheet-link")).trim();
  if (!link.includes("/phone?") || !link.includes("#k=")) fail(`bad link ${link}`);
  await bob.screenshot({ path: `${outDir}/phone-controller-${transport}-sheet.png` });

  const phonePage = await phone(link, "phone");
  const bobId = await selfId(bob);
  // Bob's phone controller is Available (or not), as that page's table sees it.
  const phoneControllerAvailable = (page, want) =>
    page.waitForFunction(([id, w]) => window.dice.room.players.find((p) => p.id === id)?.phoneControllerAvailable === w, [bobId, want], { timeout: 30_000, ...poll });
  await phoneControllerAvailable(bob, true);
  await phoneControllerAvailable(alice, true); // everyone sees the 📱 badge
  await bob.waitForSelector("#phone-sheet", { state: "hidden", timeout: 5_000 });
  if (phonePage.url().includes("#")) fail("the phone kept the key in the address bar");

  // Optional throw calibration on the phone: one shake, three gentle throws straight ahead.
  await phonePage.waitForSelector("#pc-cal:not([hidden])", { timeout: 10_000 });
  await phonePage.click("#pc-cal");
  await phonePage.click(".cal-layer .cal-btn.primary"); // Start
  await phonePage.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 140 && document.querySelector(".cal-pad")?.hidden; i++) {
      window.__motion = { x: i % 2 ? 7 : -7, y: 0, z: 0, rot: 200 };
      await sleep(20);
    }
    window.__motion = { x: 0, y: 0, z: 0, rot: 0 };
  });
  for (let i = 0; i < 3; i++) {
    const pad = await phonePage.locator(".cal-pad").boundingBox();
    await phonePage.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 2);
    await phonePage.mouse.down();
    await phonePage.evaluate(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      window.__motion = { x: 0, y: 0, z: -11, rot: 0 };
      await sleep(100);
      window.__motion = { x: 0, y: 0, z: 11, rot: 0 };
      await sleep(100);
      window.__motion = { x: 0, y: 0, z: 0, rot: 0 };
      await sleep(80);
    });
    await phonePage.mouse.up();
    await phonePage.waitForTimeout(150);
  }
  await phonePage.waitForFunction(() => document.querySelector(".cal-title")?.textContent?.includes("Calibrated"), null, { timeout: 5_000, ...poll });
  const profile = await phonePage.evaluate(() => JSON.parse(localStorage.getItem("dice.throwProfile")));
  console.log("calibrated:", JSON.stringify({ forward: profile.forward.map((x) => +x.toFixed(2)), flickPeak: +profile.flickPeak.toFixed(1), throwSpeed: +profile.throwSpeed.toFixed(2) }));
  await phonePage.screenshot({ path: `${outDir}/phone-controller-${transport}-calibrated.png` });
  await phonePage.click(".cal-layer .cal-btn.primary"); // Done

  await alice.selectOption("#target", "21");
  await alice.click("#start");

  /** Play until the phone has thrown `target` more times; others use Quick roll. */
  let phoneThrows = 0;
  async function play(tables, target) {
    for (let i = 0; i < 80 && phoneThrows < target; i++) {
      await bob.waitForFunction(() => window.dice.room.game.phase === "awaitingThrow", null, { timeout: 15_000, ...poll });
      const g = await game(bob);
      const prev = g.history[0]?.rollId ?? null;
      const bobTurn = g.shooterId === bobId;
      if (bobTurn) {
        await bob.waitForFunction(() => document.querySelector("#zone .zone-title")?.textContent === "SHAKE YOUR PHONE", null, { timeout: 15_000, ...poll });
        if (!(await bob.isHidden("#use-phone"))) fail("table still offers phone as controller while the phone controller is connected");
        if (phoneThrows === 0) await bob.screenshot({ path: `${outDir}/phone-controller-${transport}-table-turn.png` });
        if (!(await shakeAndFlick(phonePage))) fail("the flick didn't throw");
        await phonePage.waitForFunction(() => document.querySelector("#zone .zone-title")?.textContent === "Rolling…", null, { timeout: 5_000, ...poll });
      } else {
        const shooter = tables.find((t) => t.id === g.shooterId);
        await shooter.page.waitForSelector("#quick-roll:not([hidden])", { timeout: 15_000 });
        await shooter.page.click("#quick-roll");
      }
      await Promise.all(
        tables.map((t) => t.page.waitForFunction((pr) => window.dice.room.game.history[0]?.rollId !== pr && !window.dice.scene.isRolling, prev, { timeout: 20_000, ...poll })),
      );
      if (bobTurn) {
        const last = (await game(bob)).history[0];
        if (last.shooter !== bobId) fail("phone throw was credited to someone else");
        await phonePage.waitForSelector("#pc-callout.show", { timeout: 6_000 });
        const callout = await phonePage.textContent("#pc-callout .callout-main");
        console.log(`phone throw ${++phoneThrows}: ${last.faces.join("+")} -> phone shows "${callout}"`);
        if (phoneThrows === 1) await phonePage.screenshot({ path: `${outDir}/phone-controller-${transport}-phone.png` });
      }
    }
    if (phoneThrows < target) fail(`only ${phoneThrows} phone throws`);
  }
  const both = [
    { id: await selfId(alice), page: alice },
    { id: bobId, page: bob },
  ];
  await play(both, 2);
  const [ga, gb] = await Promise.all([game(alice), game(bob)]);
  if (JSON.stringify(ga.scores) !== JSON.stringify(gb.scores)) fail("tables disagree on scores");

  // ---- 3. Alice, who runs the table, leaves; Bob takes over and his phone keeps working ----
  await alice.context().close();
  await bob.waitForFunction(() => window.dice.room.canControl && window.dice.room.players.length === 1, null, { timeout: 60_000, ...poll });
  await phoneControllerAvailable(bob, true);
  console.log("Alice left: Bob runs the table, phone controller still bound");
  await play([{ id: bobId, page: bob }], 3);

  // ---- 4. New link revokes the old one ----
  await bob.click("#phone-controller-btn");
  await bob.click("#phone-sheet-new");
  await phonePage.waitForSelector("#pc-message:not([hidden])", { timeout: 10_000 });
  console.log("after New link, old phone says:", await phonePage.textContent("#pc-msg-title"));
  await phoneControllerAvailable(bob, false);

  // ---- 5. The page's old address: the Worker redirects /remote, with its query string, to /phone ----
  await bob.waitForFunction((old) => document.querySelector("#phone-sheet-link")?.textContent?.trim() !== old, link, { timeout: 5_000, ...poll });
  const newLink = (await bob.textContent("#phone-sheet-link")).trim();
  const oldAddress = newLink.replace("/phone?", "/remote?");
  if (oldAddress === newLink) fail(`no /phone? in ${newLink}`);
  const viaOldAddress = await phone(oldAddress, "phone-old-address");
  await phoneControllerAvailable(bob, true);
  const landed = new URL(viaOldAddress.url());
  if (landed.pathname !== "/phone" || landed.searchParams.get("room") !== room) fail(`the old address ended up at ${landed.pathname}${landed.search}`);
  console.log("old /remote link: redirected to", landed.pathname + landed.search, "and the phone connected for Bob");

  console.log("errors:", errors.length ? errors : "none");
  await browser.close();
  process.exit(errors.length ? 1 : 0);
} catch (e) {
  console.log("FAILED:", e.message.split("\n")[0], "at line", (e.stack.match(/e2e-phone-controller\.mjs:(\d+)/) ?? [])[1]);
  console.log("errors:", errors);
  await browser.close();
  process.exit(2);
}
