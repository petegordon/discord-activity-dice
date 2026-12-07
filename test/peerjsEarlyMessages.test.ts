/**
 * The PeerJS host checks a caller's key asynchronously (WebCrypto). The caller
 * may send as soon as its connection opens, which can be before that check has
 * finished. Those messages must be kept and delivered in order once the key is
 * good, never delivered when it is bad, and never pile up without limit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

/** PeerJS stand-in: just enough for a host to register and be handed connections. */
const net = vi.hoisted(() => {
  class Listeners {
    private handlers = new Map<string, Set<(...a: unknown[]) => void>>();
    on(event: string, cb: (...a: unknown[]) => void) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(cb);
    }
    off(event: string, cb: (...a: unknown[]) => void) {
      this.handlers.get(event)?.delete(cb);
    }
    emit(event: string, ...args: unknown[]) {
      for (const cb of [...(this.handlers.get(event) ?? [])]) cb(...args);
    }
  }

  /** The host's end of a caller's data connection. */
  class Conn extends Listeners {
    open = false;
    closed = false;
    sent: unknown[] = [];
    constructor(readonly metadata: unknown) {
      super();
    }
    send(data: unknown) {
      this.sent.push(data);
    }
    close() {
      if (this.closed) return;
      this.open = false;
      this.closed = true;
      this.emit("close");
    }
    /** What an instantly opening connection does: open, then data, in the same tick. */
    openAndSend(...data: unknown[]) {
      this.open = true;
      this.emit("open");
      for (const d of data) this.emit("data", d);
    }
  }

  class Peer extends Listeners {
    open = false;
    destroyed = false;
    constructor(readonly id: string) {
      super();
      peers.push(this);
      queueMicrotask(() => {
        this.open = true;
        this.emit("open", id);
      });
    }
    reconnect() {}
    destroy() {
      this.destroyed = true;
      this.open = false;
    }
  }

  const peers: Peer[] = [];
  return { Peer, Conn, peers };
});

vi.mock("peerjs", () => ({ default: net.Peer }));

import { playerIdFromKey } from "../src/net/identityKey";
import { MAX_HELD_BEFORE_VERIFIED, PeerJsTransport } from "../src/net/peerjs";

const HOST_KEY = "000102030405060708090a0b0c0d0e0f";
const BOB_KEY = "101112131415161718191a1b1c1d1e1f";
const OTHER_KEY = "202122232425262728292a2b2c2d2e2f";

type Seen = { kind: "peers"; ids: string[] } | { kind: "message"; from: string; name: unknown };

const hello = (from: string, name: string) => ({ from, to: "host", msg: { t: "hello", player: { name } } });
const names = (seen: Seen[]) => seen.flatMap((s) => (s.kind === "message" ? [s.name] : []));
/** Longer than the key check (two WebCrypto digests) takes. */
const afterTheKeyCheck = () => new Promise((r) => setTimeout(r, 25));

let transport: PeerJsTransport | null = null;

/** A host, the fake peer it registered, and everything its transport reports, in order. */
async function host() {
  const hostId = await playerIdFromKey(HOST_KEY);
  const bobId = await playerIdFromKey(BOB_KEY);
  transport = new PeerJsTransport("EARLY1", hostId, HOST_KEY, {});
  const seen: Seen[] = [];
  transport.on("peers", (ids) => seen.push({ kind: "peers", ids }));
  transport.on("message", (env) => seen.push({ kind: "message", from: env.from, name: (env.msg as { player?: { name?: unknown } }).player?.name }));
  await transport.connect();
  expect(transport.isHost).toBe(true);
  seen.length = 0;
  const peer = net.peers[net.peers.length - 1];
  const call = (key: string, playerId = bobId, role: string | undefined = "player") => {
    const conn = new net.Conn({ playerId, key, role });
    peer.emit("connection", conn);
    return conn;
  };
  return { hostId, bobId, seen, call };
}

afterEach(() => {
  transport?.close();
  transport = null;
  net.peers.length = 0;
});

describe("PeerJS host: messages that arrive before the key check finishes", () => {
  it("are delivered in order once the key is verified, after the caller is admitted", async () => {
    const { hostId, bobId, seen, call } = await host();
    const conn = call(BOB_KEY);
    conn.openAndSend(hello(bobId, "first"), hello(bobId, "second"), hello(bobId, "third"));
    expect(seen).toEqual([]); // the check is still running

    await vi.waitFor(() => expect(names(seen)).toHaveLength(3));
    expect(seen).toEqual([
      { kind: "peers", ids: [hostId, bobId] },
      { kind: "message", from: bobId, name: "first" },
      { kind: "message", from: bobId, name: "second" },
      { kind: "message", from: bobId, name: "third" },
    ]);

    // Once verified, messages go straight through, after the ones that waited.
    conn.emit("data", hello(bobId, "fourth"));
    expect(names(seen)).toEqual(["first", "second", "third", "fourth"]);
    expect(conn.closed).toBe(false);
  });

  it("are still stamped with the verified sender, whatever they claim", async () => {
    const { bobId, seen, call } = await host();
    call(BOB_KEY).openAndSend(hello("someone-else", "early"));
    await vi.waitFor(() => expect(names(seen)).toEqual(["early"]));
    expect(seen[1]).toEqual({ kind: "message", from: bobId, name: "early" });
  });

  it("are dropped, and the connection closed, when the key is wrong", async () => {
    const { bobId, seen, call } = await host();
    const conn = call(OTHER_KEY); // a well-formed key, but not bob's
    conn.openAndSend(hello(bobId, "first"), hello(bobId, "second"));
    await vi.waitFor(() => expect(conn.closed).toBe(true));
    await afterTheKeyCheck();
    conn.emit("data", hello(bobId, "late"));
    expect(seen).toEqual([]);
  });

  it("are dropped when the caller gives no usable id", async () => {
    const { hostId, seen, call } = await host();
    const conn = call(HOST_KEY, hostId); // claims to be the host itself
    conn.openAndSend(hello(hostId, "first"));
    await vi.waitFor(() => expect(conn.closed).toBe(true));
    await afterTheKeyCheck();
    expect(seen).toEqual([]);
  });

  it("are dropped when the caller gives a role this version doesn't know", async () => {
    const { bobId, seen, call } = await host();
    const conn = call(BOB_KEY, bobId, "remote"); // what a phone page loaded before the wire names changed still says
    conn.openAndSend(hello(bobId, "first"));
    await vi.waitFor(() => expect(conn.closed).toBe(true));
    await afterTheKeyCheck();
    expect(seen).toEqual([]);
  });

  it("are delivered for a caller that gives no role: it is a player", async () => {
    const { bobId, seen, call } = await host();
    call(BOB_KEY, bobId, undefined).openAndSend(hello(bobId, "first"));
    await vi.waitFor(() => expect(names(seen)).toEqual(["first"]));
  });

  it("are dropped when the connection closes before the check finishes", async () => {
    const { bobId, seen, call } = await host();
    const conn = call(BOB_KEY);
    conn.openAndSend(hello(bobId, "first"));
    conn.close();
    await afterTheKeyCheck();
    expect(names(seen)).toEqual([]);
  });

  it("are held up to a limit; the first ones are kept and the rest dropped", async () => {
    const { bobId, seen, call } = await host();
    const conn = call(BOB_KEY);
    const extra = 10;
    conn.openAndSend(...Array.from({ length: MAX_HELD_BEFORE_VERIFIED + extra }, (_, i) => hello(bobId, `m${i}`)));
    await vi.waitFor(() => expect(names(seen).length).toBeGreaterThan(0));
    await afterTheKeyCheck();
    expect(names(seen)).toEqual(Array.from({ length: MAX_HELD_BEFORE_VERIFIED }, (_, i) => `m${i}`));

    // The limit is only for the wait: afterwards everything is delivered again.
    conn.emit("data", hello(bobId, "after"));
    expect(names(seen)).toHaveLength(MAX_HELD_BEFORE_VERIFIED + 1);
  });
});
