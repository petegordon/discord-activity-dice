import { hubFromReferrer, isHubRoom, PLAY_HUB, takeHandoff, type HubRoom } from "./play-handoff.js";

/**
 * A table opened from the House Tandem games hub (play.housetandem.com) on a TV.
 * The hub hands over its room in the URL fragment (play-handoff.js); this tab
 * remembers it in sessionStorage, so a reload still knows where "← Games" goes.
 *
 * `fresh`: the hand-off arrived with this page load, so the hub's phones are
 * still waiting to be sent here (sendPhonesTo). A reload is not fresh.
 */
export type HubSession = { room: HubRoom; hub: string; fresh: boolean };

export const HUB_SESSION_KEY = "dice.hub";

type KeyValue = Pick<Storage, "getItem" | "setItem">;

/** What a hand-off in the address bar, or else this tab's stored one, says. Pure. */
export function decideHubSession(taken: HubRoom | null, stored: string | null, referrer: string): HubSession | null {
  if (taken) return { room: taken, hub: hubFromReferrer(referrer), fresh: true };
  if (!stored) return null;
  try {
    const s = JSON.parse(stored) as { room?: unknown; hub?: unknown };
    if (!isHubRoom(s.room)) return null;
    const hub = typeof s.hub === "string" && hubFromReferrer(s.hub) === s.hub ? s.hub : PLAY_HUB;
    return { room: s.room, hub, fresh: false };
  } catch {
    return null;
  }
}

/**
 * Take the hub's hand-off from this page's address (removing it), or this tab's
 * remembered one. Call before the room code is chosen: standaloneRoom() rewrites the URL.
 */
export function startHubSession(storage: KeyValue | null = safeSessionStorage(), referrer = document.referrer): HubSession | null {
  const taken = takeHandoff();
  let stored: string | null = null;
  try {
    stored = storage?.getItem(HUB_SESSION_KEY) ?? null;
  } catch {
    // storage unavailable
  }
  const session = decideHubSession(taken, stored, referrer);
  if (session?.fresh) {
    try {
      storage?.setItem(HUB_SESSION_KEY, JSON.stringify({ room: session.room, hub: session.hub }));
    } catch {
      // not remembered; "← Games" works until a reload
    }
  }
  return session;
}

function safeSessionStorage(): KeyValue | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}
