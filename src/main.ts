import "./style.css";
import { renderSVG } from "uqr";
import { ACHIEVEMENT_BY_ID } from "./achievements/defs";
import { DiceAudio } from "./audio";
import { planRoll } from "./dice/plan";
import { preparePlayback } from "./dice/roller";
import { createGame, type GameState } from "./game/sevenElevenDoubles";
import { CalibrationSheet } from "./input/calibrateUI";
import { ThrowController } from "./input/controller";
import { buttonThrow } from "./input/throw";
import { PeerJsTransport } from "./net/peerjs";
import { peerOptions } from "./net/peerOptions";
import type { Player } from "./net/protocol";
import { RelayTransport } from "./net/relay";
import { Room, type Self } from "./net/room";
import type { Transport } from "./net/transport";
import { startDiscord, type DiscordSession } from "./platform/discord";
import { apiBase, debug, inDiscord, transportChoice } from "./platform/env";
import { inviteLink, standaloneRoom, storedName, storeName } from "./platform/identity";
import { beginSignIn, signOut, webSession, type HtSession } from "./platform/houseTandem";
import { createPlaytime } from "./platform/playtime";
import { keyHash, newIdentity } from "./net/identityKey";
import { phoneControllerLink } from "./phoneController/link";
import { TvNav } from "./hub/focus";
import { startHubSession } from "./hub/hubSession";
import { backToGamesUrl, hubPhoneUrl, sendPhonesTo } from "./hub/play-handoff.js";
import { DiceScene } from "./render/scene";
import { UI } from "./ui";

/** If the host never answers a throw, give the dice back after this long. */
const THROW_ACK_TIMEOUT_MS = 4_000;
/** Let the result callout breathe before the shooter can throw again. */
const AFTER_LANDING_MS = 700;

/** Don't re-send a bind the host hasn't reflected yet more often than this. */
const REBIND_MS = 3_000;
/**
 * Time in game stops counting after this long with nothing happening: no
 * input here and no roll or state change at the table. Watching friends roll
 * counts (every roll is activity); a tab left open in a quiet lobby doesn't.
 */
const PLAYTIME_IDLE_MS = 3 * 60_000;
/** "← Games": give the phone controller this long to get its message before the TV leaves. */
const GAMES_PHONE_LEAD_MS = 300;
/** The name a TV from the games hub plays under when this browser has none saved. */
const TV_NAME = "TV";

async function boot() {
  const audio = new DiceAudio();
  const transportKind = transportChoice();
  // Opened from the games hub on a TV (src/hub/). Read before standaloneRoom() rewrites the URL.
  const hub = inDiscord ? null : startHubSession();
  let roomId = "";
  let room: Room | null = null;
  let controller: ThrowController | null = null;
  let calibration: CalibrationSheet | null = null;
  let discord: DiscordSession | null = null;
  /** Our phone controller's identity, once the 📱 sheet has been opened. */
  let phoneController: { id: string; key: string; hash: string; sentAt: number } | null = null;

  const ui = new UI(
    {
      start: (target) => room?.start(target),
      rematch: () => room?.rematch(),
      quickRoll: () => {
        if (!room || !myTurn()) return;
        audio.unlock();
        throwDice(buttonThrow());
      },
      enableMotion: async () => {
        const ok = await controller?.requestMotionPermission();
        ui.showEnableMotion(false);
        ui.hint(ok ? "Shake enabled — hold the cup and shake!" : "Motion isn't available here — flick instead.");
        refresh();
      },
      toggleMute: () => {
        audio.setMuted(!audio.muted);
        audio.unlock();
        return audio.muted;
      },
      copyInvite: () => navigator.clipboard.writeText(inviteLink(roomId, transportKind)),
      openPhoneSheet: () => void openPhoneSheet(false),
      calibrate: () => calibration?.open(),
      newPhoneLink: () => void openPhoneSheet(true),
      disconnectPhone: () => {
        room?.unbindPlayerControllerSlot();
        phoneController = null;
        ui.hidePhoneSheet();
      },
      signIn: () => {
        beginSignIn().catch((e: Error) => ui.hint(e.message));
      },
      signOut: () => {
        signOut();
        location.reload();
      },
      backToGames: () => backToGames(),
    },
    audio.muted,
  );
  document.addEventListener("pointerdown", () => audio.unlock(), { capture: true });

  // Menus by arrows, a gamepad or a phone controller's Menu sheet (src/hub/focus.ts). Back closes the open sheet.
  const nav = new TvNav({
    back: () => {
      if (calibration?.isOpen) calibration.close();
      else if (ui.phoneSheetOpen) ui.hidePhoneSheet();
    },
  });

  const scene = new DiceScene(document.getElementById("stage")!);

  // ---- identity & room ----
  let self: Self;
  let ht: HtSession | null = null;
  if (inDiscord) {
    try {
      discord = await startDiscord();
      ({ self, roomId } = discord);
    } catch (err) {
      ui.fatal(`Couldn't connect to Discord: ${(err as Error).message}`);
      return;
    }
  } else {
    roomId = standaloneRoom();
    // Signed in with House Tandem: achievements are saved to that account (relay rooms only).
    ht = transportKind === "relay" ? await webSession() : null;
    let name: string;
    if (ht) name = ht.user.name;
    else if (hub) name = storedName() ?? TV_NAME; // a TV with only phones has nobody to type a name
    else {
      name = storedName() ?? (await ui.askName(""));
      storeName(name);
    }
    self = { ...(await newIdentity()), name, avatarUrl: ht?.user.avatar };
    if (transportKind === "relay") ui.showAccount(ht ? { signedIn: true, name: ht.user.name, avatar: ht.user.avatar } : { signedIn: false });
  }
  ui.removeNamePrompt(); // no-op if already gone; see removeNamePrompt
  ui.setRoom(roomId, !inDiscord);
  // Discord lists the Terms and Privacy links on the app's own page; plain links can't leave the Activity frame.
  document.getElementById("legal-links")!.hidden = inDiscord;

  ui.status({ kind: "connecting" });
  const transport: Transport =
    transportKind === "relay" ? new RelayTransport(roomId, self.id, self.key, apiBase, { ticket: self.ticket, refreshTicket: discord?.refreshTicket, ht: ht?.token })
      : new PeerJsTransport(roomId, self.id, self.key, await peerOptions());
  room = new Room(transport, self, (rollId, shooter, input) => planRoll(rollId, shooter, input));
  const r = room;

  // ---- time in game (housetandem-web #37) ----
  // Signed-in players only; the relay credits the account it verified for this socket.
  const signedIn = inDiscord ? !!discord?.signedIn : !!ht;
  const playtime = createPlaytime({
    game: "dice",
    send: (s) => r.reportPlaytime(s),
    signedIn: () => signedIn && r.serverHosted,
    idleMs: PLAYTIME_IDLE_MS,
  });

  // ---- what's on screen ----
  // `shown` lags the room's game while dice are in the air, so scores and
  // callouts never spoil a roll before it lands.
  let players: Player[] = [];
  let shown: GameState = createGame();
  let rollSeq = 0;
  let rolling = false;
  let cooling = false;
  let awaitingAck: ReturnType<typeof setTimeout> | undefined;
  /** Achievement toasts wait until the dice land, so they never spoil a roll. */
  let toastQueue: { playerId: string; ids: string[] }[] = [];
  const flushToasts = () => {
    for (const { playerId, ids } of toastQueue) {
      for (const id of ids) {
        const def = ACHIEVEMENT_BY_ID.get(id);
        if (def) ui.achievement(def.icon, def.name, playerId === self.id ? null : (playerById(playerId)?.name ?? "Someone"));
      }
    }
    toastQueue = [];
  };

  const playerById = (id: string | null) => players.find((p) => p.id === id);
  const myTurn = () => shown.phase === "awaitingThrow" && shown.shooterId === self.id && !rolling && !cooling && awaitingAck === undefined;
  const me = () => playerById(self.id);
  /** The phone controller our slot holds, as the host last told it. */
  const boundPhoneControllerId = () => {
    const mine = me();
    return mine && mine.phoneControllerId;
  };
  /** Our phone controller is bound to us and Available (connected to the table) right now. */
  const phoneControllerAvailable = () => {
    const mine = me();
    return !!phoneController && !!mine && mine.phoneControllerId === phoneController.id && !!mine.phoneControllerAvailable;
  };
  let phoneControllerWasAvailable = false;

  /** Why the phone is the cup here; shown on the 📱 sheet. */
  function phoneSheetWhy() {
    // On Discord mobile the same phone can't be the table and the cup (leaving Discord drops the table), so ask for a second device.
    if (inDiscord && discord?.mobile) {
      return "Discord doesn't let Activities read motion sensors. Scan this with a second phone or tablet to use it as your dice cup, or use Quick roll.";
    }
    if (controller?.motion === "blocked" && inDiscord) {
      return "Discord doesn't let Activities read motion sensors. Scan this with your phone's camera to use its browser as your dice cup.";
    }
    if (controller?.motionOff) return "Scan this with your phone's camera to use it as your dice cup.";
    return "Scan this with another phone to use it as your dice cup, handy with this device on a stand.";
  }

  function paintPhoneSheet() {
    if (!phoneController || !ui.phoneSheetOpen) return;
    const link = phoneControllerLink(roomId, transportKind, phoneController.key);
    ui.showPhoneSheet({
      link,
      qrSvg: renderSVG(link, { ecc: "M", border: 1 }),
      why: phoneSheetWhy(),
      bound: boundPhoneControllerId() === phoneController.id,
      available: phoneControllerAvailable(),
    });
  }

  /** Bind a new phone controller if we have none (or `fresh` asks for a new link). */
  async function ensurePhoneController(fresh: boolean) {
    if (!room) return null;
    if (fresh || !phoneController) {
      const { id, key } = await newIdentity();
      const hash = await keyHash(key);
      phoneController = { id, key, hash, sentAt: Date.now() };
      room.bindPlayerControllerSlot(id, hash);
    }
    return phoneController;
  }

  /** Show the 📱 sheet, binding a new phone controller first if we have none (or `fresh` asks for a new link). */
  async function openPhoneSheet(fresh: boolean) {
    if (!(await ensurePhoneController(fresh))) return;
    ui.openPhoneSheet();
    paintPhoneSheet();
  }

  // ---- the games hub (src/hub/): phone in, menus by phone, and back ----
  ui.showGamesButton(!!hub);

  /**
   * Fresh from the hub: bind a phone controller as 📱 does, and send the hub's first
   * phone to its link. One phone per player, as everywhere in this game; the hub's
   * other phones stay on the hub's phone page.
   */
  async function takeHubPhone() {
    if (!hub?.fresh) return;
    hub.fresh = false;
    const pc = await ensurePhoneController(false);
    if (!pc) return;
    const link = phoneControllerLink(roomId, transportKind, pc.key);
    const sent = await sendPhonesTo(hub.room, (order) => (order === 0 ? link : null));
    ui.hint(sent.length ? "📱 Your phone is becoming the dice cup…" : "Tap 📱 to connect a phone controller.", 4000);
  }

  /** "← Games": send our phone controller back to the hub's phone page, then the TV to the hub. */
  function backToGames() {
    if (!hub) return;
    if (phoneControllerAvailable()) room?.sendPair({ t: "go", url: hubPhoneUrl(hub.room, hub.hub) });
    setTimeout(() => location.assign(backToGamesUrl(hub.room, hub.hub)), GAMES_PHONE_LEAD_MS);
  }

  /** The host may have lost our PlayerControllerSlot (e.g. we were dropped and rejoined); quietly bind it again. */
  function keepPlayerControllerSlotBound() {
    if (!phoneController || !me() || boundPhoneControllerId() === phoneController.id || Date.now() - phoneController.sentAt < REBIND_MS) return;
    phoneController.sentAt = Date.now();
    r.bindPlayerControllerSlot(phoneController.id, phoneController.hash);
  }

  function refresh() {
    ui.render({ players, game: shown, selfId: self.id, hostId: r.ownerId, isHost: r.canControl });
    const shooter = playerById(shown.shooterId);
    const mine = myTurn();
    // No motion here: the cup is hidden and the phone (or Quick roll) throws.
    const phoneIsCup = !!controller?.motionOff || phoneControllerAvailable();
    controller?.setEnabled(mine && !phoneIsCup);
    ui.showLobbyPhone(!!controller?.motionOff && !phoneControllerAvailable());
    ui.showCalibrate(controller?.motion === "active" || controller?.motion === "needs-permission");
    if (shown.phase !== "awaitingThrow") ui.setZone("hidden");
    else if (rolling || awaitingAck !== undefined) ui.setZone("rolling");
    else if (cooling) ui.setZone("settling", { shooterName: shooter?.id === self.id ? undefined : shooter?.name });
    else if (mine) {
      ui.setZone("mine", {
        color: shooter?.color,
        motion: controller?.motion === "active",
        phoneController: phoneIsCup ? { available: phoneControllerAvailable(), why: "Roll with your phone, or use Quick roll" } : undefined,
      });
    } else ui.setZone("waiting", { shooterName: shooter?.name });
    ui.showEnableMotion(mine && !phoneIsCup && controller?.motion === "needs-permission");
    if (!rolling && shooter) scene.setColor(shooter.color);
    // A new match starts with the dice in hand.
    if (!rolling && shown.phase === "awaitingThrow" && !shown.lastRoll) scene.toHand();
  }

  function throwDice(input: Parameters<Room["throwDice"]>[0]) {
    awaitingAck = setTimeout(() => {
      awaitingAck = undefined;
      ui.hint("The host didn't catch that — try again.");
      refresh();
    }, THROW_ACK_TIMEOUT_MS);
    refresh();
    r.throwDice(input);
  }

  controller = new ThrowController(ui.zone, {
    onShake: (intensity) => {
      playtime.noteActivity();
      scene.setShake(intensity);
      audio.rattle(intensity);
      r.shake(intensity);
    },
    onThrow: (input) => {
      playtime.noteActivity();
      throwDice(input);
    },
    onHint: (text) => ui.hint(text),
    onHoldChange: (holding) => {
      ui.setHolding(holding);
      if (holding) scene.toHand();
    },
    onMotionState: () => refresh(),
  });
  calibration = new CalibrationSheet(controller, (message) => ui.hint(message));

  r.on("state", (p, game) => {
    playtime.noteActivity();
    players = p;
    if (!rolling) shown = game;
    keepPlayerControllerSlotBound();
    const available = phoneControllerAvailable();
    if (available !== phoneControllerWasAvailable) {
      ui.hint(available ? "📱 Phone controller connected. Shake it on your turn!" : "📱 Phone controller disconnected");
      if (available && ui.phoneSheetOpen) setTimeout(() => ui.hidePhoneSheet(), 1200);
      // Tell the phone controller whether to offer "← Games" on its Menu.
      if (available) r.sendPair({ t: "tv-info", hub: !!hub });
    }
    phoneControllerWasAvailable = available;
    paintPhoneSheet();
    refresh();
  });

  r.on("roll", async (plan, game) => {
    playtime.noteActivity();
    const seq = ++rollSeq;
    clearTimeout(awaitingAck);
    awaitingAck = undefined;
    rolling = true;
    const shooter = playerById(plan.shooter);
    if (shooter) scene.setColor(shooter.color);
    refresh();
    await scene.play(preparePlayback(plan), (impact) => audio.impact(impact.strength, impact.withDie));
    if (seq !== rollSeq) return;
    rolling = false;
    cooling = true;
    shown = r.game;
    refresh();
    setTimeout(() => {
      if (seq !== rollSeq) return;
      cooling = false;
      refresh();
    }, AFTER_LANDING_MS);
    const record = game.lastRoll;
    if (record) ui.announceRoll(record, shooter, playerById(game.shooterId), self.id, game.phase === "matchOver");
    setTimeout(() => !rolling && flushToasts(), 900);
  });

  r.on("achievement", (playerId, ids) => {
    toastQueue.push({ playerId, ids });
    if (!rolling) setTimeout(() => !rolling && flushToasts(), 900);
  });

  r.on("shake", (_from, intensity) => {
    if (rolling) return;
    if (intensity > 0) scene.toHand();
    scene.setShake(intensity);
    audio.rattle(intensity);
  });

  r.on("role", () => refresh());
  // Our own phone controller's Menu sheet: menu presses and "← Games".
  r.on("pair", (from, msg) => {
    if (!phoneController || from !== phoneController.id) return;
    if (msg.t === "nav") nav.act(msg.a);
    else if (msg.t === "games") backToGames();
  });
  r.on("status", (s) => ui.showPhoneControllerButton(s.kind === "connected"));
  r.on("status", (s) => {
    if (s.kind === "connected") void takeHubPhone();
  });
  r.on("status", (s) => ui.status(s, transportKind === "peerjs" && s.kind === "failed" ? inviteLink(roomId, "relay") : undefined));

  if (debug) Object.assign(window, { dice: { room: r, scene, self } });
  (window as { __diceLoaded?: () => void }).__diceLoaded?.(); // see public/boot-guard.js
  // Started before the pagehide listener below, so its last report goes out before the socket closes.
  playtime.start();
  addEventListener("pagehide", () => r.leave());

  try {
    await r.join();
  } catch {
    // The status banner already explains what went wrong.
  }
}

void boot();
