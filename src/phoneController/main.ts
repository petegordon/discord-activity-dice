import "./phoneController.css";
import { createGame, type GameState } from "../game/sevenElevenDoubles";
import { CalibrationSheet } from "../input/calibrateUI";
import { ThrowController } from "../input/controller";
import { playerIdFromKey } from "../net/identityKey";
import { PeerJsTransport } from "../net/peerjs";
import { peerOptions } from "../net/peerOptions";
import type { Player } from "../net/protocol";
import { RelayTransport } from "../net/relay";
import { Room } from "../net/room";
import type { TransportStatus } from "../net/transport";
import { PHONE_CONTROLLER_ROLE, phoneControllerKeyStorageKey, type NavPress } from "../net/wire";
import { isAllowedPhoneUrl } from "../hub/play-handoff.js";
import { apiBase, debug } from "../platform/env";
import { hitLabel } from "../ui";
import { parsePhoneControllerLink } from "./link";

/**
 * The phone-as-controller page: a phone browser tab that shakes and throws for
 * a player at a table running elsewhere (Discord, a desktop). This tab is the
 * phone controller. See PHONE-CONTROLLER.md.
 */

/** If the host never answers a throw, give the dice back after this long. */
const THROW_ACK_TIMEOUT_MS = 4_000;
const AFTER_LANDING_MS = 700;
/** Used if an older host doesn't say when the dice land. */
const DEFAULT_LANDING_MS = 3_000;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function message(title: string, text: string, retry = false) {
  $("pc-msg-title").textContent = title;
  $("pc-msg-text").textContent = text;
  $("pc-retry").hidden = !retry;
  $("pc-message").hidden = false;
}

/** The key arrives in the link's fragment; keep it for refreshes, then take it out of the address bar. */
function phoneControllerKey(room: string, fromLink: string | null): string | null {
  const storageKey = phoneControllerKeyStorageKey(room);
  try {
    if (fromLink) sessionStorage.setItem(storageKey, fromLink);
    else fromLink = sessionStorage.getItem(storageKey);
  } catch {
    // storage unavailable; a refresh will need the link again
  }
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  return fromLink;
}

function boot() {
  const params = parsePhoneControllerLink(location.href);
  const key = params ? phoneControllerKey(params.room, params.key) : null;
  $("pc-retry").addEventListener("click", () => location.reload());
  if (!params || !key) {
    $("pc-start").hidden = true;
    message("Scan the code at the table", "Open the game, tap 📱, and scan the code with this phone's camera.");
    return;
  }

  const zone = $("zone");
  let room: Room | null = null;
  let selfId = "";
  let players: Player[] = [];
  let shown: GameState = createGame();
  let gotState = false;
  /** The relay turned us away: no player has this link's key registered. */
  let unlinked = false;
  let rolling = false;
  let cooling = false;
  let awaitingAck: ReturnType<typeof setTimeout> | undefined;
  let rollSeq = 0;
  let wasMyTurn = false;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  /** The Menu sheet is open: presses go to the table screen's menus and gestures are ignored. */
  let menuOpen = false;
  /** The table screen was opened from the games hub, so the Menu offers "← Games". */
  let fromHub = false;

  const hint = (text: string) => {
    $("pc-hint").textContent = text;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => ($("pc-hint").textContent = ""), 2400);
  };
  /** The player whose PlayerControllerSlot holds this phone controller. */
  const me = () => players.find((p) => p.phoneControllerId === selfId);
  const byId = (id: string | null) => players.find((p) => p.id === id);
  const myTurn = () => {
    const mine = me();
    return !!mine && shown.phase === "awaitingThrow" && shown.shooterId === mine.id && !rolling && !cooling && awaitingAck === undefined;
  };

  // Declared first: the controller reports its motion state (and so renders) while it's being constructed.
  let controller: ThrowController | null = null;
  controller = new ThrowController(zone, {
    onShake: (intensity) => room?.shake(intensity),
    onThrow: (input) => {
      awaitingAck = setTimeout(() => {
        awaitingAck = undefined;
        hint("The table didn't catch that. Try again.");
        render();
      }, THROW_ACK_TIMEOUT_MS);
      room?.throwDice(input);
      render();
    },
    onHint: hint,
    onHoldChange: (holding) => zone.classList.toggle("holding", holding),
    onMotionState: () => render(),
  });
  const calibration = new CalibrationSheet(controller, hint);
  $("pc-cal").addEventListener("click", () => calibration.open());

  // ---- Menu: move around the table screen's menus (src/hub/) ----
  function setMenu(open: boolean) {
    menuOpen = open;
    $("pc-nav").hidden = !open;
    $("pc-menu").setAttribute("aria-expanded", String(open));
    render();
  }
  $("pc-menu").addEventListener("click", () => setMenu(!menuOpen));
  $("pc-nav-close").addEventListener("click", () => setMenu(false));
  $("pc-nav").querySelectorAll<HTMLButtonElement>("[data-nav]").forEach((b) =>
    b.addEventListener("click", () => {
      room?.sendPair({ t: "nav", a: b.dataset.nav as NavPress });
      if ("vibrate" in navigator) navigator.vibrate(10);
    }),
  );
  $("pc-games").addEventListener("click", () => room?.sendPair({ t: "games" }));

  function renderMe(p: Player | undefined) {
    const box = $("pc-me");
    box.replaceChildren();
    if (!p) return;
    box.style.setProperty("--pc", p.color);
    let av: HTMLElement;
    if (p.avatarUrl) {
      const img = document.createElement("img");
      img.src = p.avatarUrl;
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      av = img;
    } else {
      av = document.createElement("span");
      av.textContent = (p.name.trim()[0] ?? "?").toUpperCase();
    }
    av.className = "avatar";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = p.name;
    box.append(av, name);
  }

  function renderScores() {
    const list = $("pc-scores");
    list.replaceChildren(
      ...(shown.phase === "lobby" ? [] : shown.turnOrder)
        .map((id) => byId(id))
        .filter((p): p is Player => !!p)
        .map((p) => {
          const li = document.createElement("li");
          li.style.setProperty("--pc", p.color);
          if (p.id === shown.shooterId && shown.phase === "awaitingThrow") li.className = "shooter";
          const sw = document.createElement("span");
          sw.className = "swatch";
          const score = document.createElement("b");
          score.textContent = String(shown.scores[p.id] ?? 0);
          li.append(sw, p.name + " ", score);
          return li;
        }),
    );
  }

  function render() {
    const mine = me();
    renderMe(mine);
    renderScores();
    if (unlinked || (gotState && !mine)) {
      message("This link isn't active", "Tap 📱 at the table and scan the new code. This page will pick it up if the link comes back.");
    } else {
      $("pc-message").hidden = true;
    }

    $("pc-cal").hidden = !(controller?.motion === "active" || controller?.motion === "needs-permission");
    $("pc-menu").hidden = !mine;
    $("pc-games").hidden = !fromHub;
    const turn = myTurn();
    controller?.setEnabled(turn && !menuOpen);
    if (turn && !wasMyTurn && "vibrate" in navigator) navigator.vibrate([40, 60, 40]);
    wasMyTurn = turn;

    const shooter = byId(shown.shooterId);
    const title = zone.querySelector(".zone-title")!;
    const sub = zone.querySelector(".zone-sub")!;
    zone.classList.toggle("mine", turn);
    zone.classList.toggle("waiting", !turn);
    if (mine) zone.style.setProperty("--pc", mine.color);
    const banner = $("pc-banner");
    banner.replaceChildren();

    if (!gotState) {
      title.textContent = "Connecting…";
      sub.textContent = "";
    } else if (shown.phase === "lobby") {
      title.textContent = "Waiting for the game";
      sub.textContent = "The host starts it at the table";
    } else if (shown.phase === "matchOver") {
      const winner = byId(shown.winnerId);
      title.textContent = winner ? (winner.id === mine?.id ? "🏆 You win!" : `🏆 ${winner.name} wins`) : "Game over";
      sub.textContent = "Rematch from the table";
    } else if (rolling || awaitingAck !== undefined) {
      title.textContent = "Rolling…";
      sub.textContent = "Watch the table";
    } else if (cooling) {
      title.textContent = shooter && shooter.id !== mine?.id ? `${shooter.name}'s up next` : "Get ready…";
      sub.textContent = "";
    } else if (turn) {
      title.textContent = "HOLD & SHAKE";
      sub.textContent = controller?.motion === "active" ? "Shake your phone, then flick it or let go" : "Hold, wiggle, then flick upward";
      banner.append(document.createElement("b"));
      banner.firstElementChild!.textContent = "Your roll";
      banner.append(` · first to ${shown.target}`);
    } else {
      title.textContent = shooter ? `${shooter.name} is rolling` : "Waiting…";
      sub.textContent = "";
    }
  }

  function showCallout(main: string, sub: string, tone: "hit" | "miss") {
    const c = $("pc-callout");
    c.querySelector(".callout-main")!.textContent = main;
    c.querySelector(".callout-sub")!.textContent = sub;
    c.className = `pc-callout ${tone}`;
    void c.offsetWidth; // restart the animation
    c.classList.add("show");
  }

  function status(s: TransportStatus) {
    const conn = $("pc-conn");
    conn.classList.toggle("ok", s.kind === "connected");
    conn.textContent = s.kind === "connected" ? "Connected" : s.kind === "failed" ? "Offline" : s.kind === "reconnecting" ? "Reconnecting…" : s.kind === "unlinked" ? "Not linked" : "Connecting…";
    if (s.kind === "unlinked" || s.kind === "connected") {
      unlinked = s.kind === "unlinked";
      render();
    }
    if (s.kind === "failed") message("Couldn't reach the table", `${s.reason} Make sure the game is still open.`, true);
  }

  /** Keep the screen on while connected. The browser drops the lock whenever the page is hidden. */
  async function keepAwake() {
    try {
      await navigator.wakeLock?.request("screen");
    } catch {
      // not supported, or the page isn't visible
    }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && room) void keepAwake();
  });

  async function connect() {
    selfId = await playerIdFromKey(key!);
    const transport =
      params!.transport === "relay"
        ? new RelayTransport(params!.room, selfId, key!, apiBase, { role: PHONE_CONTROLLER_ROLE })
        : new PeerJsTransport(params!.room, selfId, key!, await peerOptions(), PHONE_CONTROLLER_ROLE);
    const r = new Room(
      transport,
      { id: selfId, key: key!, name: "phone controller" }, // a phone controller never says hello as a player, so this name is never sent
      () => {
        throw new Error("Phone controllers never plan rolls");
      },
      Date.now,
      PHONE_CONTROLLER_ROLE,
    );
    room = r;
    r.on("status", status);
    r.on("state", (p, game) => {
      players = p;
      gotState = true;
      if (!rolling) shown = game;
      render();
    });
    r.on("roll", (_plan, game, landsInMs) => {
      const seq = ++rollSeq;
      clearTimeout(awaitingAck);
      awaitingAck = undefined;
      rolling = true;
      render();
      // Hold the result until the dice land on the table, so the phone doesn't spoil it.
      setTimeout(() => {
        if (seq !== rollSeq) return;
        rolling = false;
        cooling = true;
        shown = r.game;
        const record = game.lastRoll;
        const mine = me();
        if (record) {
          const shooterName = record.shooter === mine?.id ? "you" : (byId(record.shooter)?.name ?? "Someone");
          const next = byId(game.shooterId);
          let sub: string;
          if (game.phase === "matchOver") sub = `+${record.points}, ${shooterName === "you" ? "you win!" : `${shooterName} wins!`}`;
          else if (record.points) sub = `+${record.points} · ${shooterName === "you" ? "roll again!" : `${shooterName} rolls again`}`;
          else sub = `Miss, dice to ${next ? (next.id === mine?.id ? "you" : next.name) : "the next player"}`;
          showCallout(hitLabel(record), sub, record.points ? "hit" : "miss");
          if (record.shooter === mine?.id && record.points && "vibrate" in navigator) navigator.vibrate([60, 40, 120]);
        }
        render();
        setTimeout(() => {
          if (seq !== rollSeq) return;
          cooling = false;
          render();
        }, AFTER_LANDING_MS);
      }, landsInMs ?? DEFAULT_LANDING_MS);
    });
    // From our player's screen only (the relay passes nothing else; checked again here).
    r.on("pair", (from, msg) => {
      if (from !== me()?.id) return;
      if (msg.t === "tv-info") {
        fromHub = msg.hub;
        render();
      } else if (msg.t === "go" && isAllowedPhoneUrl(msg.url, location.origin)) {
        location.assign(msg.url);
      }
    });
    if (debug) Object.assign(window, { dice: { room: r, self: { id: selfId }, controller } });
    addEventListener("pagehide", () => r.leave());
    try {
      await r.join();
    } catch {
      // status() already explained
    }
  }

  (window as { __diceLoaded?: () => void }).__diceLoaded?.(); // see public/boot-guard.js
  $("pc-connect").addEventListener("click", () => {
    // iOS only grants motion from inside a tap, so ask before anything async.
    if (controller?.motion === "needs-permission") void controller.requestMotionPermission();
    $("pc-start").hidden = true;
    void keepAwake();
    render();
    void connect();
  });
  render();
}

boot();
