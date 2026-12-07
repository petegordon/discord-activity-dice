import { FORMER_PHONE_CONTROLLER_PATH, PHONE_CONTROLLER_PATH, type Role } from "../../src/net/wire";

/**
 * THE WIRE, Worker side: what the relay room keeps on each socket (its
 * attachment, which survives hibernation) and in storage, and the redirect
 * for the phone page's old address.
 *
 * Everything that travels between a browser and the relay (message types,
 * field names, the role in the address, close codes) is in src/net/wire.ts,
 * which the Worker shares with the browser.
 *
 * A deploy closes every socket, so an attachment written by an earlier
 * version is never read. Storage does outlive a deploy: see
 * TABLE_STORAGE_KEY and readSavedPlayers below.
 */
export type Attachment = {
  id: string;
  joinedAt: number;
  lastShake?: number;
  role?: Role;
  userId?: string;
  loginId?: number;
  /** Player: the room has read its first message (see ServerMsg "join" in src/net/wire.ts). */
  joined?: boolean;
  /** Player: not a Discord room, so its first message may carry a House Tandem session. */
  web?: boolean;
  /** Player: the SHA-256 of the key in its current phone link (worker/src/phoneControllers.ts). */
  phoneControllerKeyHash?: string;
  /** Phone controller: still to send its key; not part of the room yet. */
  pending?: boolean;
  /** Phone controller: the hash of the key it presented, and the player who registered it. */
  keyHash?: string;
  owner?: string;
  /** Phone controller: since when its player has had no connection. */
  orphanedAt?: number;
};

/** The same attachment with the player's phone controller key registration set, or (null) cleared. */
export function withPhoneControllerKeyHash(att: Attachment, keyHash: string | null): Attachment {
  const { phoneControllerKeyHash: _old, ...rest } = att;
  return { ...rest, ...(keyHash ? { phoneControllerKeyHash: keyHash } : {}) };
}

/**
 * Where the table is saved in the room's storage (Saved in table.ts). Its
 * players are stored as they appear in a "state" message, so a slot is the
 * two fields phoneControllerId / phoneControllerAvailable.
 */
export const TABLE_STORAGE_KEY = "table";

/**
 * Players from a saved table. A table saved before the wire names changed
 * spelled a player's slot `remoteId` / `remoteOnline`; storage outlives a
 * deploy, so those are read here, once, into today's names (the bound phone
 * stays bound) and never reach a "state" message. The next save writes the
 * new names.
 */
export function readSavedPlayers<P extends object>(players: P[] | undefined): P[] {
  return (players ?? []).map((stored) => {
    const { remoteId, remoteOnline, ...player } = stored as P & { remoteId?: unknown; remoteOnline?: unknown };
    const slot = player as { phoneControllerId?: string; phoneControllerAvailable?: boolean };
    if (slot.phoneControllerId === undefined && typeof remoteId === "string") {
      slot.phoneControllerId = remoteId;
      slot.phoneControllerAvailable = remoteOnline === true;
    }
    return player as unknown as P;
  });
}

/**
 * The phone controller page used to be at /remote. A QR code still on a screen,
 * a link already shared or a phone tab left open asks for it once more, so send
 * it on to the page's new address with its query string. The key is in the
 * fragment, which the browser keeps across a redirect.
 */
export function movedPhoneControllerPage(url: URL): string | null {
  const path = url.pathname.replace(/\/$/, "").replace(/\.html$/, "");
  if (path !== FORMER_PHONE_CONTROLLER_PATH) return null;
  return new URL(PHONE_CONTROLLER_PATH + url.search, url.origin).toString();
}
