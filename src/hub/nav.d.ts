// Types for nav.js, a copy of the games hub's tile navigation (tandemonium-controller-lab play/site/nav.js).

export type NavDir = "up" | "down" | "left" | "right";
export type NavAction = NavDir | "ok" | "back";
export type Rect = { x: number; y: number; w: number; h: number };
export function nextTile(rects: Rect[], from: number, dir: string): number;
export function keyAction(key: string): NavAction | null;
export function padActions(
  pad: { buttons: readonly { pressed: boolean }[]; axes: readonly number[] },
  held: Set<NavAction>,
): { pressed: NavAction[]; held: Set<NavAction> };
