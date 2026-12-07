import {
  applyDelta,
  emptyLifetime,
  evaluateMatchEnd,
  evaluateRoll,
  lifetimeEarned,
  mergeDeltas,
  newTrack,
  resetMatch,
  toLifetime,
  trackDeficits,
  type Delta,
  type Lifetime,
  type Outcome,
  type Track,
} from "../../src/achievements/evaluate";
import { HostAuthority, type PlanFn } from "../../src/game/host";
import { createGame, type GameState } from "../../src/game/sevenElevenDoubles";
import { SERVER_ID, type Msg, type Player } from "../../src/net/protocol";
import type { Role } from "../../src/net/wire";
import { readSavedPlayers } from "./wire";

/** How long a player who disconnects has to come back before being dropped. Matches the client's. */
export const RECONNECT_GRACE_MS = 8_000;
export const GAME = "dice";

/**
 * The House Tandem account service, bound over RPC (see wrangler.jsonc `services`).
 * `loginId` is which of the account's logins signed in; records carry it. An
 * older service doesn't return it, and without it picks the account's first login.
 */
export interface HouseTandem {
  resolveDiscord(p: { discordId: string; name: string; avatar: string | null }): Promise<{ userId: string | number; loginId?: number | null; name: string; avatar: string | null }>;
  verifySession(token: string): Promise<{ userId: string | number; loginId?: number | null; name: string; avatar: string | null } | null>;
  gameProfile(userId: string, game: string): Promise<{ earned: string[]; stats: Record<string, unknown> }>;
  recordGame(userId: string, game: string, delta: Delta, earned: string[], loginId?: number | null): Promise<{ newlyEarned: string[] }>;
  /** Time in game: `seconds` is a delta of active play since the last report (housetandem-web #37). */
  recordPlay(
    userId: string | number,
    game: string,
    seconds: number,
    loginId?: number | null,
  ): Promise<{ seconds: number; sessions: number; firstPlayed: string | number | null; lastPlayed: string | number | null; added: number }>;
}

/** The account service caps each report at this anyway. */
export const MAX_PLAYTIME_REPORT_S = 600;
/** The game reports once a minute; an account's reports closer together than this are not passed on. */
export const MIN_PLAYTIME_GAP_MS = 20_000;

/** One connected socket. `userId` and `loginId` are set by the Worker after it verified a sign-in. */
export type Conn = { id: string; role: Role; userId?: string; loginId?: number | null };

/** What survives the Durable Object being evicted. */
export type Saved = {
  players: Player[];
  game: GameState;
  accounts: Record<string, string>;
  /** Missing in rooms saved before logins were tracked. */
  logins?: Record<string, number>;
  missingSince: Record<string, number>;
};

export type TableDeps = {
  plan: PlanFn;
  broadcast: (msgs: Msg[]) => void;
  /** To one connection only (a phone controller asking for the state). Falls back to broadcast. */
  send?: (to: string, msgs: Msg[]) => void;
  save: (s: Saved) => void;
  ht?: HouseTandem;
  now?: () => number;
  /** Keep the object alive for background work (ctx.waitUntil). */
  wait?: (p: Promise<unknown>) => void;
  log?: (msg: string, err?: unknown) => void;
};

type Account = {
  /** Stats saved on the account when this session first saw them; null until loaded (or if loading failed). */
  base: Lifetime | null;
  /** Everything credited this session, as one running delta. */
  session: Lifetime;
  earned: Set<string>;
  loading: Promise<void>;
};

/**
 * The game, run by the relay's Durable Object for relay rooms: it picks the
 * dice, keeps score and credits achievements to signed-in players. Players'
 * browsers only send requests and animate what it broadcasts.
 */
export class TableServer {
  readonly authority: HostAuthority;
  /** player id → House Tandem user id, for signed-in players. */
  readonly accounts = new Map<string, string>();
  /** player id → the login they signed in with, when the account service says. */
  readonly logins = new Map<string, number>();
  private missingSince = new Map<string, number>();
  private tracks = new Map<string, Track>();
  private byUser = new Map<string, Account>();
  private readonly now: () => number;

  /** When each account last had a playtime report passed on. */
  private readonly lastPlay = new Map<string, number>();

  /** Nobody is here and nobody is expected back: nothing of this table needs keeping. */
  empty(connected: number): boolean {
    return connected === 0 && this.missingSince.size === 0;
  }

  constructor(private readonly deps: TableDeps) {
    this.now = deps.now ?? Date.now;
    this.authority = new HostAuthority({ selfId: SERVER_ID, plan: deps.plan, now: this.now });
  }

  restore(saved: Saved | undefined) {
    if (!saved || !saved.game) return;
    // A table saved before the wire names changed spells a slot differently: readSavedPlayers (wire.ts).
    this.authority.restore(readSavedPlayers(saved.players), saved.game);
    this.accounts.clear();
    for (const [k, v] of Object.entries(saved.accounts ?? {})) this.accounts.set(k, v);
    this.logins.clear();
    for (const [k, v] of Object.entries(saved.logins ?? {})) this.logins.set(k, v);
    this.missingSince = new Map(Object.entries(saved.missingSince ?? {}));
  }

  snapshot(): Saved {
    return {
      players: this.authority.players,
      game: this.authority.game,
      accounts: Object.fromEntries(this.accounts),
      logins: Object.fromEntries(this.logins),
      missingSince: Object.fromEntries(this.missingSince),
    };
  }

  /** Everyone connected right now (players and phone controllers). */
  connected(conns: Conn[]) {
    for (const c of conns) {
      if (c.role !== "player" || !c.userId) continue;
      this.accounts.set(c.id, c.userId);
      if (c.loginId != null) this.logins.set(c.id, c.loginId);
      else this.logins.delete(c.id);
    }
    const present = new Set(conns.map((c) => c.id));
    const msgs = this.authority.phoneControllersAvailable(present);
    const t = this.now();
    for (const p of this.authority.players) {
      if (present.has(p.id)) this.missingSince.delete(p.id);
      else if (!this.missingSince.has(p.id)) this.missingSince.set(p.id, t);
    }
    this.out(msgs, true);
  }

  /** Drop players who stayed away longer than the grace period. */
  prune() {
    const t = this.now();
    const gone = [...this.missingSince].filter(([, since]) => t - since >= RECONNECT_GRACE_MS).map(([id]) => id);
    if (!gone.length) return;
    for (const id of gone) {
      this.missingSince.delete(id);
      this.accounts.delete(id);
      this.logins.delete(id);
      this.tracks.delete(id);
    }
    const keep = new Set(this.authority.players.map((p) => p.id).filter((id) => !gone.includes(id)));
    this.out(this.authority.prune(keep), true);
  }

  /** When the next prune is due, if anyone is missing. */
  nextPruneAt(): number | null {
    const times = [...this.missingSince.values()];
    return times.length ? Math.min(...times) + RECONNECT_GRACE_MS : null;
  }

  /** A request addressed to the host. */
  handle(conn: Conn, msg: Msg, fromPhoneController: boolean) {
    if (msg.t === "playtime") {
      if (!fromPhoneController) this.playtime(conn, msg.s);
      return;
    }
    // A phone controller asking what the table looks like: answered to it alone. Nothing changed,
    // so nothing is saved and nobody else hears it.
    if (fromPhoneController && msg.t === "phone-controller-hello") {
      const reply = this.authority.handle(conn.id, msg, true);
      if (reply.length) (this.deps.send ?? ((_to, m) => this.deps.broadcast(m)))(conn.id, reply);
      return;
    }
    const prev = this.authority.game;
    const msgs = this.authority.handle(conn.id, msg, fromPhoneController);
    if (!msgs.length) return;
    const next = this.authority.game;
    if (prev.phase !== "awaitingThrow" && next.phase === "awaitingThrow") resetMatch(this.tracks);
    this.out(msgs, true);
    for (const m of msgs) {
      if (m.t === "roll") this.onRoll(m.plan.shooter, prev, m.game, fromPhoneController && msg.t === "throw");
    }
  }

  /**
   * Time in game for a signed-in player. The user id and login are the ones the
   * Worker verified for this socket, never anything the client sent; guests and
   * phone controllers count nothing. The account service caps deltas to real time.
   */
  private playtime(conn: Conn, s: unknown) {
    const ht = this.deps.ht;
    const userId = conn.role === "player" ? conn.userId : undefined;
    const n = Math.floor(Number(s));
    if (!ht || !userId || !Number.isFinite(n) || n < 1) return;
    const t = this.now();
    const last = this.lastPlay.get(userId);
    if (last !== undefined && t - last < MIN_PLAYTIME_GAP_MS) return;
    this.lastPlay.set(userId, t);
    if (this.lastPlay.size > 500) this.lastPlay.delete(this.lastPlay.keys().next().value as string);
    const seconds = Math.min(MAX_PLAYTIME_REPORT_S, n);
    let work: Promise<unknown>;
    try {
      work = Promise.resolve(ht.recordPlay(userId, GAME, seconds, conn.loginId ?? null)).catch((e) => this.deps.log?.("recordPlay failed", e));
    } catch (e) {
      this.deps.log?.("recordPlay failed", e);
      return;
    }
    this.deps.wait?.(work);
  }

  private out(msgs: Msg[], save: boolean) {
    if (msgs.length) this.deps.broadcast(msgs);
    if (save) this.deps.save(this.snapshot());
  }

  private track(id: string): Track {
    let t = this.tracks.get(id);
    if (!t) this.tracks.set(id, (t = newTrack()));
    return t;
  }

  private onRoll(shooter: string, prev: GameState, next: GameState, viaPhoneController: boolean) {
    const record = next.lastRoll;
    if (!record) return;
    for (const id of next.turnOrder) this.track(id);
    const outcomes = new Map<string, Outcome>([[shooter, evaluateRoll(record, next, this.track(shooter), viaPhoneController)]]);
    trackDeficits(next, this.tracks);
    if (prev.phase === "awaitingThrow" && next.phase === "matchOver") {
      for (const [id, o] of evaluateMatchEnd(next, this.tracks, this.accounts)) {
        const had = outcomes.get(id);
        outcomes.set(id, had ? { earned: [...had.earned, ...o.earned], delta: mergeDeltas(had.delta, o.delta) } : o);
      }
    }
    for (const [id, o] of outcomes) {
      const userId = this.accounts.get(id);
      if (userId) this.credit(id, userId, o);
    }
  }

  private account(userId: string): Account {
    let a = this.byUser.get(userId);
    if (a) return a;
    const fresh: Account = { base: null, session: emptyLifetime(), earned: new Set(), loading: Promise.resolve() };
    if (this.deps.ht) {
      fresh.loading = this.deps.ht
        .gameProfile(userId, GAME)
        .then((p) => {
          fresh.base = toLifetime(p.stats);
          for (const id of p.earned ?? []) fresh.earned.add(id);
        })
        .catch((e) => this.deps.log?.("gameProfile failed", e));
    }
    this.byUser.set(userId, fresh);
    return fresh;
  }

  /** Save one player's progress; toast whatever was new. Runs in the background. */
  private credit(playerId: string, userId: string, o: Outcome) {
    const ht = this.deps.ht;
    if (!ht) return;
    const acc = this.account(userId);
    const loginId = this.logins.get(playerId) ?? null;
    acc.session = applyDelta(acc.session, o.delta);
    const work = (async () => {
      await acc.loading;
      const earned = new Set(o.earned);
      if (acc.base) for (const id of lifetimeEarned(combine(acc.base, acc.session))) earned.add(id);
      const claim = [...earned].filter((id) => !acc.earned.has(id));
      for (const id of claim) acc.earned.add(id);
      try {
        const res = await ht.recordGame(userId, GAME, o.delta, claim, loginId);
        const fresh = (res?.newlyEarned ?? []).filter((x) => typeof x === "string");
        if (fresh.length) this.deps.broadcast([{ t: "achievement", playerId, ids: fresh }]);
      } catch (e) {
        for (const id of claim) acc.earned.delete(id);
        this.deps.log?.("recordGame failed", e);
      }
    })();
    this.deps.wait?.(work);
  }
}

/** Stored stats plus this session's, merged the way the account service merges them. */
export function combine(base: Lifetime, session: Lifetime): Lifetime {
  return applyDelta(base, {
    add: { rolls: session.rolls, matches: session.matches, wins: session.wins, shakerRolls: session.shakerRolls },
    or: { doubles: session.doubles },
    max: { bestStreak: session.bestStreak },
    union: { partners: session.partners },
  });
}

export function emptySaved(): Saved {
  return { players: [], game: createGame(), accounts: {}, missingSince: {} };
}
