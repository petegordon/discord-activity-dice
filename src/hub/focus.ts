import { keyAction, nextTile, padActions, type NavAction } from "./nav.js";

/**
 * Menu navigation on a TV: arrows, Enter and Escape, a gamepad's D-pad / A / B,
 * or a phone controller's Menu sheet (`nav` messages) move a focus ring among the
 * visible buttons of whatever menu is showing, and press them.
 *
 * The scope is the open dialog if there is one (an element with aria-modal="true"
 * or data-nav-modal), else the whole page. The dice cup and the game itself use
 * no keys or gamepad buttons, so nothing here takes one from gameplay.
 */

/** What kind of element has focus, as far as keys go. */
export type FocusKind = "none" | "text" | "select" | "other";

/**
 * Whether a key press is ours to handle, or belongs to the browser.
 * A text field keeps its letters and left/right; up/down/Escape leave it and
 * Enter submits it the browser's way. Enter and Space on a focused button are
 * the browser's own click. A select keeps up/down to change its value.
 */
export function keyIsOurs(action: NavAction | null, key: string, focused: FocusKind): boolean {
  if (!action) return false;
  if (focused === "text") return action === "up" || action === "down" || key === "Escape";
  if (key === "Backspace") return false;
  if (focused === "select") return action === "left" || action === "right" || action === "back";
  if (focused === "other" && action === "ok") return false;
  return true;
}

const FOCUSABLE = 'button, a[href]:not([target="_blank"]), input:not([type="hidden"]), select, textarea';
const MODAL = '[aria-modal="true"], [data-nav-modal]';
const RING = "nav-focus";

export type NavOptions = {
  /** Close the open sheet, if any. */
  back: () => void;
};

export class TvNav {
  private padHeld = new Set<NavAction>();
  private polling = false;

  constructor(private readonly options: NavOptions) {
    document.addEventListener("keydown", (e) => this.onKey(e));
    addEventListener("gamepadconnected", () => this.pollPads());
    document.addEventListener("focusout", (e) => (e.target as Element | null)?.classList?.remove(RING));
  }

  /** Do one menu action: from a phone controller, a gamepad or a key. */
  act(action: NavAction) {
    if (action === "back") {
      this.options.back();
      return;
    }
    const items = this.items();
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    if (action === "ok") {
      if (current === -1) this.focus(this.preferred(items));
      else this.press(items[current]);
      return;
    }
    if (current === -1) {
      this.focus(this.preferred(items));
      return;
    }
    const rects = items.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    });
    this.focus(items[nextTile(rects, current, action)]);
  }

  private onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const action = keyAction(e.key);
    if (!keyIsOurs(action, e.key, focusKind(document.activeElement))) return;
    e.preventDefault();
    if (e.key === "Escape" && focusKind(document.activeElement) === "text") (document.activeElement as HTMLElement).blur();
    this.act(action!);
  }

  private pollPads() {
    if (this.polling) return;
    this.polling = true;
    const tick = () => {
      const pads = navigator.getGamepads?.() ?? [];
      const pad = Array.from(pads).find((p) => p && p.connected);
      if (!pad) {
        this.polling = false;
        this.padHeld.clear();
        return;
      }
      const { pressed, held } = padActions(pad, this.padHeld);
      this.padHeld = held;
      if (document.visibilityState === "visible") for (const a of pressed) this.act(a);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** The visible, enabled controls of the open dialog, or of the page. */
  private items(): HTMLElement[] {
    const modals = Array.from(document.querySelectorAll<HTMLElement>(MODAL)).filter(visible);
    const scope: ParentNode = modals[modals.length - 1] ?? document;
    return Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => visible(el) && !(el as HTMLButtonElement).disabled && el.tabIndex >= 0 && !el.closest("[hidden]"),
    );
  }

  /** Where focus starts: the main button of the menu, else the first control. */
  private preferred(items: HTMLElement[]) {
    return items.find((el) => el.classList.contains("primary")) ?? items[0];
  }

  private focus(el: HTMLElement) {
    document.querySelectorAll("." + RING).forEach((x) => x.classList.remove(RING));
    el.classList.add(RING);
    el.focus({ preventScroll: true });
  }

  /** OK: press a button or link; a select steps to its next choice; a text field submits its form. */
  private press(el: HTMLElement) {
    if (el instanceof HTMLSelectElement) {
      if (el.options.length) el.selectedIndex = (el.selectedIndex + 1) % el.options.length;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.form && el.form.checkValidity()) el.form.requestSubmit();
      else el.focus();
    } else el.click();
  }
}

function focusKind(el: Element | null): FocusKind {
  if (!el || el === document.body) return "none";
  if (el instanceof HTMLSelectElement) return "select";
  if (el instanceof HTMLTextAreaElement) return "text";
  if (el instanceof HTMLInputElement) return ["button", "submit", "checkbox", "radio", "reset"].includes(el.type) ? "other" : "text";
  if ((el as HTMLElement).isContentEditable) return "text";
  return "other";
}

function visible(el: HTMLElement) {
  if (el.closest("[hidden]")) return false;
  return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
