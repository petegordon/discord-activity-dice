import { HostAuthority, sanitizeAvatar, type PlanFn } from "../game/host";
import { createGame, type GameState } from "../game/sevenElevenDoubles";
import type { Envelope, Msg, Player, Role, RollPlan, ThrowInput } from "./protocol";
import { Emitter, type Transport, type TransportStatus } from "./transport";
import { bindPlayerControllerSlotMsg, isPairMsgType, isPhoneControllerRole, phoneControllerHelloMsg, readPairMsg, unbindPlayerControllerSlotMsg, type PairMsg } from "./wire";

/** How long a player who disconnects (or a whole table after a host migration) has to come back before being dropped. */
export const RECONNECT_GRACE_MS = 8_000;
const PRUNE_CHECK_MS = 1_000;
/** Spacing between successive players' attempts to claim host. */
const SUCCESSION_STEP_MS = 1_500;

export type RoomEvents = {
  state: (players: Player[], game: GameState) => void;
  roll: (plan: RollPlan, game: GameState, landsInMs: number | undefined) => void;
  shake: (from: string, intensity: number) => void;
  status: (status: TransportStatus) => void;
  role: (isHost: boolean) => void;
  /** Achievements just saved to a player's House Tandem account (relay rooms only). */
  achievement: (playerId: string, ids: string[]) => void;
  /**
   * A message from our own phone controller (to a player) or from our player (to a
   * phone controller), already checked for its direction. See PairMsg in wire.ts.
   */
  pair: (from: string, msg: PairMsg) => void;
};

/**
 * `key` proves ownership of `id` (see identityKey.ts) and is never broadcast.
 * `ticket` admits a player to a Discord room on the relay (worker/src/roomTicket.ts).
 */
export type Self = { id: string; key: string; name: string; avatarUrl?: string; ticket?: string };

/**
 * Glues a transport to the game. Whoever is host runs a HostAuthority and
 * broadcasts its results; everyone (host included) renders from the same
 * "state" and "roll" messages.
 *
 * With the phone controller role (PHONE_CONTROLLER_ROLE) this is a phone
 * controller: it never joins as a player or becomes host, and only throws and
 * shakes for the player whose PlayerControllerSlot holds it.
 */
export class Room {
  players: Player[] = [];
  game: GameState = createGame();
  hostId: string | null = null;
  private authority: HostAuthority | null = null;
  private events = new Emitter<RoomEvents>();
  /** Host only: players we haven't heard from on the transport, and since when. */
  private missingSince = new Map<string, number>();
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  /** The transport's last status was "connected". */
  private connected = false;

  constructor(
    private readonly transport: Transport,
    readonly self: Self,
    private readonly plan: PlanFn,
    private readonly now: () => number = Date.now,
    readonly role: Role = "player",
  ) {
    transport.on("message", (env) => this.onMessage(env));
    transport.on("host-change", (isHost) => this.onHostChange(isHost));
    transport.on("peers", (ids) => this.onPeers(ids));
    transport.on("status", (s) => {
      this.connected = s.kind === "connected";
      this.events.emit("status", s);
    });
    if ("successionDelay" in transport) {
      (transport as { successionDelay: () => number }).successionDelay = () => this.successionDelay();
    }
  }

  get isHost() {
    return this.authority !== null;
  }

  /** The relay runs the game (see SERVER_ID). */
  get serverHosted() {
    return this.transport.serverHosted === true;
  }

  /** Who runs the table: the host, or in relay rooms the earliest-joined player. */
  get ownerId(): string | null {
    if (!this.serverHosted) return this.hostId;
    return [...this.players].sort((a, b) => a.joinedAt - b.joinedAt)[0]?.id ?? null;
  }

  /** We may start matches and rematches. */
  get canControl() {
    return this.isHost || (this.serverHosted && this.ownerId === this.self.id);
  }

  get transportKind() {
    return this.transport.kind;
  }

  on<K extends keyof RoomEvents>(event: K, cb: RoomEvents[K]) {
    this.events.on(event, cb);
  }

  join() {
    return this.transport.connect();
  }

  leave() {
    clearInterval(this.pruneTimer);
    this.transport.close();
  }

  start(target: number) {
    if (this.authority) this.broadcast(this.authority.start(target));
    else if (this.serverHosted) this.transport.send({ t: "start", target }, "host");
  }

  rematch() {
    if (this.authority) this.broadcast(this.authority.rematch());
    else if (this.serverHosted) this.transport.send({ t: "rematch" }, "host");
  }

  throwDice(input: ThrowInput) {
    if (this.authority) this.broadcast(this.authority.throw(this.self.id, input));
    else this.transport.send({ t: "throw", input }, "host");
  }

  shake(intensity: number) {
    this.transport.send({ t: "shake", intensity }, "all");
  }

  /**
   * Time in game (relay rooms only): tell the server `seconds` more of active
   * play. The relay credits it to the account it verified for this socket.
   * False if it couldn't be sent, so the caller keeps the seconds for later.
   */
  reportPlaytime(seconds: number): boolean {
    if (!this.serverHosted || this.role !== "player" || !this.connected) return false;
    this.transport.send({ t: "playtime", s: seconds }, "host");
    return true;
  }

  /**
   * Bind the phone controller `phoneControllerId` to us (replacing any other). `keyHash`
   * is the hash of the key in its link: on the relay, only a phone controller presenting
   * that key gets in. In a Discord Activity the player exists first; this binds a slot on it.
   */
  bindPlayerControllerSlot(phoneControllerId: string, keyHash?: string) {
    if (keyHash) this.transport.registerPhoneController?.(keyHash);
    this.request(bindPlayerControllerSlotMsg(phoneControllerId));
  }

  unbindPlayerControllerSlot() {
    this.transport.registerPhoneController?.(null);
    this.request(unbindPlayerControllerSlotMsg());
  }

  /**
   * To our own phone controller (from a player) or our player (from a phone
   * controller), on the relay (see PairMsg in wire.ts). A PeerJS host gets these as
   * its own; on PeerJS they reach nobody else.
   */
  sendPair(msg: PairMsg) {
    this.transport.send(msg, "host");
  }

  /** The player whose turn it is, or the shooter's phone controller. */
  isShooter(id: string) {
    const shooter = this.game.shooterId;
    if (!shooter) return false;
    const shooterPlayer = this.players.find((p) => p.id === shooter);
    return id === shooter || id === shooterPlayer?.phoneControllerId;
  }

  private request(msg: Msg) {
    if (this.authority) this.broadcast(this.authority.handle(this.self.id, msg));
    else this.transport.send(msg, "host");
  }

  /** Send to everyone else and apply locally, in that order. */
  private broadcast(msgs: Msg[]) {
    for (const msg of msgs) {
      this.transport.send(msg, "all");
      this.apply(msg);
    }
  }

  private apply(msg: Msg) {
    if (msg.t === "state") {
      if (!Array.isArray(msg.players)) return;
      // Pictures are shown as they arrive, so they are checked here too, not only by the host.
      this.players = msg.players.map(({ avatarUrl, ...p }) => {
        const clean = sanitizeAvatar(avatarUrl);
        return clean ? { ...p, avatarUrl: clean } : p;
      });
      this.game = msg.game;
      this.hostId = msg.hostId;
      this.events.emit("state", this.players, msg.game);
    } else if (msg.t === "roll") {
      this.game = msg.game;
      this.events.emit("roll", msg.plan, msg.game, msg.landsInMs);
    } else if (msg.t === "achievement" && Array.isArray(msg.ids)) {
      this.events.emit("achievement", String(msg.playerId), msg.ids.filter((x): x is string => typeof x === "string"));
    }
  }

  private onMessage(env: Envelope) {
    const { msg } = env;
    if (isPairMsgType(msg.t)) {
      // A player hears only from phone controllers, a phone controller only from players.
      const toPlayer = !isPhoneControllerRole(this.role);
      const pair = readPairMsg(msg, toPlayer);
      if (pair && env.from !== this.self.id && (env.phoneController === true) === toPlayer) this.events.emit("pair", env.from, pair);
      return;
    }
    if (msg.t === "shake") {
      const intensity = Math.min(1, Math.max(0, Number(msg.intensity) || 0));
      if (this.isShooter(env.from)) this.events.emit("shake", env.from, intensity);
      return;
    }
    if (env.to === "host") {
      if (this.authority) this.broadcast(this.authority.handle(env.from, msg, env.phoneController === true));
      return;
    }
    // Only the host broadcasts state and rolls (transports enforce this too).
    if (!this.authority) this.apply(msg);
  }

  private onHostChange(isHost: boolean) {
    if (isPhoneControllerRole(this.role)) {
      // Transports never make a phone controller the host; just ask whoever is for the state.
      this.transport.send(phoneControllerHelloMsg(), "host");
      this.events.emit("role", false);
      return;
    }
    if (isHost) {
      const authority = new HostAuthority({ selfId: this.self.id, plan: this.plan });
      const previousHost = this.hostId;
      if (this.players.length) {
        authority.restore(this.players, this.game);
        if (previousHost && previousHost !== this.self.id) authority.leave(previousHost);
        // Everyone else gets the grace period to find the new host.
        const t = this.now();
        for (const p of authority.players) if (p.id !== this.self.id) this.missingSince.set(p.id, t);
      }
      this.authority = authority;
      clearInterval(this.pruneTimer);
      this.pruneTimer = setInterval(() => this.prune(), PRUNE_CHECK_MS);
      this.broadcast(authority.join(this.self.id, { name: this.self.name, avatarUrl: this.self.avatarUrl }));
    } else {
      this.authority = null;
      this.missingSince.clear();
      clearInterval(this.pruneTimer);
      this.transport.send({ t: "hello", player: { name: this.self.name, avatarUrl: this.self.avatarUrl } }, "host");
    }
    this.events.emit("role", isHost);
  }

  /** Host only: who is connected right now (players and phone controllers). Absent players are dropped after the grace period. */
  private onPeers(ids: string[]) {
    if (!this.authority) return;
    const present = new Set(ids);
    this.broadcast(this.authority.phoneControllersAvailable(present));
    const t = this.now();
    for (const p of this.authority.players) {
      if (p.id === this.self.id || present.has(p.id)) this.missingSince.delete(p.id);
      else if (!this.missingSince.has(p.id)) this.missingSince.set(p.id, t);
    }
  }

  /** Exposed for tests; runs every second on the host. */
  prune() {
    if (!this.authority) return;
    const t = this.now();
    const gone = [...this.missingSince].filter(([, since]) => t - since >= RECONNECT_GRACE_MS).map(([id]) => id);
    if (!gone.length) return;
    for (const id of gone) this.missingSince.delete(id);
    const keep = new Set(this.authority.players.map((p) => p.id).filter((id) => !gone.includes(id)));
    this.broadcast(this.authority.prune(keep));
  }

  /** PeerJS migration: claim host in join order, skipping the host that left. */
  private successionDelay(): number {
    const order = this.players
      .filter((p) => p.id !== this.hostId)
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((p) => p.id);
    const rank = order.indexOf(this.self.id);
    return (rank === -1 ? order.length : rank) * SUCCESSION_STEP_MS;
  }
}
