import { type Role } from "../../src/net/wire";

/**
 * THE WIRE, Worker side: what the relay room keeps on each socket (its
 * attachment, which survives hibernation and so outlives a deploy) and in
 * storage. Names here that come from the old vocabulary ("remote", "orphaned")
 * CAN NOT CHANGE while rooms are open; the code reaches them through this
 * module and calls things by the House Tandem vocabulary (PHONE-CONTROLLER.md).
 *
 * Everything that travels between a browser and the relay (message types,
 * field names, the role in the address, close codes) is in src/net/wire.ts,
 * which the Worker shares with the browser.
 *
 *   stored                      in the code
 *   -------------------------   ------------------------------------------
 *   attachment.role "remote"    isPhoneControllerRole(att.role)  (src/net/wire.ts)
 *   attachment.remoteHash       phoneControllerKeyHashOf(att), withPhoneControllerKeyHash(att, hash)
 *   attachment.orphanedAt       a phone controller: since when its player has had no connection
 *   storage key "table"         the saved table (Saved in table.ts); its players carry
 *                               remoteId / remoteOnline (src/net/wire.ts)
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
  remoteHash?: string;
  /** Phone controller: still to send its key; not part of the room yet. */
  pending?: boolean;
  /** Phone controller: the hash of the key it presented, and the player who registered it. */
  keyHash?: string;
  owner?: string;
  /** Phone controller: since when its player has had no connection. */
  orphanedAt?: number;
};

/** Player: the hash of the key its phone controller must present, if it has registered one. */
export const phoneControllerKeyHashOf = (att: Attachment): string | undefined => att.remoteHash;

/** The same attachment with that registration set, or (null) cleared. */
export function withPhoneControllerKeyHash(att: Attachment, keyHash: string | null): Attachment {
  const { remoteHash: _old, ...rest } = att;
  return { ...rest, ...(keyHash ? { remoteHash: keyHash } : {}) };
}

/** Where the table is saved in the room's storage. */
export const TABLE_STORAGE_KEY = "table";
