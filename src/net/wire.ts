/**
 * THE WIRE, for a player's phone controller: the names a browser, the relay
 * and a PeerJS host must spell the same way. Shared by the browser and the
 * Worker. The game's own messages are in protocol.ts.
 *
 * The code and the wire use the same words, the House Tandem vocabulary (see
 * PHONE-CONTROLLER.md): a phone is a *phone controller*, its link to a player
 * is a *PlayerControllerSlot* that is *bound* and *unbound*, and a controller
 * is *Available* or not. Every deploy updates the table, the phone page and
 * the Worker together, so a name here may change when the vocabulary does,
 * but only on purpose: test/wire.test.ts plays a whole session and compares
 * every address and frame with a recorded capture.
 *
 * Two things still say "remote", and are marked below: the phone's
 * sessionStorage key (stored data outlives a deploy) and the page's old
 * address, which the Worker redirects.
 */

// ---- Roles ----

/** A connection's role: a player's own screen, or a phone controller. In socket addresses, PeerJS metadata and the relay's socket attachments. */
export const PHONE_CONTROLLER_ROLE = "phone-controller" as const;
export type Role = "player" | typeof PHONE_CONTROLLER_ROLE;
export const isPhoneControllerRole = (role: unknown): role is typeof PHONE_CONTROLLER_ROLE => role === PHONE_CONTROLLER_ROLE;

/**
 * What a connection's declared role means. A missing role is a player. `null`:
 * a value this version doesn't know (a page loaded before a deploy; a phone
 * controller used to say "remote"), so the connection is refused.
 */
export function readRole(declared: unknown): Role | null {
  if (declared === undefined || declared === null || declared === "player") return "player";
  return isPhoneControllerRole(declared) ? PHONE_CONTROLLER_ROLE : null;
}

// ---- Messages to the host about a PlayerControllerSlot (Msg in protocol.ts) ----

/** player → host: bind this phone controller to me, replacing any other */
export type BindPlayerControllerSlotMsg = { t: "bind-phone-controller"; phoneControllerId: string };
/** player → host: unbind my phone controller */
export type UnbindPlayerControllerSlotMsg = { t: "unbind-phone-controller" };
/** phone controller → host, on (re)connect: please send the current state */
export type PhoneControllerHelloMsg = { t: "phone-controller-hello" };

export const bindPlayerControllerSlotMsg = (phoneControllerId: string): BindPlayerControllerSlotMsg => ({ t: "bind-phone-controller", phoneControllerId });
export const unbindPlayerControllerSlotMsg = (): UnbindPlayerControllerSlotMsg => ({ t: "unbind-phone-controller" });
export const phoneControllerHelloMsg = (): PhoneControllerHelloMsg => ({ t: "phone-controller-hello" });

// ---- Messages to the relay room itself (`{ to: "server", msg }`), never relayed to anyone ----

/**
 * join: the first message on every relay socket. A phone controller sends the
 *   key from its link (so it is never in the socket's address); a player sends
 *   its House Tandem session, if it has one, and (as `phoneController`) the
 *   hash of its current phone controller key, if any.
 * phone-controller-key: a player made a new phone link (`hash`: SHA-256 of its
 *   key, hex) or unbound (no hash). Only a phone controller presenting that
 *   key may join and play for them (worker/src/phoneControllers.ts).
 */
export type ServerMsg = { t: "join"; key?: string; ht?: string; phoneController?: string } | { t: "phone-controller-key"; hash?: string };

export const joinAsPhoneControllerMsg = (key: string): ServerMsg => ({ t: "join", key });
export const joinAsPlayerMsg = (ht?: string, phoneControllerKeyHash?: string | null): ServerMsg => ({
  t: "join",
  ...(ht ? { ht } : {}),
  ...(phoneControllerKeyHash ? { phoneController: phoneControllerKeyHash } : {}),
});
export const phoneControllerKeyMsg = (keyHash?: string | null): ServerMsg => ({ t: "phone-controller-key", ...(keyHash ? { hash: keyHash } : {}) });

/** A message for the room as it arrives: nothing in it has been checked. */
export type ServerMsgReceived = { t?: unknown; key?: unknown; ht?: unknown; phoneController?: unknown; hash?: unknown };

// ---- The relay's "who is connected" message ----

/** `server: true`: the relay room is the host. `ids`: players in connection order; `phoneControllers`: phone controllers. */
export type PeersMsg = { type: "peers"; server?: true; ids: string[]; phoneControllers: string[] };
export const peersMsg = (playerIds: string[], phoneControllerIds: string[], serverHosted = true): PeersMsg => ({
  type: "peers",
  ...(serverHosted ? { server: true as const } : {}),
  ids: playerIds,
  phoneControllers: phoneControllerIds,
});

// ---- Addresses ----

/** The phone-as-controller page (phone.html). QR codes and shared links point here. */
export const PHONE_CONTROLLER_PATH = "/phone";
/**
 * Where that page was before the wire names changed. The Worker redirects it,
 * query string and all, so a QR code already on a screen or a phone tab left
 * open still gets to the page.
 */
export const FORMER_PHONE_CONTROLLER_PATH = "/remote";
/** A relay socket's address says its role only when it is a phone controller: `?role=phone-controller`. */
export const RELAY_ROLE_PARAM = "role";
/** The role a relay socket's address asks for: a player when it gives none; null when it gives one this version doesn't know. */
export const roleInRelayAddress = (url: URL): Role | null => readRole(url.searchParams.get(RELAY_ROLE_PARAM));

// ---- Close codes the relay uses for phone controllers ----

/** No first message in time. */
export const CLOSE_NO_JOIN = 4002;
/** This phone controller's key isn't registered in the room (any more). */
export const CLOSE_NOT_LINKED = 4003;

// ---- Browser storage ----

/**
 * sessionStorage, on the phone: its key for this room, kept so a refresh
 * doesn't need the link again. Stored data outlives a deploy, so this key
 * keeps the old word "remote".
 */
export const phoneControllerKeyStorageKey = (room: string) => `dice.remote.${room}`;
