import vendoredHandoff from "../src/hub/play-handoff.js?raw";
import { describe, expect, it } from "vitest";
import { keyIsOurs } from "../src/hub/focus";
import { decideHubSession, HUB_SESSION_KEY, startHubSession } from "../src/hub/hubSession";
import { keyAction, nextTile } from "../src/hub/nav.js";
import { backToGamesUrl, handoffFragment, hubPhoneUrl, isAllowedPhoneUrl, PLAY_HUB, type HubRoom } from "../src/hub/play-handoff.js";
import type { Envelope, Msg, Target } from "../src/net/protocol";
import { isEnvelope } from "../src/net/protocol";
import { Room } from "../src/net/room";
import { Emitter, type Transport, type TransportEvents } from "../src/net/transport";
import { PHONE_CONTROLLER_ROLE, readPairMsg, type PairMsg } from "../src/net/wire";
import { pairRecipients } from "../worker/src/phoneControllers";
import type { Attachment } from "../worker/src/wire";

const ROOM: HubRoom = { code: "ABCD", hostKey: "0123456789abcdef0123456789abcdef", shared: "fedcba9876543210fedcba9876543210" };
const STAGING_HUB = "https://play-hub-site-staging.pete-872.workers.dev/";

describe("vendored hub files", () => {
  it("play-handoff.js is byte-for-byte the lab's handoff.js when the lab is checked out beside this repo", () => {
    const lab = Object.values(import.meta.glob<string>("../../tandemonium-controller-lab/play/site/handoff.js", { query: "?raw", import: "default", eager: true }));
    if (!lab.length) return; // no lab checkout here (CI)
    expect(vendoredHandoff).toBe(lab[0]);
  });
});

describe("hand-off at startup", () => {
  it("a room in the address is fresh and remembers the hub that opened it", () => {
    expect(decideHubSession(ROOM, null, STAGING_HUB + "?x=1")).toEqual({ room: ROOM, hub: STAGING_HUB, fresh: true });
  });

  it("falls back to the live hub for any other referrer", () => {
    expect(decideHubSession(ROOM, null, "https://evil.example/")).toEqual({ room: ROOM, hub: PLAY_HUB, fresh: true });
    expect(decideHubSession(ROOM, null, "")).toEqual({ room: ROOM, hub: PLAY_HUB, fresh: true });
  });

  it("a reload uses the tab's stored room, not fresh, so the hub's phones aren't sent again", () => {
    const stored = JSON.stringify({ room: ROOM, hub: STAGING_HUB });
    expect(decideHubSession(null, stored, "")).toEqual({ room: ROOM, hub: STAGING_HUB, fresh: false });
  });

  it("a room in the address wins over a stored one", () => {
    const other = { ...ROOM, code: "WXYZ" };
    expect(decideHubSession(ROOM, JSON.stringify({ room: other, hub: PLAY_HUB }), "")?.room).toEqual(ROOM);
  });

  it("ignores bad or missing storage, and a stored hub that isn't a hub", () => {
    expect(decideHubSession(null, null, "")).toBeNull();
    expect(decideHubSession(null, "{not json", "")).toBeNull();
    expect(decideHubSession(null, JSON.stringify({ room: { code: "x" } }), "")).toBeNull();
    expect(decideHubSession(null, JSON.stringify({ room: ROOM, hub: "https://evil.example/" }), "")?.hub).toBe(PLAY_HUB);
  });

  it("startHubSession takes the fragment out of the address and stores the room for the tab", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const replaced: string[] = [];
    const g = globalThis as { location?: unknown; history?: unknown };
    const saved = { location: g.location, history: g.history };
    g.location = { hash: "#" + handoffFragment(ROOM), pathname: "/", search: "?room=QQQQ" };
    g.history = { state: null, replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) };
    try {
      const s = startHubSession(storage, PLAY_HUB);
      expect(s).toEqual({ room: ROOM, hub: PLAY_HUB, fresh: true });
      expect(replaced).toEqual(["/?room=QQQQ"]);
      expect(JSON.parse(store.get(HUB_SESSION_KEY)!)).toEqual({ room: ROOM, hub: PLAY_HUB });
      // The reload: no fragment any more, the stored room comes back, not fresh.
      g.location = { hash: "", pathname: "/", search: "?room=QQQQ" };
      expect(startHubSession(storage, "")).toEqual({ room: ROOM, hub: PLAY_HUB, fresh: false });
    } finally {
      Object.assign(g, saved);
    }
  });

  it("back to the games: the TV and phone addresses keep the hub room", () => {
    expect(backToGamesUrl(ROOM, STAGING_HUB)).toBe(`${STAGING_HUB}#${handoffFragment(ROOM)}`);
    expect(hubPhoneUrl(ROOM, PLAY_HUB)).toBe(`https://play.housetandem.com/phone?code=ABCD#k=${ROOM.shared}`);
    expect(isAllowedPhoneUrl(hubPhoneUrl(ROOM, STAGING_HUB), "https://dice.housetandem.com")).toBe(true);
    expect(isAllowedPhoneUrl("https://evil.example/phone", "https://dice.housetandem.com")).toBe(false);
  });
});

describe("TV menu focus", () => {
  // A lobby: [target select] [Start] below it, and the top bar's buttons along the top.
  const rects = [
    { x: 100, y: 300, w: 200, h: 40 }, // 0 select
    { x: 100, y: 360, w: 200, h: 50 }, // 1 Start
    { x: 700, y: 10, w: 80, h: 40 }, // 2 ← Games
    { x: 800, y: 10, w: 40, h: 40 }, // 3 📱
  ];

  it("moves to the nearest control in that direction, or stays put", () => {
    expect(nextTile(rects, 0, "down")).toBe(1);
    expect(nextTile(rects, 1, "up")).toBe(0);
    expect(nextTile(rects, 0, "up")).toBe(2);
    expect(nextTile(rects, 2, "right")).toBe(3);
    expect(nextTile(rects, 3, "right")).toBe(3);
    expect(nextTile(rects, 1, "down")).toBe(1);
    expect(nextTile(rects, 1, "sideways")).toBe(1);
  });

  it("takes keys only where they don't belong to a text field, a select or a focused button", () => {
    const ours = (key: string, focused: Parameters<typeof keyIsOurs>[2]) => keyIsOurs(keyAction(key), key, focused);
    expect(ours("ArrowDown", "none")).toBe(true);
    expect(ours("Enter", "none")).toBe(true);
    expect(ours("Escape", "none")).toBe(true);
    expect(ours("a", "none")).toBe(false);
    // A text field keeps typing, left/right and Enter (its form submits); up/down/Escape leave it.
    expect(ours("ArrowLeft", "text")).toBe(false);
    expect(ours(" ", "text")).toBe(false);
    expect(ours("Backspace", "text")).toBe(false);
    expect(ours("Enter", "text")).toBe(false);
    expect(ours("ArrowUp", "text")).toBe(true);
    expect(ours("Escape", "text")).toBe(true);
    // A select keeps up/down for its value.
    expect(ours("ArrowDown", "select")).toBe(false);
    expect(ours("ArrowRight", "select")).toBe(true);
    // Enter / Space on a button is the browser's own click.
    expect(ours("Enter", "other")).toBe(false);
    expect(ours("ArrowLeft", "other")).toBe(true);
    expect(ours("Backspace", "other")).toBe(false);
  });
});

describe("messages between a screen and its phone controller", () => {
  it("a phone controller may send nav and games, nothing else", () => {
    expect(readPairMsg({ t: "nav", a: "up" }, true)).toEqual({ t: "nav", a: "up" });
    expect(readPairMsg({ t: "nav", a: "ok", extra: 1 }, true)).toEqual({ t: "nav", a: "ok" });
    expect(readPairMsg({ t: "games" }, true)).toEqual({ t: "games" });
    expect(readPairMsg({ t: "nav", a: "jump" }, true)).toBeNull();
    expect(readPairMsg({ t: "nav" }, true)).toBeNull();
    expect(readPairMsg({ t: "go", url: "https://play.housetandem.com/" }, true)).toBeNull();
    expect(readPairMsg({ t: "tv-info", hub: true }, true)).toBeNull();
  });

  it("a screen may send go and tv-info, nothing else", () => {
    expect(readPairMsg({ t: "go", url: "https://play.housetandem.com/phone" }, false)).toEqual({ t: "go", url: "https://play.housetandem.com/phone" });
    expect(readPairMsg({ t: "tv-info", hub: true }, false)).toEqual({ t: "tv-info", hub: true });
    expect(readPairMsg({ t: "go", url: "javascript:alert(1)" }, false)).toBeNull();
    expect(readPairMsg({ t: "go", url: "https://x.housetandem.com/" + "a".repeat(3000) }, false)).toBeNull();
    expect(readPairMsg({ t: "go" }, false)).toBeNull();
    expect(readPairMsg({ t: "tv-info", hub: "yes" }, false)).toBeNull();
    expect(readPairMsg({ t: "nav", a: "up" }, false)).toBeNull();
    expect(readPairMsg(null, false)).toBeNull();
  });

  it("are envelopes the transports pass on", () => {
    for (const msg of [{ t: "go", url: "https://a.housetandem.com/" }, { t: "tv-info", hub: true }, { t: "nav", a: "up" }, { t: "games" }]) {
      expect(isEnvelope({ from: "x", to: "host", msg })).toBe(true);
    }
  });

  it("the relay passes them only between a player and the phone controller playing for them", () => {
    const sock = (att: Attachment) => ({ att });
    const p1 = sock({ id: "p1", joinedAt: 1, joined: true });
    const p2 = sock({ id: "p2", joinedAt: 2, joined: true });
    const pc1 = sock({ id: "c1", joinedAt: 3, role: PHONE_CONTROLLER_ROLE, owner: "p1", keyHash: "h" });
    const pc2 = sock({ id: "c2", joinedAt: 4, role: PHONE_CONTROLLER_ROLE, owner: "p2", keyHash: "h2" });
    const waiting = sock({ id: "c3", joinedAt: 5, role: PHONE_CONTROLLER_ROLE, pending: true });
    const all = [p1, p2, pc1, pc2, waiting];
    expect(pairRecipients(all, p1.att)).toEqual([pc1]);
    expect(pairRecipients(all, pc1.att)).toEqual([p1]);
    expect(pairRecipients(all, pc2.att)).toEqual([p2]);
    expect(pairRecipients(all, waiting.att)).toEqual([]);
    expect(pairRecipients(all, { id: "c9", joinedAt: 6, role: PHONE_CONTROLLER_ROLE })).toEqual([]);
  });
});

class FakeTransport implements Transport {
  readonly kind = "relay";
  isHost = false;
  sent: { msg: Msg; to: Target }[] = [];
  events = new Emitter<TransportEvents>();
  on<K extends keyof TransportEvents>(e: K, cb: TransportEvents[K]) {
    this.events.on(e, cb);
  }
  connect() {
    return Promise.resolve();
  }
  send(msg: Msg, to: Target) {
    this.sent.push({ msg, to });
  }
  close() {}
}

const noPlan = () => {
  throw new Error("no rolls here");
};

describe("Room and pair messages", () => {
  it("a player hears nav/games from a phone controller, and never hands them to the game", () => {
    const t = new FakeTransport();
    const room = new Room(t, { id: "p1", key: "k", name: "TV" }, noPlan);
    const got: [string, PairMsg][] = [];
    room.on("pair", (from, msg) => got.push([from, msg]));
    const env = (msg: Msg, phoneController?: boolean): Envelope => ({ from: "c1", to: "all", msg, phoneController });
    t.events.emit("message", env({ t: "nav", a: "left" }, true));
    t.events.emit("message", env({ t: "games" }, true));
    t.events.emit("message", env({ t: "nav", a: "left" })); // not from a phone controller
    t.events.emit("message", env({ t: "go", url: "https://play.housetandem.com/" }, true)); // wrong way
    expect(got).toEqual([
      ["c1", { t: "nav", a: "left" }],
      ["c1", { t: "games" }],
    ]);
  });

  it("a phone controller hears go/tv-info from its player and sends nav to the relay as `to: host`", () => {
    const t = new FakeTransport();
    const room = new Room(t, { id: "c1", key: "k", name: "phone controller" }, noPlan, Date.now, PHONE_CONTROLLER_ROLE);
    const got: PairMsg[] = [];
    room.on("pair", (_from, msg) => got.push(msg));
    t.events.emit("message", { from: "p1", to: "all", msg: { t: "tv-info", hub: true } });
    t.events.emit("message", { from: "p1", to: "all", msg: { t: "go", url: "https://play.housetandem.com/phone" } });
    t.events.emit("message", { from: "p1", to: "all", msg: { t: "nav", a: "up" } }); // wrong way
    expect(got).toEqual([
      { t: "tv-info", hub: true },
      { t: "go", url: "https://play.housetandem.com/phone" },
    ]);
    room.sendPair({ t: "nav", a: "ok" });
    expect(t.sent).toEqual([{ msg: { t: "nav", a: "ok" }, to: "host" }]);
  });
});
