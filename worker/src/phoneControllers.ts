import { isPhoneControllerRole } from "../../src/net/wire";
import type { Attachment } from "./wire";

/**
 * Which phone controllers a room takes.
 *
 * A player's phone link carries a random key after the #. The player's own
 * client (already admitted to the room) registers the SHA-256 of that key over
 * its socket: in its first message, and again whenever it makes a new link or
 * unbinds. A phone controller's socket joins the room only by presenting, in
 * its first message, a key whose hash a player there has registered; it then
 * plays for that player and nobody else. Until then it is not part of the
 * room: it is not listed, hears nothing and counts toward nothing but a small
 * waiting list. Anything else from it, or no first message in time, closes it.
 *
 * The registration lives on the player's socket, so it goes when the player
 * unbinds, makes a new link or leaves. A phone controller whose registration
 * is gone is closed at once; when its player has only dropped for a moment (no
 * socket, or a new one that hasn't said its first message yet) it is kept for
 * PHONE_CONTROLLER_GRACE_MS, and in that time the same phone controller may
 * also reconnect.
 *
 * These are pure functions over the sockets' attachments; the Durable Object
 * (worker/src/index.ts) applies what they decide. The attachment's stored
 * field names, and the close codes, are in the wire modules
 * (worker/src/wire.ts, src/net/wire.ts).
 */
export const HASH_RE = /^[0-9a-f]{64}$/;
/** A phone controller's id is the first 16 hex chars of its key's hash (src/net/identityKey.ts). */
export const phoneControllerIdFromKeyHash = (hash: string) => hash.slice(0, 16);

/** How long a phone controller outlasts its player's connection. */
export const PHONE_CONTROLLER_GRACE_MS = 10_000;
/** A new phone controller socket has this long to send its key. */
export const JOIN_DEADLINE_MS = 5_000;
/** Phone controller sockets that may be waiting to send their key at once, per room. */
export const MAX_WAITING = 8;

type Sock = { att: Attachment };

const isPlayer = (s: Sock) => !isPhoneControllerRole(s.att.role);
const isPhoneController = (s: Sock) => isPhoneControllerRole(s.att.role) && !s.att.pending;

/**
 * A player registering (`hash`) or clearing (null/undefined) their phone controller key.
 * Returns what to keep on the player's socket: the hash, or null for none.
 * `undefined` means the request is refused and nothing changes: not a hash, or
 * its phone controller id is already someone else's (another player's registration,
 * a phone controller playing for another player, or a player's own id).
 */
export function registration(sockets: Sock[], playerId: string, hash: unknown): string | null | undefined {
  if (hash === null || hash === undefined) return null;
  if (typeof hash !== "string" || !HASH_RE.test(hash)) return undefined;
  const id = phoneControllerIdFromKeyHash(hash);
  for (const s of sockets) {
    if (isPlayer(s)) {
      if (s.att.id === id) return undefined;
      const registered = s.att.phoneControllerKeyHash;
      if (s.att.id !== playerId && registered && phoneControllerIdFromKeyHash(registered) === id) return undefined;
    } else if (isPhoneController(s) && s.att.id === id && s.att.owner !== playerId) return undefined;
  }
  return hash;
}

/**
 * The player a phone controller plays for, given the hash of the key it
 * presented, or null when the room doesn't take it. `orphanedAt` carries over
 * when the phone controller reconnects while its player is away.
 */
export function phoneControllerOwner(sockets: Sock[], phoneControllerId: string, hash: string): { owner: string; orphanedAt?: number } | null {
  if (!HASH_RE.test(hash) || phoneControllerIdFromKeyHash(hash) !== phoneControllerId) return null;
  const player = sockets.find((s) => isPlayer(s) && s.att.phoneControllerKeyHash === hash);
  if (player) return { owner: player.att.id };
  const earlier = sockets.find((s) => isPhoneController(s) && s.att.id === phoneControllerId && s.att.keyHash === hash && s.att.owner);
  if (earlier) return { owner: earlier.att.owner!, ...(earlier.att.orphanedAt !== undefined ? { orphanedAt: earlier.att.orphanedAt } : {}) };
  return null;
}

/**
 * Look over the room's phone controllers: which sockets to close (their registration is
 * gone, their player stayed away, or they never sent a key) and which
 * attachments to update (a player went missing or came back).
 */
export function reviewPhoneControllers<T extends Sock>(sockets: T[], now: number): { close: T[]; update: { sock: T; att: Attachment }[] } {
  const close: T[] = [];
  const update: { sock: T; att: Attachment }[] = [];
  for (const s of sockets) {
    const a = s.att;
    if (!isPhoneControllerRole(a.role)) continue;
    if (a.pending) {
      if (now - a.joinedAt > JOIN_DEADLINE_MS) close.push(s);
      continue;
    }
    // The player's socket, once it has said what its phone controller key is.
    const owners = sockets.filter((p) => isPlayer(p) && p.att.id === a.owner && p.att.joined);
    if (owners.length) {
      if (!a.keyHash || !owners.some((p) => p.att.phoneControllerKeyHash === a.keyHash)) close.push(s);
      else if (a.orphanedAt !== undefined) {
        const { orphanedAt: _gone, ...rest } = a;
        update.push({ sock: s, att: rest });
      }
    } else if (a.orphanedAt === undefined) update.push({ sock: s, att: { ...a, orphanedAt: now } });
    else if (now - a.orphanedAt > PHONE_CONTROLLER_GRACE_MS) close.push(s);
  }
  return { close, update };
}

/**
 * Who gets a message between a player's screen and its own phone controller
 * (PairMsg in src/net/wire.ts): from a player, the phone controllers playing
 * for them; from a phone controller, the player it plays for. Nobody else.
 */
export function pairRecipients<T extends Sock>(sockets: T[], sender: Attachment): T[] {
  if (isPhoneControllerRole(sender.role)) {
    if (sender.pending || !sender.owner) return [];
    return sockets.filter((s) => isPlayer(s) && s.att.id === sender.owner);
  }
  return sockets.filter((s) => isPhoneController(s) && s.att.owner === sender.id);
}
