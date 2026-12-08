// Types for play-handoff.js, a byte-for-byte copy of the games hub's hand-off helper
// (tandemonium-controller-lab play/site/handoff.js). Keep the .js identical to the lab's copy.

export const HANDOFF_VERSION: number;
export const PLAY_HUB: string;
export const PAD_RELAY: string;
export type HubRoom = { code: string; hostKey: string; shared: string };
export function isHubRoom(r: unknown): r is HubRoom;
export function handoffFragment(room: HubRoom): string;
export function parseHandoff(hash: string | null | undefined): HubRoom | null;
export function withHandoff(url: string, room: HubRoom): string;
export function takeHandoff(loc?: Pick<Location, "hash" | "pathname" | "search">, hist?: Pick<History, "replaceState" | "state">): HubRoom | null;
export function backToGamesUrl(room: HubRoom, hub?: string): string;
export function hubPhoneUrl(room: HubRoom, hub?: string): string;
export function isHubHost(hostname: string): boolean;
export function hubFromReferrer(referrer: string): string;
export function isAllowedPhoneUrl(url: string, ownOrigin?: string): boolean;
export function sendPhonesTo(
  room: HubRoom,
  phoneUrl: (order: number, n: number) => string | null | Promise<string | null>,
  opts?: { relay?: string; settleMs?: number; timeoutMs?: number; WebSocketImpl?: typeof WebSocket },
): Promise<number[]>;
