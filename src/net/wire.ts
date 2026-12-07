/**
 * THE WIRE: every name that travels between a browser and the relay or the
 * host, or that a browser stores, where that name is from the old vocabulary
 * ("remote", "pair"). Shared by the browser and the Worker.
 *
 * The code calls these things by the House Tandem vocabulary: a phone is a
 * *phone controller*, its link to a player is a *PlayerControllerSlot* that is
 * *bound* and *unbound*, and a controller is *Available* or not (see
 * PHONE-CONTROLLER.md). The names below are older than that and CAN NOT
 * CHANGE: the relay Worker and the pages are deployed separately, tabs stay
 * open across deploys, and QR codes and shared links are already out there.
 * So the old names live here, and only here; everything else goes through
 * these constants, types and small functions.
 *
 *   on the wire / stored        in the code
 *   -------------------------   ------------------------------------------
 *   role "remote"               PHONE_CONTROLLER_ROLE (a phone controller)
 *   msg "pair" { remoteId }     bindPlayerControllerSlotMsg(phoneControllerId)
 *   msg "unpair"                unbindPlayerControllerSlotMsg()
 *   msg "remote-hello"          phoneControllerHelloMsg()
 *   to the relay: "remote-key"  phoneControllerKeyMsg(keyHash)
 *   to the relay: join.remote   joinAsPlayerMsg(…, phoneControllerKeyHash)
 *   player.remoteId             phoneControllerIdOf(player)
 *   player.remoteOnline         phoneControllerAvailableOf(player)
 *   envelope.remote             isFromPhoneController(envelope)
 *   peers.remotes               phoneControllerIdsInPeers(peers)
 *   /remote?room=…&t=…#k=…      PHONE_CONTROLLER_PATH (src/phoneController/link.ts)
 *   …/relay/<room>?role=remote  RELAY_ROLE_PARAM + PHONE_CONTROLLER_ROLE
 *   sessionStorage dice.remote.<room>   phoneControllerKeyStorageKey(room)
 *
 * test/wire.test.ts plays a whole session and compares every address and
 * frame with a capture made before the rename. If you change anything here,
 * that test fails, and it should.
 */

// ---- Roles ----

/** A connection's role: a player's own screen, or a phone controller. In socket addresses, PeerJS metadata and the relay's socket attachments. */
export const PHONE_CONTROLLER_ROLE = "remote" as const;
export type Role = "player" | typeof PHONE_CONTROLLER_ROLE;
export const isPhoneControllerRole = (role: unknown): role is typeof PHONE_CONTROLLER_ROLE => role === PHONE_CONTROLLER_ROLE;

// ---- The PlayerControllerSlot, as two fields on a player in every "state" message (and in the relay's saved table) ----

export type PlayerControllerSlotFields = {
  /** Id of the phone controller bound to this player. Present for as long as the slot exists. */
  remoteId?: string;
  /** Whether that phone controller is Available (its page is open and connected) right now. */
  remoteOnline?: boolean;
};

export const phoneControllerIdOf = (player: PlayerControllerSlotFields): string | undefined => player.remoteId;
/** Undefined for a player with no slot. */
export const phoneControllerAvailableOf = (player: PlayerControllerSlotFields): boolean | undefined => player.remoteOnline;

/** The two fields of a slot, as they appear on a player. */
export const playerControllerSlotFields = (phoneControllerId: string, available: boolean): Required<PlayerControllerSlotFields> => ({
  remoteId: phoneControllerId,
  remoteOnline: available,
});

/** A slot begins: the phone controller is not Available until it connects. */
export function writePlayerControllerSlot(player: PlayerControllerSlotFields, phoneControllerId: string) {
  player.remoteId = phoneControllerId;
  player.remoteOnline = false;
}

export function erasePlayerControllerSlot(player: PlayerControllerSlotFields) {
  delete player.remoteId;
  delete player.remoteOnline;
}

export function writePhoneControllerAvailable(player: PlayerControllerSlotFields, available: boolean) {
  player.remoteOnline = available;
}

// ---- Messages to the host (the `t` of a Msg; see protocol.ts) ----

export const MSG_BIND_PLAYER_CONTROLLER_SLOT = "pair" as const;
export const MSG_UNBIND_PLAYER_CONTROLLER_SLOT = "unpair" as const;
export const MSG_PHONE_CONTROLLER_HELLO = "remote-hello" as const;

/** player → host: bind this phone controller to me, replacing any other */
export type BindPlayerControllerSlotMsg = { t: typeof MSG_BIND_PLAYER_CONTROLLER_SLOT; remoteId: string };
/** player → host: unbind my phone controller */
export type UnbindPlayerControllerSlotMsg = { t: typeof MSG_UNBIND_PLAYER_CONTROLLER_SLOT };
/** phone controller → host, on (re)connect: please send the current state */
export type PhoneControllerHelloMsg = { t: typeof MSG_PHONE_CONTROLLER_HELLO };

export const bindPlayerControllerSlotMsg = (phoneControllerId: string): BindPlayerControllerSlotMsg => ({ t: MSG_BIND_PLAYER_CONTROLLER_SLOT, remoteId: phoneControllerId });
export const unbindPlayerControllerSlotMsg = (): UnbindPlayerControllerSlotMsg => ({ t: MSG_UNBIND_PLAYER_CONTROLLER_SLOT });
export const phoneControllerHelloMsg = (): PhoneControllerHelloMsg => ({ t: MSG_PHONE_CONTROLLER_HELLO });
/** The phone controller a bind message names. It came off the wire, so check it before use. */
export const phoneControllerIdInMsg = (msg: BindPlayerControllerSlotMsg): unknown => msg.remoteId;

// ---- Messages to the relay room itself (`{ to: "server", msg }`), never relayed to anyone ----

export const SERVER_MSG_JOIN = "join" as const;
export const SERVER_MSG_PHONE_CONTROLLER_KEY = "remote-key" as const;

/**
 * join: the first message on every relay socket. A phone controller sends the
 *   key from its link (so it is never in the socket's address); a player sends
 *   its House Tandem session, if it has one, and (as `remote`) the hash of its
 *   current phone controller key, if any.
 * remote-key: a player made a new phone link (`hash`: SHA-256 of its key, hex)
 *   or unbound (no hash). Only a phone controller presenting that key may join
 *   and play for them (worker/src/phoneControllers.ts).
 */
export type ServerMsg = { t: typeof SERVER_MSG_JOIN; key?: string; ht?: string; remote?: string } | { t: typeof SERVER_MSG_PHONE_CONTROLLER_KEY; hash?: string };

export const joinAsPhoneControllerMsg = (key: string): ServerMsg => ({ t: SERVER_MSG_JOIN, key });
export const joinAsPlayerMsg = (ht?: string, phoneControllerKeyHash?: string | null): ServerMsg => ({
  t: SERVER_MSG_JOIN,
  ...(ht ? { ht } : {}),
  ...(phoneControllerKeyHash ? { remote: phoneControllerKeyHash } : {}),
});
export const phoneControllerKeyMsg = (keyHash?: string | null): ServerMsg => ({ t: SERVER_MSG_PHONE_CONTROLLER_KEY, ...(keyHash ? { hash: keyHash } : {}) });

/** A message for the room as it arrives: nothing in it has been checked. */
export type ServerMsgReceived = { t?: unknown; key?: unknown; ht?: unknown; remote?: unknown; hash?: unknown };
/** The phone controller key hash a player's join message carries, if any. */
export const phoneControllerKeyHashInJoin = (msg: ServerMsgReceived): unknown => msg.remote;

// ---- Who sent an envelope ----

/**
 * `remote` is set by the relay or the PeerJS host when the sender connected
 * as a phone controller. It is never taken from the sender.
 */
export type SenderStamp = { remote?: boolean };
export const isFromPhoneController = (envelope: SenderStamp): boolean => envelope.remote === true;
/** PeerJS host: always stamps, true or false. */
export const stampSender = <T extends object>(envelope: T, fromPhoneController: boolean | undefined): T & SenderStamp => ({ ...envelope, remote: fromPhoneController });
/** Relay: stamps only what a phone controller sent. */
export const phoneControllerStamp = (fromPhoneController: boolean): SenderStamp => (fromPhoneController ? { remote: true } : {});

// ---- The relay's "who is connected" message ----

/** `server: true`: the relay room is the host. `ids`: players in connection order; `remotes`: phone controllers. */
export type PeersMsg = { type: "peers"; server?: true; ids: string[]; remotes: string[] };
export const peersMsg = (playerIds: string[], phoneControllerIds: string[], serverHosted = true): PeersMsg => ({
  type: "peers",
  ...(serverHosted ? { server: true as const } : {}),
  ids: playerIds,
  remotes: phoneControllerIds,
});
export const phoneControllerIdsInPeers = (peers: object | undefined): unknown => (peers as { remotes?: unknown } | undefined)?.remotes;

// ---- Addresses ----

/** The phone-as-controller page. QR codes and shared links point here, so the path stays. */
export const PHONE_CONTROLLER_PATH = "/remote";
/** A relay socket's address says its role only when it is a phone controller: `?role=remote`. */
export const RELAY_ROLE_PARAM = "role";
export const roleInRelayAddress = (url: URL): Role => (isPhoneControllerRole(url.searchParams.get(RELAY_ROLE_PARAM)) ? PHONE_CONTROLLER_ROLE : "player");

// ---- Close codes the relay uses for phone controllers ----

/** No first message in time. */
export const CLOSE_NO_JOIN = 4002;
/** This phone controller's key isn't registered in the room (any more). */
export const CLOSE_NOT_LINKED = 4003;

// ---- Browser storage ----

/** sessionStorage, on the phone: its key for this room, kept so a refresh doesn't need the link again. */
export const phoneControllerKeyStorageKey = (room: string) => `dice.remote.${room}`;
