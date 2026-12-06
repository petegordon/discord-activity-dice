import { isPhoneControllerRole } from "../../src/net/wire";
import type { Attachment } from "./wire";

/**
 * Connection order decides the host: the earliest *player*. Phone controllers
 * are listed separately and can never be host (see PHONE-CONTROLLER.md).
 * Attachments from before roles existed count as players.
 */
export function splitPeers<T extends { att: Attachment }>(sockets: T[]): { players: T[]; phoneControllers: T[] } {
  const ordered = [...sockets].sort((a, b) => a.att.joinedAt - b.att.joinedAt || a.att.id.localeCompare(b.att.id));
  return {
    players: ordered.filter((s) => !isPhoneControllerRole(s.att.role)),
    phoneControllers: ordered.filter((s) => isPhoneControllerRole(s.att.role)),
  };
}

/** A login id from the account service: an integer, or null when there is none (an older service doesn't send it). */
export function loginIdOf(v: unknown): number | null {
  const n = typeof v === "string" && /^[0-9]{1,16}$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}
