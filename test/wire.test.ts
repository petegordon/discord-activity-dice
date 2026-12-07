import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanFn } from "../src/game/host";
import { keyHash, playerIdFromKey } from "../src/net/identityKey";
import { PeerJsTransport } from "../src/net/peerjs";
import { RelayTransport } from "../src/net/relay";
import { Room } from "../src/net/room";
import {
  bindPlayerControllerSlotMsg,
  CLOSE_NO_JOIN,
  CLOSE_NOT_LINKED,
  FORMER_PHONE_CONTROLLER_PATH,
  joinAsPhoneControllerMsg,
  joinAsPlayerMsg,
  peersMsg,
  PHONE_CONTROLLER_PATH,
  PHONE_CONTROLLER_ROLE,
  phoneControllerHelloMsg,
  phoneControllerKeyMsg,
  phoneControllerKeyStorageKey,
  RELAY_ROLE_PARAM,
  unbindPlayerControllerSlotMsg,
} from "../src/net/wire";
import { TABLE_STORAGE_KEY, withPhoneControllerKeyHash } from "../worker/src/wire";
import { parsePhoneControllerLink, phoneControllerLink } from "../src/phoneController/link";
import fixture from "./fixtures/wire.json";
import { fakeCtx, FakeResponse, FakeSocket, stubRuntime } from "./relayFakes";

/**
 * Pins the wire: the addresses dialled, and the exact JSON of every message.
 *
 * One fixed session is played through the real client (RelayTransport,
 * PeerJsTransport, Room) and the real relay room (the Worker's Durable
 * Object), joined back to back here: a player joins, binds a phone, the phone
 * says hello, shakes and throws, the player reconnects, then unbinds. Every
 * address and every frame, in order, must equal test/fixtures/wire.json.
 *
 * The fixture was recorded again, on purpose, when the wire names moved to
 * the phone-controller vocabulary (controller lab #188): /phone,
 * role "phone-controller", bind-phone-controller { phoneControllerId },
 * unbind-phone-controller, phone-controller-hello, phone-controller-key,
 * join { phoneController }, phoneControllerId and phoneControllerAvailable on
 * a player, `phoneController` on an envelope, `phoneControllers` in the peers
 * message, and phoneControllerKeyHash on a player's socket attachment.
 * Nothing else in the "link", "relay" and "peerjs" sections changed. The
 * "names" section lost "slot" and "stamp" (the helpers that spelled them are
 * gone; the frames pin those fields) and gained "formerPath".
 *
 * A change to the fixture is a change to the protocol. Every deploy updates
 * the table, the phone page and the Worker together, so a change is allowed,
 * but only a deliberate one: capture again and say what changed and why.
 *   WIRE_CAPTURE=1 npx vitest run test/wire.test.ts
 */
const CAPTURE = !!(globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.WIRE_CAPTURE;
/** Node modules, by names the type checker doesn't follow (the tests are typed for the browser). */
const NODE_FS = "node:fs";
const NODE_URL = "node:url";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

// ---- An in-memory PeerJS: peers find each other by id, and what one end sends the other receives. ----
// src/platform/env.ts reads the address as it loads, so there must be one before the imports run.
const PAGE = vi.hoisted(() => {
  const page = { href: "https://dice.housetandem.com/", origin: "https://dice.housetandem.com", search: "", pathname: "/", hash: "" };
  (globalThis as { location?: unknown }).location ??= page;
  return page;
});

const net = vi.hoisted(() => ({
  log: [] as unknown[][],
  peers: new Map<string, { emit(e: string, ...a: unknown[]): void }>(),
  names: new Map<string, string>(),
  /** One turn of the real event loop (the test files are typed for the browser, which has no setImmediate). */
  turn: () => new Promise<void>((r) => (globalThis as unknown as { setImmediate(cb: () => void): void }).setImmediate(r)),
}));

vi.mock("peerjs", () => {
  type Cb = (...a: unknown[]) => void;
  class Events {
    private cbs = new Map<string, Cb[]>();
    on(e: string, cb: Cb) {
      this.cbs.set(e, [...(this.cbs.get(e) ?? []), cb]);
    }
    off(e: string, cb: Cb) {
      this.cbs.set(e, (this.cbs.get(e) ?? []).filter((x) => x !== cb));
    }
    emit(e: string, ...a: unknown[]) {
      for (const cb of [...(this.cbs.get(e) ?? [])]) cb(...a);
    }
  }
  const who = (peerId: string) => net.names.get(peerId) ?? peerId;
  class Conn extends Events {
    open = false;
    other!: Conn;
    constructor(
      readonly owner: string,
      readonly peer: string,
      readonly metadata: unknown,
    ) {
      super();
    }
    send(data: unknown) {
      if (data !== "ping") net.log.push(["peerjs send", `${who(this.owner)} to ${who(this.peer)}`, JSON.stringify(data)]);
      queueMicrotask(() => this.other.emit("data", JSON.parse(JSON.stringify(data))));
    }
    close() {
      if (!this.open) return;
      this.open = false;
      this.other.open = false;
      this.emit("close");
      this.other.emit("close");
    }
  }
  class Peer extends Events {
    open = false;
    destroyed = false;
    constructor(readonly id: string) {
      super();
      net.log.push(["peerjs peer", who(id), id]);
      queueMicrotask(() => {
        if (net.peers.has(id)) return this.emit("error", { type: "unavailable-id" });
        net.peers.set(id, this);
        this.open = true;
        this.emit("open", id);
      });
    }
    connect(target: string, options: { metadata?: unknown }) {
      net.log.push(["peerjs connect", `${who(this.id)} to ${who(target)}`, target, JSON.stringify(options)]);
      const mine = new Conn(this.id, target, options.metadata);
      const theirs = new Conn(target, this.id, JSON.parse(JSON.stringify(options.metadata)));
      mine.other = theirs;
      theirs.other = mine;
      queueMicrotask(async () => {
        const host = net.peers.get(target);
        if (!host) return this.emit("error", { type: "peer-unavailable" });
        host.emit("connection", theirs);
        // A real data channel takes far longer to open than the host takes to check the key.
        for (let i = 0; i < 8; i++) await net.turn();
        mine.open = theirs.open = true;
        theirs.emit("open");
        mine.emit("open");
      });
      return mine;
    }
    reconnect() {}
    destroy() {
      this.destroyed = true;
      this.open = false;
      if (net.peers.get(this.id) === this) net.peers.delete(this.id);
    }
  }
  return { default: Peer };
});

// ---- The browser's WebSocket, whose other end is a socket in the relay room. ----
class ClientSocket {
  static OPEN = 1;
  static all: ClientSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e?: { code?: number }) => void;
  constructor(public url: string) {
    ClientSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {}
}

const T0 = 1_800_000_000_000;
/** The Worker is loaded by a path the type checker doesn't follow (see relayRoom.test.ts). */
const WORKER = "../worker/src/index";
type RelayRoom = { fetch(req: Request): Promise<unknown>; webSocketMessage(ws: never, data: string): Promise<void>; webSocketClose(ws: never, code: number): Promise<void> };
type WorkerModule = { RelayRoom: new (ctx: never, env: never) => RelayRoom; default: { fetch(req: never, env: never): Promise<unknown> } };

/** Let everything already under way finish. The fake clock does not move. */
const settle = async () => {
  for (let i = 0; i < 30; i++) await net.turn();
};

const KEYS = {
  alice: "000102030405060708090a0b0c0d0e0f",
  bob: "101112131415161718191a1b1c1d1e1f",
  phone: "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf",
};
const THROW = { dir: [0, 1] as [number, number], speed: 0.5, spin: 0.5, source: "motion" as const };
const noPlan: PlanFn = () => {
  throw new Error("the relay plans rolls");
};

beforeEach(async () => {
  // Hashing normally finishes on another thread, whenever it likes. Here the same hashes are ready beforehand, so every run goes in the same order.
  const hashes = new Map<string, ArrayBuffer>();
  for (const key of Object.values(KEYS)) hashes.set(key, await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  vi.spyOn(crypto.subtle, "digest").mockImplementation((async (_alg: string, data: BufferSource) => {
    const known = hashes.get(new TextDecoder().decode(data));
    if (!known) throw new Error("a hash this test did not expect");
    return known.slice(0);
  }) as never);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(T0);
  stubRuntime();
  ClientSocket.all = [];
  vi.stubGlobal("WebSocket", ClientSocket);
  vi.stubGlobal("location", PAGE);
  // The dice are random; here they are the same every run.
  let seed = 7;
  vi.spyOn(crypto, "getRandomValues").mockImplementation(((buf: Uint32Array) => {
    for (let i = 0; i < buf.length; i++) buf[i] = seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return buf;
  }) as never);
  let roll = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation((() => `roll-${++roll}`) as never);
  net.log = [];
  net.peers.clear();
  net.names.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Roll plans hold physics numbers that may differ by a hair between machines; they are not what this pins. */
function steady(frame: string): string {
  const d = JSON.parse(frame) as { env?: { msg?: { t?: string; plan?: { bodies?: unknown }; landsInMs?: unknown } } };
  const msg = d.env?.msg ?? (d as { msg?: { t?: string; plan?: { bodies?: unknown }; landsInMs?: unknown } }).msg;
  if (msg?.t !== "roll" || !msg.plan) return frame;
  msg.plan.bodies = "(bodies)";
  msg.landsInMs = "(ms)";
  return JSON.stringify(d);
}

const captured: Record<string, unknown> = { ...fixture };
async function check(name: "names" | "link" | "relay" | "peerjs", got: unknown) {
  if (!CAPTURE) return expect(got).toEqual(fixture[name]);
  const { writeFileSync } = (await import(/* @vite-ignore */ NODE_FS)) as { writeFileSync(path: string, data: string): void };
  const { fileURLToPath } = (await import(/* @vite-ignore */ NODE_URL)) as { fileURLToPath(url: URL): string };
  captured[name] = got;
  writeFileSync(fileURLToPath(new URL("./fixtures/wire.json", import.meta.url)), JSON.stringify(captured, null, 2) + "\n");
}

describe("the wire", () => {
  it("the names in the wire modules", async () => {
    await check("names", {
      role: PHONE_CONTROLLER_ROLE,
      bind: bindPlayerControllerSlotMsg("ID"),
      unbind: unbindPlayerControllerSlotMsg(),
      hello: phoneControllerHelloMsg(),
      key: phoneControllerKeyMsg("HASH"),
      keyCleared: phoneControllerKeyMsg(null),
      joinAsPhoneController: joinAsPhoneControllerMsg("KEY"),
      joinAsPlayer: joinAsPlayerMsg("SESSION", "HASH"),
      peers: peersMsg(["PLAYER"], ["ID"]),
      path: PHONE_CONTROLLER_PATH,
      formerPath: FORMER_PHONE_CONTROLLER_PATH,
      roleParam: RELAY_ROLE_PARAM,
      closeNoJoin: CLOSE_NO_JOIN,
      closeNotLinked: CLOSE_NOT_LINKED,
      phoneKeyInSessionStorage: phoneControllerKeyStorageKey("ROOM"),
      attachment: withPhoneControllerKeyHash({ id: "PLAYER", joinedAt: 0 }, "HASH"),
      tableInRoomStorage: TABLE_STORAGE_KEY,
    });
  });

  it("the phone's link", async () => {
    const link = phoneControllerLink("WIRE", "relay", KEYS.phone, "https://dice.housetandem.com");
    const peerLink = phoneControllerLink("WIRE", "peerjs", KEYS.phone, "https://dice.housetandem.com");
    await check("link", { link, peerLink, parsed: parsePhoneControllerLink(link), parsedPeer: parsePhoneControllerLink(peerLink) });
  });

  it("a relay room: addresses dialled and every frame, both ways", async () => {
    const worker = (await import(/* @vite-ignore */ WORKER)) as WorkerModule;
    const ctx = fakeCtx();
    const relayRoom = new worker.RelayRoom(ctx as never, {} as never);
    const env = { RELAY: { idFromName: (n: string) => n, get: () => relayRoom } };
    await settle();

    const log: unknown[][] = [];
    type Link = { who: string; client: ClientSocket; server: FakeSocket; up: number; down: number; closed: boolean };
    const links: Link[] = [];
    let dialled = 0;

    /** Carry what each end has sent to the other, until nothing moves. */
    const pump = async () => {
      for (let moved = true; moved; ) {
        moved = false;
        await settle();
        // New sockets: dial the Worker at the address the client built, and nowhere else.
        for (; dialled < ClientSocket.all.length; dialled++) {
          const client = ClientSocket.all[dialled];
          const who = names.get(new URL(client.url).searchParams.get("id") ?? "") ?? "?";
          log.push(["dial", who, client.url]);
          const before = ctx.sockets.length;
          const res = (await worker.default.fetch(new Request(client.url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" } }) as never, env as never)) as FakeResponse;
          if (res.status !== 101 || ctx.sockets.length === before) throw new Error(`${who} was refused: ${res.status}`);
          links.push({ who, client, server: ctx.sockets.at(-1)!, up: 0, down: 0, closed: false });
          client.readyState = 1;
          client.onopen?.();
          moved = true;
        }
        for (const l of links) {
          while (l.up < l.client.sent.length) {
            const frame = l.client.sent[l.up++];
            if (frame === "ping") continue;
            log.push([`${l.who} to relay`, frame]);
            await relayRoom.webSocketMessage(l.server as never, frame);
            moved = true;
          }
          while (l.down < l.server.sent.length) {
            const frame = l.server.sent[l.down++];
            log.push([`relay to ${l.who}`, steady(frame)]);
            l.client.onmessage?.({ data: frame });
            moved = true;
          }
          if (l.server.closed && !l.closed) {
            l.closed = true;
            log.push(["relay closes", l.who, l.server.closed.code]);
            l.server.readyState = 3;
            l.client.readyState = 3;
            l.client.onclose?.({ code: l.server.closed.code });
            moved = true;
          }
        }
      }
    };
    /** The network drops a client's socket. */
    const drop = async (who: string) => {
      const l = links.filter((x) => x.who === who).at(-1)!;
      l.closed = true;
      log.push(["network drops", who]);
      await relayRoom.webSocketClose(l.server as never, 1006);
      l.server.readyState = 3;
      l.client.readyState = 3;
      l.client.onclose?.({ code: 1006 });
    };

    const ids = { alice: await playerIdFromKey(KEYS.alice), bob: await playerIdFromKey(KEYS.bob), phone: await playerIdFromKey(KEYS.phone) };
    const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    const phoneHash = await keyHash(KEYS.phone);

    // Two players join.
    const alice = new Room(new RelayTransport("WIRE", ids.alice, KEYS.alice, "/api"), { id: ids.alice, key: KEYS.alice, name: "Alice" }, noPlan);
    void alice.join();
    await pump();
    vi.setSystemTime(T0 + 1_000);
    const bob = new Room(new RelayTransport("WIRE", ids.bob, KEYS.bob, "/api"), { id: ids.bob, key: KEYS.bob, name: "Bob" }, noPlan);
    void bob.join();
    await pump();

    // Alice binds her phone, and the phone opens its link.
    vi.setSystemTime(T0 + 2_000);
    alice.bindPlayerControllerSlot(ids.phone, phoneHash);
    await pump();
    vi.setSystemTime(T0 + 3_000);
    const phone = new Room(new RelayTransport("WIRE", ids.phone, KEYS.phone, "/api", { role: PHONE_CONTROLLER_ROLE }), { id: ids.phone, key: KEYS.phone, name: "phone controller" }, noPlan, Date.now, PHONE_CONTROLLER_ROLE);
    void phone.join();
    await pump();

    // The match starts; the phone shakes and throws for Alice.
    vi.setSystemTime(T0 + 4_000);
    alice.start(11);
    await pump();
    vi.setSystemTime(T0 + 5_000);
    phone.shake(0.5);
    phone.throwDice(THROW);
    await pump();

    // Alice's connection drops and comes back: she says again which phone is hers.
    vi.setSystemTime(T0 + 6_000);
    await drop("alice");
    await pump();
    await vi.advanceTimersByTimeAsync(600);
    await pump();

    // Alice unbinds: the relay closes the phone.
    vi.setSystemTime(T0 + 8_000);
    alice.unbindPlayerControllerSlot();
    await pump();

    alice.leave();
    bob.leave();
    phone.leave();
    await check("relay", log);
  });

  it("a relay socket with a role from before the rename is refused, not taken for a player", async () => {
    const worker = (await import(/* @vite-ignore */ WORKER)) as WorkerModule;
    const dial = async (role: string) =>
      (await worker.default.fetch(
        new Request(`https://dice.housetandem.com/api/relay/WIRE?id=0123456789abcdef&role=${role}`, { headers: { Upgrade: "websocket" } }) as never,
        {} as never,
      )) as FakeResponse;
    // A phone page loaded before the deploy still dials with role=remote.
    const refused = await dial("remote");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "bad role" });
  });

  it("a PeerJS room: peer ids, connection options and every message", async () => {
    const ids = { alice: await playerIdFromKey(KEYS.alice), bob: await playerIdFromKey(KEYS.bob), phone: await playerIdFromKey(KEYS.phone) };
    net.names.set("dice-WIRE-host", "host");
    for (const [name, id] of Object.entries(ids)) net.names.set(`dice-WIRE-${id}`, name);
    const plan: PlanFn = (rollId, shooter) => ({ rollId, shooter, faces: [3, 4], bodies: [] as never, frameCount: 120 });

    // Alice is first, so she is the host. Bob and the phone join her.
    const alice = new Room(new PeerJsTransport("WIRE", ids.alice, KEYS.alice, {}), { id: ids.alice, key: KEYS.alice, name: "Alice" }, plan);
    void alice.join();
    await settle();
    vi.setSystemTime(T0 + 1_000);
    const bob = new Room(new PeerJsTransport("WIRE", ids.bob, KEYS.bob, {}), { id: ids.bob, key: KEYS.bob, name: "Bob" }, plan);
    void bob.join();
    await settle();

    vi.setSystemTime(T0 + 2_000);
    alice.bindPlayerControllerSlot(ids.phone);
    await settle();
    vi.setSystemTime(T0 + 3_000);
    const phone = new Room(new PeerJsTransport("WIRE", ids.phone, KEYS.phone, {}, PHONE_CONTROLLER_ROLE), { id: ids.phone, key: KEYS.phone, name: "phone controller" }, plan, Date.now, PHONE_CONTROLLER_ROLE);
    void phone.join();
    await settle();

    vi.setSystemTime(T0 + 4_000);
    alice.start(11);
    await settle();
    vi.setSystemTime(T0 + 5_000);
    phone.shake(0.5);
    phone.throwDice(THROW);
    await settle();

    // Bob binds a phone of his own from a client (a request to the host), then unbinds it.
    vi.setSystemTime(T0 + 6_000);
    bob.bindPlayerControllerSlot("c0ffee00c0ffee00");
    await settle();
    bob.unbindPlayerControllerSlot();
    await settle();
    vi.setSystemTime(T0 + 7_000);
    alice.unbindPlayerControllerSlot();
    await settle();

    alice.leave();
    bob.leave();
    phone.leave();
    await check("peerjs", net.log);
  });
});
