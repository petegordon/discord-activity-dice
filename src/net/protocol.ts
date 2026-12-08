import type { Faces } from "../game/rules";
import type { GameState } from "../game/sevenElevenDoubles";
import type { Quat, Vec3 } from "../dice/faces";
import type { BindPlayerControllerSlotMsg, PairMsg, PhoneControllerHelloMsg, UnbindPlayerControllerSlotMsg } from "./wire";

export type { Role, ServerMsg } from "./wire";

/**
 * A person at the table. A player's PlayerControllerSlot for a phone is the two
 * phoneController… fields: there is no slot object, the slot exists while
 * `phoneControllerId` is present. See PHONE-CONTROLLER.md.
 */
export type Player = {
  id: string;
  name: string;
  avatarUrl?: string;
  color: string;
  joinedAt: number;
  /** Id of the phone controller bound to this player. Present for as long as the slot exists. */
  phoneControllerId?: string;
  /** Whether that phone controller is Available (its page is open and connected) right now. */
  phoneControllerAvailable?: boolean;
};

/** A throw gesture, already reduced to table space. See input/throw.ts. */
export type ThrowInput = {
  /** Unit vector on the table: x = sideways (right +), y = forward (away from the shooter). */
  dir: [number, number];
  /** 0..1 */
  speed: number;
  /** 0..1 */
  spin: number;
  source: "motion" | "flick" | "button";
};

export type BodyInit = { pos: Vec3; quat: Quat; vel: Vec3; angVel: Vec3 };

export type RollPlan = {
  rollId: string;
  shooter: string;
  faces: Faces;
  bodies: [BodyInit, BodyInit];
};

export type Msg =
  /** peer → host, on (re)connect */
  | { t: "hello"; player: { name: string; avatarUrl?: string } }
  /** host → all, whenever players or game change outside a roll */
  | { t: "state"; players: Player[]; game: GameState; hostId: string }
  /** shooter → all, ~15 Hz while holding the dice; 0 = stopped */
  | { t: "shake"; intensity: number }
  /** shooter → host */
  | { t: "throw"; input: ThrowInput }
  /** host → all. `game` is the state to show once the dice settle, about `landsInMs` after this arrives. */
  | { t: "roll"; plan: RollPlan; game: GameState; landsInMs?: number }
  /** player → host: bind this phone controller to me, replacing any other (wire.ts) */
  | BindPlayerControllerSlotMsg
  /** player → host: unbind my phone controller (wire.ts) */
  | UnbindPlayerControllerSlotMsg
  /** phone controller → host, on (re)connect: please send the current state (wire.ts) */
  | PhoneControllerHelloMsg
  /** table owner → server host (relay rooms): start a match */
  | { t: "start"; target: number }
  /** table owner → server host (relay rooms): back to the lobby after a match */
  | { t: "rematch" }
  /** server host → all: these achievements were just saved to that player's House Tandem account */
  | { t: "achievement"; playerId: string; ids: string[] }
  /** signed-in player → server host (relay rooms): `s` more seconds of active play (a delta, never a total) */
  | { t: "playtime"; s: number }
  /** a player's screen ↔ its own phone controller, passed along by the relay, never to the game (wire.ts) */
  | PairMsg;

export type Target = "host" | "all";

/**
 * `phoneController`: the sender connected as a phone controller. Set by the
 * relay or the PeerJS host, never taken from the sender.
 */
export type Envelope = { from: string; to: Target; msg: Msg; phoneController?: boolean };

/** The only message type a non-host may broadcast; transports drop the rest. */
export const CLIENT_BROADCASTS: ReadonlySet<string> = new Set(["shake"]);

const MSG_TYPES = new Set<string>([
  "hello",
  "state",
  "shake",
  "throw",
  "roll",
  "bind-phone-controller",
  "unbind-phone-controller",
  "phone-controller-hello",
  "start",
  "rematch",
  "achievement",
  "playtime",
  "go",
  "tv-info",
  "nav",
  "games",
]);

/**
 * In relay rooms the Durable Object is the host (it picks the dice and keeps
 * score), so a tampered browser can't fake a roll. Its messages come from this id.
 */
export const SERVER_ID = "server";

/** Light structural validation for anything arriving off the wire. */
export function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const msg = v.msg as Record<string, unknown> | undefined;
  return (
    typeof v.from === "string" &&
    (v.to === "host" || v.to === "all") &&
    !!msg &&
    typeof msg === "object" &&
    typeof msg.t === "string" &&
    MSG_TYPES.has(msg.t)
  );
}
