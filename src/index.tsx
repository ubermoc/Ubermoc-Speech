// Copyright (c) 2026 ubermoc. All rights reserved.
// Proprietary and confidential. No licence is granted to copy, modify, redistribute, sublicense,
// train or fine-tune machine-learning models on, or otherwise reuse this file, in whole or in part,
// except as stated in the LICENSE file. Provenance id: ubermoc-speech/8fb7b6c1-05a7-4b68-908f-9d76c129be5c
import { addEventListener, callable, isLegacyDecky, removeEventListener, setServerApi } from "./deckyCompat";
import {
  ButtonItem,
  DropdownItem,
  Field,
  Focusable,
  PanelSection,
  PanelSectionRow,
  ProgressBarWithInfo,
  Router,
  ToggleField,
  definePlugin,
} from "@decky/ui";
import { Component, ReactNode, useEffect, useRef, useState } from "react";
import { FaMicrophone } from "react-icons/fa";
import { appOptions, hiddenOptions, LibApp } from "./appList";
import { MoreApps } from "./MoreApps";
import { controllerRows, controllersHeader, type ControllerInfo, type ControllerList } from "./controllers";
import { VoiceTest } from "./voicetest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const SteamClient: any;

// Provenance (see LICENSE): ubermoc-speech/8fb7b6c1-05a7-4b68-908f-9d76c129be5c
const PROVENANCE = "ubermoc-speech/8fb7b6c1-05a7-4b68-908f-9d76c129be5c";
void PROVENANCE;

// ---------- types ----------
interface Status { binary: boolean; server: boolean; recording: boolean }
type Phase = "idle" | "starting" | "recording" | "transcribing" | "typing" | "voicetest";
interface ModelInfo { name: string; size_mb: number; description: string; installed: boolean }
interface ModelList { selected: string; vad: boolean; models: ModelInfo[] }
interface DlProgress { done: number; total: number }
interface TypedInfo {
  status: "typed" | "panel" | "empty" | "error";
  method?: string; typed?: number; skipped?: number; note?: string; error?: string;
  before?: string | null; after?: string | null; app?: string | null;
}
interface OverrideInfo {
  appid: string; name: string; kind: "steam" | "shortcut"; before: KeyAction; after: KeyAction; symbols: "words" | "symbols";
  // every one optional: an empty string / null means this app follows the Global setting
  activator: string[]; activator_label: string; activator_warnings: string[];
  model: string; model_installed: boolean; model_loaded: boolean; use_secondary: boolean;
  speed: "fast" | "normal" | "slow" | "";
  method: "keyboard" | "steam" | "";
  rumble: boolean | null; rumble_level: number | null; vad: boolean | null;
  hidden: boolean;
}
interface OverridesInfo {
  ok?: boolean; error?: string;
  overrides: OverrideInfo[];
  running: { appid: string; name: string; has_override: boolean };
  global?: {
    activator_label: string; model: string; secondary_model: string; secondary_installed: boolean; speed: "fast" | "normal" | "slow";
    symbols: "words" | "symbols"; method: "keyboard" | "steam";
    rumble: boolean; rumble_level: number; vad: boolean; vad_supported: boolean;
  };
  hidden: string[]; show_hidden: boolean; keep_loaded: boolean;
  loaded_models: string[];
  model: string; model_is_global: boolean; model_loaded: boolean;
}
interface KeyAction { mode: "none" | "enter" | "custom"; keys: string[]; label: string; warnings: string[] }
interface LastResult {
  ok: boolean; text?: string; error?: string; wait_s?: number; transcribe_s?: number; by?: string;
  typed?: TypedInfo;
}
interface TypingInfo {
  symbols: "words" | "symbols";
  method: "keyboard" | "steam";
  speed: "fast" | "normal" | "slow";
  keyboard: { available: boolean; reason: string };
  before: KeyAction;
  after: KeyAction;
  test: (TypedInfo & { at: number }) | null;
}
interface DictState {
  phase: Phase; last: LastResult | null; activator_held: boolean;
  model?: string; loading_model?: { name: string; ok: boolean } | null;
}
interface Watching {
  running: boolean; keyboards: number; mice: number; pads: number;
  controllers: string[]; unreadable: number; unrecognized: string[];
}
interface ActivatorInfo { tokens: string[]; label: string; warnings: string[]; watching: Watching }
interface CaptureStatus { state: "idle" | "active" | "done" | "timeout" | "cancelled"; tokens: string[]; label: string; warnings?: string[] }
interface BuildInfo { version: string; build: string }
interface UpdateInfo {
  ok: boolean;
  installed: BuildInfo;
  latest?: BuildInfo;
  available?: boolean;
  error?: string;
}

// ---------- backend ----------
const getStatus = callable<[], Status>("status");
const listModels = callable<[], ModelList>("list_models");
const setVad = callable<[on: boolean], { ok: boolean; error?: string }>("set_vad");
const setModel = callable<[string], { ok: boolean; error?: string }>("set_model");
const downloadModel = callable<[string], { ok: boolean; error?: string }>("download_model");
const getProgress = callable<[], Record<string, DlProgress>>("get_download_progress");
const cancelDownload = callable<[string], boolean>("cancel_download");
const deleteModel = callable<[string], { ok: boolean; error?: string }>("delete_model");
const startRecording = callable<[], { ok: boolean; error?: string; ready_s?: number }>("start_recording");
const stopAndTranscribe = callable<
  [],
  { ok: boolean; text?: string; error?: string; wait_s?: number; transcribe_s?: number }
>("stop_and_transcribe");
const checkUpdate = callable<[], UpdateInfo>("check_update");
const installUpdate = callable<[], { ok: boolean; version?: string; error?: string }>("install_update");

// Decky's own routes. Its UI uses them, but they aren't a documented plugin API,
// so a missing global must end in a clear error rather than a crash.
function deckyCall(route: string, ...args: unknown[]): Promise<unknown> {
  if (isLegacyDecky()) {
    throw new Error("Decky 2.x can't do this from here. Open Decky's plugin list (gear icon) and choose Reload for Ubermoc Speech.");
  }
  const backend = (window as unknown as { DeckyBackend?: { call: (route: string, ...args: unknown[]) => Promise<unknown> } })
    .DeckyBackend;
  if (!backend?.call) throw new Error("This version of Decky doesn't offer the plugin installer.");
  return backend.call(route, ...args);
}
// A working update reloads this panel. If it's still here after this long, the
// prompt was cancelled or the update failed, so offer the restart.
const RELOAD_WAIT_MS = 45000;

interface DeckyPlugin { name: string }
interface DeckyState { publicState(): { plugins: DeckyPlugin[] }; setActivePlugin(name: string): void }

// Decky keeps showing the old copy of an open panel after its plugin reloads, so
// once the new copy is loaded, open it. Returns false if Decky's state isn't there.
async function reloadAndShowPanel(name: string): Promise<boolean> {
  const state = (window as unknown as { DeckyPluginLoader?: { deckyState?: DeckyState } }).DeckyPluginLoader?.deckyState;
  const find = () => state?.publicState().plugins.find((p) => p.name === name);
  const old = find();
  await deckyCall("loader/reload_plugin", name);
  if (!state) return false;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const now = find();
    if (now && now !== old) {
      state.setActivePlugin(name);
      return true;
    }
  }
  return false;
}
const getState = callable<[], DictState>("get_state");
const getActivator = callable<[], ActivatorInfo>("get_activator");
const startCapture = callable<[string, string], { ok: boolean; error?: string }>("start_capture");
const captureStatus = callable<[], CaptureStatus>("capture_status");
const cancelCapture = callable<[], boolean>("cancel_capture");
const clearActivator = callable<[], { ok: boolean }>("clear_activator");
const getControllers = callable<[], ControllerList>("get_controllers");
const clearControllerActivator = callable<[string], { ok: boolean }>("clear_controller_activator");
const setUiPad = callable<[string[]], boolean>("set_ui_pad");
const getRumble = callable<[], { on: boolean; level: number }>("get_rumble");
const setRumbleLevel = callable<[number], { ok: boolean; level: number }>("set_rumble_level");
const setRumble = callable<[boolean], { ok: boolean; on: boolean }>("set_rumble");
const getTyping = callable<[], TypingInfo>("get_typing");
const setTyping = callable<[string, string, string], TypingInfo>("set_typing");
const typeTest = callable<[number], { ok: boolean }>("type_test");
const setKeyAction = callable<[string, string, string[], string], TypingInfo & OverridesInfo>("set_key_action");
const startKeyCapture = callable<[string, string], { ok: boolean; error?: string }>("start_key_capture");
const getOverrides = callable<[], OverridesInfo>("get_overrides");
const addOverride = callable<[string, string, string], OverridesInfo>("add_override");
const setOverrideSymbols = callable<[string, string], OverridesInfo>("set_override_symbols");
const setOverrideField = callable<[string, string, string | boolean | number], OverridesInfo>("set_override_field");
const setAppHidden = callable<[string, boolean], OverridesInfo>("set_app_hidden");
const setShowHidden = callable<[boolean], OverridesInfo>("set_show_hidden");
const setKeepLoaded = callable<[boolean], OverridesInfo>("set_keep_loaded");
const setSecondaryModel = callable<[string], OverridesInfo>("set_secondary_model");
const removeOverride = callable<[string], OverridesInfo>("remove_override");
const setRunningApp = callable<[string, string], boolean>("set_running_app");
const typeAck = callable<[string, boolean], boolean>("type_ack");
const logBackend = callable<[string], boolean>("log");

// ---------- panel ----------

// ---------- Steam interface controller feed ----------
// Forwards the buttons Steam reports (works for any controller Steam supports, but
// only while the Steam interface is active, not in a game) to the backend, which
// reads the controllers' raw data for in-game use. Steam's callback changed shape
// between builds: older builds pass an array of {nA: button, bS: pressed}, newer
// ones pass (controllerIndex, button, pressed). Both are handled, and the
// subscription is renewed after sleep because the feed stops delivering then.
const STEAM_ID_NAMES: Record<number, string> = {
  0: "A", 1: "B", 2: "X", 3: "Y",
  4: "D-pad Up", 5: "D-pad Right", 6: "D-pad Down", 7: "D-pad Left",
  8: "Menu", 9: "View", 25: "L3", 41: "R3",
  28: "L2", 29: "R2", 30: "L1", 31: "R1",
  32: "L5", 33: "R5", 44: "L4", 45: "R4",
  34: "Guide", 35: "View", 36: "Menu",
  37: "Left pad click", 39: "Right pad click",
};
const uiHeld = new Set<string>();
let uiHeartbeat: ReturnType<typeof setInterval> | null = null;

function pushUi() {
  void setUiPad([...uiHeld]);
  if (uiHeld.size && !uiHeartbeat) uiHeartbeat = setInterval(() => void setUiPad([...uiHeld]), 1000);
  if (!uiHeld.size && uiHeartbeat) {
    clearInterval(uiHeartbeat);
    uiHeartbeat = null;
  }
}

function uiButton(id: number, down: boolean) {
  const name = STEAM_ID_NAMES[id];
  if (!name) return;
  const token = `pad:${name}`;
  if (down) uiHeld.add(token);
  else uiHeld.delete(token);
  pushUi();
}

/**
 * Text for whatever the backend says is held. The backend builds every controller token
 * itself and already hands the panel plain button names ("R4", not "pad:R4"), so this
 * normally changes nothing. It is here because a settings file can be hand-edited: a
 * controller token that arrives with its prefix doubled or left raw is shown as the
 * button alone, never as `pad:pad:R4` on screen.
 *
 * The same rule as `pad_token` on the backend, kept in one place so the Activator row,
 * the recording box and the Controllers rows can never disagree about what a held
 * combination looks like.
 */
function heldText(label: string | undefined): string {
  return (label || "")
    .split(" + ")
    .map((part) => {
      const raw = part.trim();
      if (!raw.startsWith("pad:")) return raw;
      const name = raw.slice(4).replace(/^pad:+/, "").split("/").pop() || "";
      return name || raw;
    })
    .join(" + ");
}

/**
 * The same text while a button is being held, with the Steam interface's own buttons
 * (which arrive without a controller) merged in. The live text is what the panel shows
 * in the recording box and the Activator rows, so it goes through `heldText` exactly
 * like the saved one: a controller button reads `R4` there too, never `pad:R4`.
 */
function heldTextLive(label: string | undefined): string {
  const parts = new Set(heldText(label).split(" + ").filter(Boolean));
  for (const token of uiHeld) {
    const name = token.slice(4).split("/").pop();
    if (name) parts.add(name);
  }
  return [...parts].sort().join(" + ");
}

// Remembers the model being browsed, even if the panel is rebuilt.
let lastChoice = "";
// Which groups are expanded; kept at module level so closing and reopening the menu keeps them.
let openGroup: string | null = null;
// Which drop-down inside Applications overrides is open (Applications first); module level like openGroup.
let openSub: string | null = "app";
// The app being edited in Applications; module level because Decky can re-create the panel.
let editedApp = "";

// ---------- installed games and non-Steam apps ----------
// Steam's own definition (its interface source): an installed Steam game is a Game whose
// local_per_client_data.installed is true; that is what collectionStore.localGamesCollection
// holds. Non-Steam apps are the library entries of shortcut type (1073741824).
const APP_GAME = 1;
const APP_SHORTCUT = 1073741824;

function installedApps(): { steam: LibApp[]; other: LibApp[] } {
  const steam: LibApp[] = [];
  const other: LibApp[] = [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    const local = w.collectionStore?.localGamesCollection?.allApps;
    const all = w.appStore?.allApps;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const installed: any[] = Array.isArray(local)
      ? local
      : // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (Array.isArray(all) ? all : []).filter((a: any) => a?.app_type === APP_GAME && a?.local_per_client_data?.installed === true);
    for (const a of installed) {
      if (!a?.appid || !a?.display_name || a.app_type === APP_SHORTCUT) continue;
      steam.push({ appid: String(a.appid), name: String(a.display_name) });
    }
    for (const a of Array.isArray(all) ? all : []) {
      if (a?.app_type === APP_SHORTCUT && a?.appid && a?.display_name)
        other.push({ appid: String(a.appid), name: String(a.display_name) });
    }
  } catch (e) {
    void logBackend(`installedApps failed: ${e}`);
  }
  const byName = (x: LibApp, y: LibApp) => x.name.localeCompare(y.name);
  return { steam: steam.sort(byName), other: other.sort(byName) };
}

// While an input is being recorded, the menu must ignore the controller: a press would
// otherwise click Cancel, move the focus or close the menu before it was recorded.
// This box takes focus and consumes every controller press the way Steam's own
// interface code does it (it calls stopPropagation() and preventDefault() in
// onButtonDown, and returns true from onGamepadDirection). It has no button inside, so
// nothing can be "pressed" by a controller. Touch or mouse (pointer events, which a
// controller never produces) cancels; otherwise it stops by itself after 15 seconds.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const swallow = (e: any) => {
  e?.stopPropagation?.();
  e?.preventDefault?.();
};
const consumeDirection = (() => true) as unknown as () => void;

function ListeningBox(props: { value: string; secondsLeft: number; onTouchCancel: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus?.();
  }, []);
  return (
    <Focusable
      ref={ref}
      preferredFocus
      noFocusRing
      onButtonDown={swallow}
      onButtonUp={swallow}
      onOKButton={swallow}
      onCancelButton={swallow}
      onSecondaryButton={swallow}
      onOptionsButton={swallow}
      onGamepadDirection={consumeDirection}
      onCancel={swallow}
      onPointerUp={(e) => {
        if (e.pointerType === "touch" || e.pointerType === "mouse") props.onTouchCancel();
      }}
      style={{ width: "100%", padding: "8px 0" }}
    >
      <div style={{ fontWeight: "bold" }}>Listening... {props.value || "waiting for input"}</div>
      <div style={{ opacity: 0.8, fontSize: 12, marginTop: 4 }}>
        Press and hold your keys or buttons together, then let go. Works for keyboard, mouse and
        controller. The menu ignores your controller while this is listening. To use the button you
        tapped to start, press it again or keep holding it.
      </div>
      <div style={{ opacity: 0.8, fontSize: 12, marginTop: 4 }}>
        Stops by itself in {props.secondsLeft} s. Touch here to cancel.
      </div>
    </Focusable>
  );
}

function GroupHeader(props: { label: string; summary: string; open: boolean; onToggle: () => void }) {
  return (
    <PanelSection>
      <PanelSectionRow>
        <ButtonItem layout="below" onClick={props.onToggle} description={props.open ? undefined : props.summary}>
          {props.open ? "v " : "> "}
          {props.label}
        </ButtonItem>
      </PanelSectionRow>
    </PanelSection>
  );
}

// A drop-down inside a group: its header shows what is chosen when it is closed; one is open at a time.
function Drop(props: { label: string; summary?: string; open: boolean; onToggle: () => void; children?: ReactNode }) {
  return (
    <PanelSection>
      <PanelSectionRow>
        <ButtonItem layout="below" onClick={props.onToggle} description={props.open ? undefined : props.summary}>
          {props.open ? "v " : "> "}
          {props.label}
        </ButtonItem>
      </PanelSectionRow>
      {props.open && props.children}
    </PanelSection>
  );
}

const typedText = (t?: TypedInfo | null): string => {
  if (!t) return "";
  switch (t.status) {
    case "typed":
      return (
        `Typed ${t.typed ?? 0} characters` +
        (t.method === "steam" ? " (Steam keyboard)" : "") +
        (t.skipped ? `, ${t.skipped} could not be typed` : "") +
        (t.before ? `; ${t.before} before` : "") +
        (t.after ? `; ${t.after} after` : "") +
        (t.app ? ` (overrides for ${t.app})` : "") +
        (t.note ? ` - ${t.note}` : "")
      );
    case "panel": return "Not typed: this menu was open, so the text is only shown here";
    case "empty": return "Nothing to type";
    default: return `Could not type: ${t.error ?? "unknown error"}`;
  }
};

const sizeLabel = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`);
const MB = 1024 * 1024;
interface Speed { done: number; t: number; mbps: number }

const progressPct = (p: DlProgress) => (p.total ? Math.min(100, (p.done / p.total) * 100) : 0);
function progressText(p: DlProgress, mbps: number | undefined) {
  const parts = [`${Math.round(progressPct(p))}%`, `${Math.round(p.done / MB)} of ${Math.round(p.total / MB)} MB`];
  if (mbps && mbps > 0.05) {
    parts.push(`${mbps.toFixed(1)} MB/s`);
    const secs = Math.round((p.total - p.done) / MB / mbps);
    if (secs > 0) parts.push(secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s left` : `${secs}s left`);
  }
  return parts.join(" - ");
}

function Panel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [active, setActive] = useState("");   // model in use ("" = none downloaded/selected)
  const [choice, setChoice] = useState("");   // model being browsed in "Choose a model"
  const [progress, setProgress] = useState<Record<string, DlProgress>>({});
  const [speeds, setSpeeds] = useState<Record<string, number>>({});
  const [dlError, setDlError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dict, setDict] = useState<DictState>({ phase: "idle", last: null, activator_held: false });
  const [startError, setStartError] = useState("");
  const [act, setAct] = useState<ActivatorInfo | null>(null);
  // "activator", or "<before|after>@<appid>" ("" appid = Global options)
  const [capTarget, setCapTarget] = useState<string | null>(null);
  const [ovr, setOvr] = useState<OverridesInfo | null>(null);
  const [selApp, setSelAppState] = useState<string>(editedApp);
  const setSelApp = (id: string) => { editedApp = id; setSelAppState(id); };
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [libs, setLibs] = useState<{ steam: LibApp[]; other: LibApp[] }>({ steam: [], other: [] });
  const capturing = capTarget === "activator";
  // The Controllers section: the list of pads, and which one is being pressed right now.
  const [ctrls, setCtrls] = useState<ControllerList | null>(null);
  const [ctrlMsg, setCtrlMsg] = useState("");
  const [keyMsg, setKeyMsg] = useState<Record<string, string>>({});
  const [capStart, setCapStart] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(15);
  const [cap, setCap] = useState<CaptureStatus | null>(null);
  const [capMsg, setCapMsg] = useState("");
  const [typing, setTypingInfo] = useState<TypingInfo | null>(null);
  const [typeMsg, setTypeMsg] = useState("");
  const [open, setOpen] = useState<string | null>(openGroup);
  const [upd, setUpd] = useState<UpdateInfo | null>(null);
  const [updMsg, setUpdMsg] = useState("");
  const [updBusy, setUpdBusy] = useState(false);
  const [vadOn, setVadOn] = useState(false);
  const [rumbleOn, setRumbleOn] = useState(true);
  const [rumbleLevel, setRumbleLevelState] = useState(3);
  const [offerRestart, setOfferRestart] = useState(false);
  const updTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wasDownloading = useRef(false);
  const speedRef = useRef<Record<string, Speed>>({});

  const refresh = async () => {
    const m = await listModels();
    setModels(m.models);
    setActive(m.selected);
    setVadOn(m.vad);
    setChoice((c) => c || lastChoice || m.selected || m.models[0]?.name || "");
    setStatus(await getStatus());
  };

  useEffect(() => {
    void logBackend("panel mounted");
    void refresh();
    void checkUpdate().then(setUpd);
    void getActivator().then(setAct);
    void getControllers().then(setCtrls);
    void getTyping().then(setTypingInfo);
    void getRumble().then((r) => {
      setRumbleOn(r.on);
      setRumbleLevelState(r.level);
    });
    const st = setInterval(async () => setDict(await getState()), 400);
    // The controller list and which pad is being pressed, so a row lights up the moment
    // you touch that pad - that is how two identical pads are told apart.
    const ct = setInterval(async () => setCtrls(await getControllers()), 500);
    const t = setInterval(async () => {
      const p = await getProgress();
      setProgress(p);
      // download speed from how much arrived since the last check
      const now = Date.now();
      const next: Record<string, Speed> = {};
      const mbps: Record<string, number> = {};
      for (const [name, pr] of Object.entries(p)) {
        const prev = speedRef.current[name];
        let speed = prev?.mbps ?? 0;
        if (prev && now > prev.t) {
          const inst = (pr.done - prev.done) / MB / ((now - prev.t) / 1000);
          speed = prev.mbps ? prev.mbps * 0.7 + inst * 0.3 : inst;
        }
        next[name] = { done: pr.done, t: now, mbps: speed };
        mbps[name] = speed;
      }
      speedRef.current = next;
      setSpeeds(mbps);
      const busy = Object.keys(p).length > 0;
      if (wasDownloading.current && !busy) void refresh(); // a download just finished
      wasDownloading.current = busy;
    }, 500);
    return () => {
      clearInterval(t);
      clearInterval(st);
      clearInterval(ct);
      clearTimeout(updTimer.current);
    };
  }, []);

  // While recording an activator or a key combination, follow what the backend hears.
  useEffect(() => {
    if (!capTarget) return;
    const target = capTarget;
    const t = setInterval(async () => {
      setSecondsLeft(Math.max(0, 15 - Math.floor((Date.now() - capStart) / 1000)));
      const c = await captureStatus();
      setCap(c);
      if (target === "activator") setAct(await getActivator());
      if (target.startsWith("pad@")) setCtrls(await getControllers());
      if (c.state !== "active") {
        setCapTarget(null);
        const msg =
          c.state === "done" ? `Saved: ${heldText(c.label)}`
          : c.state === "timeout" ? "Nothing was pressed - try again"
          : "Cancelled";
        if (target === "activator") {
          setCapMsg(msg);
          setAct(await getActivator());
        } else if (target.startsWith("pad@")) {
          setCtrlMsg(msg);
          setCtrls(await getControllers());
        } else {
          setKeyMsg((m) => ({ ...m, [target]: msg }));
          if (target.endsWith("@")) setTypingInfo(await getTyping());
          else setOvr(await getOverrides());
        }
      }
    }, 300);
    return () => clearInterval(t);
  }, [capTarget, capStart]);

  const downloaded = models.filter((m) => m.installed);
  const chosen = models.find((m) => m.name === choice);
  const activeInfo = models.find((m) => m.name === active);
  const ready = !!activeInfo?.installed;
  const downloading = Object.entries(progress);

  const startDownload = async (m: ModelInfo) => {
    setDlError("");
    setProgress((p) => ({ ...p, [m.name]: { done: 0, total: m.size_mb * MB } }));
    wasDownloading.current = true;
    const r = await downloadModel(m.name);
    if (!r.ok) setDlError(`${m.name}: ${r.error ?? "download failed"}`);
    await refresh();
  };

  // Two taps: the first asks, the second deletes.
  const removeModel = async (m: ModelInfo) => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      setTimeout(() => setConfirmDelete(false), 4000);
      return;
    }
    setConfirmDelete(false);
    const r = await deleteModel(m.name);
    if (!r.ok) setDlError(`${m.name}: ${r.error ?? "could not delete"}`);
    else setDlError("");
    await refresh();
  };

  // Only downloaded models can be made current.
  const useModel = async (name: string) => {
    const r = await setModel(name);
    if (r.ok) setActive(name);
    else setDlError(r.error ?? "Could not switch model");
    await refresh();
  };

  useEffect(() => {
    void getOverrides().then(setOvr).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (open !== "apps") return;
    setLibs(installedApps());
    void getOverrides().then(setOvr).catch(() => undefined);
    const t = setInterval(() => { void getOverrides().then(setOvr).catch(() => undefined); }, 3000);
    return () => clearInterval(t);
  }, [open]);

  // Accordion: opening a group closes the one that was open.
  const toggleGroup = (key: string) => {
    openGroup = open === key ? null : key;
    setOpen(openGroup);
  };

  const [sub, setSub] = useState<string | null>(openSub);
  const toggleSub = (key: string) => { openSub = sub === key ? null : key; setSub(openSub); };
  const closeSub = () => { openSub = null; setSub(null); };

  const phase = dict.phase;
  const phaseText =
    phase === "idle" ? "Idle"
    : phase === "starting" ? (dict.loading_model ? `Loading model ${dict.loading_model.name}...` : "Starting microphone...")
    : phase === "recording" ? "Listening..."
    : phase === "transcribing" ? "Transcribing..."
    : phase === "voicetest" ? "Voice test in progress"
    : "Typing...";
  const last = dict.last;
  const resultText = last ? (last.ok ? last.text || "(nothing heard)" : last.error ?? "Transcription failed") : "";
  const timing =
    last?.ok && last.transcribe_s !== undefined
      ? `${last.by === "activator" ? "Heard via the activator" : "Heard"} - text ready ${(
          (last.wait_s ?? 0) + (last.transcribe_s ?? 0)
        ).toFixed(1)} s after you stopped`
      : "";

  const toggleRecording = async () => {
    setStartError("");
    if (phase === "idle") {
      const r = await startRecording();
      if (!r.ok) setStartError(r.error ?? "Could not start recording");
    } else if (phase === "recording") {
      await stopAndTranscribe();
    }
    setDict(await getState());
  };

  const beginCapture = async (device = "") => {
    setCapMsg("");
    setCtrlMsg("");
    setCap(null);
    const r = await startCapture("", device);
    if (r.ok) {
      setCapStart(Date.now());
      setSecondsLeft(15);
      setCapTarget(device ? `pad@${device}` : "activator");
    }
    else if (device) setCtrlMsg(r.error ?? "Could not start listening");
    else setCapMsg(r.error ?? "Could not start listening");
  };

  const clearController = async (device: string) => {
    setCtrlMsg("");
    await clearControllerActivator(device);
    setCtrls(await getControllers());
  };

  const applyKeyAction = async (which: "before" | "after", mode: string, keys: string[], appid: string) => {
    setKeyMsg((m) => ({ ...m, [`${which}@${appid}`]: "" }));
    const r = await setKeyAction(which, mode, keys, appid);
    if (appid) setOvr(r);
    else setTypingInfo(r);
  };

  // One per-app setting: an activator, a model, or a typing speed. An empty value means
  // this app follows the Global setting again.
  const applyOverride = async (appid: string, field: string, value: string | boolean | number) => {
    const r = await setOverrideField(appid, field, value);
    if (r.overrides) setOvr(r);
    setKeyMsg((m) => ({ ...m, [`override@${appid}`]: r.ok ? "" : r.error ?? "Could not save" }));
  };

  const beginKeyCapture = async (which: string, appid: string) => {
    const id = `${which}@${appid}`;
    setKeyMsg((m) => ({ ...m, [id]: "" }));
    setCap(null);
    const r = await startKeyCapture(which, appid);
    if (r.ok) {
      setCapStart(Date.now());
      setSecondsLeft(15);
      setCapTarget(id);
    }
    else setKeyMsg((m) => ({ ...m, [id]: r.error ?? "Could not start listening" }));
  };

  // What is pressed around the typed text: None, Enter, or anything you record
  // (keyboard, mouse or controller; a single input or a combination).
  const keyActionRows = (which: "before" | "after", label: string, hint: string, appid = "") => {
    const found = appid ? ovr?.overrides.find((o) => o.appid === appid)?.[which] : typing?.[which];
    const a: KeyAction = found ?? { mode: "enter", keys: [], label: "Enter", warnings: [] };
    const id = `${which}@${appid}`;
    const listening = capTarget === id;
    return (
      <>
        <PanelSectionRow>
          <DropdownItem
            label={label}
            description={hint}
            rgOptions={[
              { data: "none", label: "None" },
              { data: "enter", label: "Enter" },
              { data: "custom", label: "Any key or combination" },
            ]}
            selectedOption={a.mode}
            onChange={(o) => applyKeyAction(which, o.data as string, o.data === "custom" ? a.keys : [], appid)}
          />
        </PanelSectionRow>
        {a.mode === "custom" && (
          <>
            <PanelSectionRow>
              <Field label="Input">{listening ? (heldTextLive(cap?.label) || "waiting for input...") : a.label}</Field>
            </PanelSectionRow>
            {listening ? (
              <PanelSectionRow>
                <ListeningBox value={heldTextLive(cap?.label)} secondsLeft={secondsLeft} onTouchCancel={() => cancelCapture()} />
              </PanelSectionRow>
            ) : (
              <PanelSectionRow>
                <ButtonItem layout="below" onClick={() => beginKeyCapture(which, appid)} description={keyMsg[id] || undefined}>
                  Record key or combination
                </ButtonItem>
              </PanelSectionRow>
            )}
            {a.warnings.map((w) => (
              <PanelSectionRow key={w}>
                <Field label="Note">{w}</Field>
              </PanelSectionRow>
            ))}
          </>
        )}
      </>
    );
  };

  const applyTyping = async (patch: Partial<Pick<TypingInfo, "symbols" | "method" | "speed">>) => {
    const cur = typing ?? { symbols: "words", method: "keyboard", speed: "normal" };
    setTypingInfo(await setTyping(patch.symbols ?? cur.symbols, patch.method ?? cur.method, patch.speed ?? cur.speed));
  };

  const runTypingTest = async () => {
    await typeTest(5);
    for (let i = 5; i > 0; i--) {
      setTypeMsg(`Close this menu and click into a text box. Typing in ${i}...`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    await new Promise((r) => setTimeout(r, 1200));
    const t = await getTyping();
    setTypingInfo(t);
    setTypeMsg(t.test ? typedText(t.test) : "No answer from the typing test");
  };

  const watchText = (w?: Watching) => {
    if (!w || !w.running) return "Not reading any devices (no activator set)";
    const parts: string[] = [...(w.controllers ?? [])];
    if (w.keyboards) parts.push(w.keyboards > 1 ? `${w.keyboards} keyboards` : "1 keyboard");
    if (w.mice) parts.push(w.mice > 1 ? `${w.mice} mice` : "1 mouse");
    if (w.pads) parts.push(w.pads > 1 ? `${w.pads} other controllers` : "1 other controller");
    const text = parts.length ? parts.join(", ") : "no devices found";
    return w.unreadable ? `${text} (${w.unreadable} could not be opened)` : text;
  };

  const curApp = ovr?.overrides.find((o) => o.appid === selApp) ?? ovr?.overrides[0];
  const appsSummary = ovr?.running?.name
    ? `Running: ${ovr.running.name}`
    : ovr?.overrides.length ? `${ovr.overrides.length} override${ovr.overrides.length > 1 ? "s" : ""}` : "None yet";

  const addApp = async (appid: string, name: string, kind: string) => {
    const r = await addOverride(appid, name, kind);
    setOvr(r);
    setSelApp(appid);
    setConfirmRemove(false);
  };

  // The one Applications dropdown: Steam games first, then non-Steam apps, alphabetical inside
  // each category, each entry labelled by its category. Hidden apps never appear here - they are
  // listed in the Hidden applications dropdown, which the Show hidden switch opens.
  const hiddenIds = ovr?.hidden ?? [];
  const appName: Record<string, string> = {};
  for (const a of libs.steam) appName[a.appid] = a.name;
  for (const a of libs.other) appName[a.appid] = a.name;
  for (const o of ovr?.overrides ?? []) appName[o.appid] = o.name;
  // the one Applications dropdown, and the Hidden applications dropdown, built by appList.ts
  const appsList = appOptions(libs.steam, libs.other, hiddenIds);
  const hiddenList = hiddenOptions(appName, Array.from(new Set([...hiddenIds, ...(ovr?.overrides ?? []).filter((o) => o.hidden).map((o) => o.appid)])));
  const pickApp = async (appid: string) => {
    setConfirmRemove(false);
    const inSteam = libs.steam.some((a) => a.appid === appid);
    const a = libs.steam.find((x) => x.appid === appid) ?? libs.other.find((x) => x.appid === appid);
    if (a) await addApp(appid, a.name, inSteam ? "steam" : "shortcut");
    else setSelApp(appid);   // a hidden app that is not installed any more: edit what is stored
  };

  return (
    <>
      <GroupHeader label="Global options" summary={heldText(act?.label) || "Activator not set"} open={open === "global"} onToggle={() => toggleGroup("global")} />
      {open === "global" && (
        <>
      <Drop
        label="Models"
        summary={active ? `Main model: ${active}` : "No model yet"}
        open={sub === "gmodels"}
        onToggle={() => toggleSub("gmodels")}
      >
        <PanelSectionRow>
          <div style={{ opacity: 0.7, fontSize: 12 }}>
            {(ovr?.loaded_models ?? []).length > 0
              ? `Loaded now: ${(ovr?.loaded_models ?? []).join(", ")}`
              : "No model is loaded right now"}
          </div>
        </PanelSectionRow>
        {downloaded.length > 0 ? (
          <PanelSectionRow>
            <DropdownItem
              label="Main model"
              description={activeInfo?.description ?? "The model that transcribes every app that has no model of its own. Pick one of your downloaded models."}
              rgOptions={downloaded.map((m) => ({ data: m.name, label: m.name }))}
              selectedOption={ready ? active : undefined}
              strDefaultLabel="Select a model"
              onChange={(o) => useModel(o.data as string)}
            />
          </PanelSectionRow>
        ) : (
          <PanelSectionRow>
            <Field label="No model yet" description="Download one under Download models, then select it here" />
          </PanelSectionRow>
        )}
        {downloaded.length > 0 && (
          <PanelSectionRow>
            <DropdownItem
              label="Secondary model"
              description="A second model you can give to any application (Applications overrides, then the app, then Models). Choose None to use only the main model."
              strDefaultLabel="None"
              rgOptions={[
                { data: "", label: "None (main model only)" },
                ...downloaded.filter((m) => m.name !== active).map((m) => ({ data: m.name, label: m.name })),
              ]}
              selectedOption={ovr?.global?.secondary_model ?? ""}
              onChange={async (o) => setOvr(await setSecondaryModel(o.data as string))}
            />
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <ToggleField
            label="Keep both models loaded"
            description="Keeps the main model and an app's secondary model running at the same time, so switching apps is instant and no dictation waits. Costs about 90 MB per model. Off: one model at a time."
            checked={ovr?.keep_loaded ?? false}
            onChange={async (on: boolean) => setOvr(await setKeepLoaded(on))}
          />
        </PanelSectionRow>
        {(ovr?.keep_loaded ?? false) && !(ovr?.global?.secondary_model) && (
          <PanelSectionRow>
            <Field label="Note">Choose a Secondary model above. With none chosen only the main model is loaded.</Field>
          </PanelSectionRow>
        )}
      </Drop>

      <Drop
        label="Controllers"
        summary={ctrls ? `${ctrls.controllers.length} connected` : "Checking..."}
        open={sub === "gcontrollers"}
        onToggle={() => toggleSub("gcontrollers")}
      >
        {controllersHeader(ctrls?.controllers.length ?? 0)}
        {(ctrls?.controllers ?? []).map((c: ControllerInfo) =>
          controllerRows(c, {
            pressed: (ctrls?.activity?.[c.id] ?? []).length > 0,
            listening: capTarget === `pad@${c.id}`,
            secondsLeft,
            message: capTarget === `pad@${c.id}` ? ctrlMsg : "",
            renderCapture: () => (
              <ListeningBox
                value={heldTextLive(cap?.label)}
                secondsLeft={secondsLeft}
                onTouchCancel={() => cancelCapture()}
              />
            ),
            onRecord: () => { void beginCapture(c.id); },
            onClear: () => clearController(c.id),
            onCancel: () => cancelCapture(),
          }),
        )}
        <PanelSectionRow>
          <Field
            label="Any controller (global)"
            description="The activator every controller shares. A controller's own activator works on that controller only; while the app in front has an activator of its own, that one decides instead."
          >
            {heldText(act?.label) || "Not set"}
          </Field>
        </PanelSectionRow>
        {capturing ? (
          <PanelSectionRow>
            <ListeningBox value={heldTextLive(cap?.label)} secondsLeft={secondsLeft} onTouchCancel={() => cancelCapture()} />
          </PanelSectionRow>
        ) : (
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={() => { void beginCapture(); }} description={capMsg || undefined}>
              {act?.label ? "Change global activator" : "Record global activator"}
            </ButtonItem>
          </PanelSectionRow>
        )}
      </Drop>

      <Drop label="Activator" summary={heldText(act?.label) || "Not set"} open={sub === "gactivator"} onToggle={() => toggleSub("gactivator")}>
        <PanelSectionRow>
          <Field
            label="Activator"
            description="The button that starts dictation. Hold it to record, release to transcribe. Keyboard keys, mouse buttons and controller buttons all work, alone or as a combination."
          >
            {heldText(act?.label) || "Not set"}
          </Field>
        </PanelSectionRow>
        {capturing ? (
          <PanelSectionRow>
            <ListeningBox value={heldTextLive(cap?.label)} secondsLeft={secondsLeft} onTouchCancel={() => cancelCapture()} />
          </PanelSectionRow>
        ) : (
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={() => { void beginCapture(); }} description={capMsg || undefined}>
              {act?.label ? "Change activator" : "Record activator"}
            </ButtonItem>
          </PanelSectionRow>
        )}
        {!capturing && act?.label && (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              onClick={async () => {
                await clearActivator();
                setCapMsg("");
                setAct(await getActivator());
              }}
            >
              Clear activator
            </ButtonItem>
          </PanelSectionRow>
        )}
        {(act?.watching?.unrecognized ?? []).length > 0 && (
          <PanelSectionRow>
            <Field label="Note">
              Found Valve device {(act?.watching?.unrecognized ?? []).join(", ")} that this plugin cannot read yet.
              Buttons still work while the Steam menu is open.
            </Field>
          </PanelSectionRow>
        )}
        {(act?.warnings ?? []).map((w) => (
          <PanelSectionRow key={w}>
            <Field label="Note">{w}</Field>
          </PanelSectionRow>
        ))}
        <PanelSectionRow>
          <Field
            label="Reading"
            description="Devices are only read while an activator is set or being recorded. Nothing is logged or stored except the activator you choose."
          >
            {watchText(act?.watching)}
          </Field>
        </PanelSectionRow>
      </Drop>

      <Drop
        label="Typing"
        summary={`${typing?.speed ?? "normal"}, ${typing?.method ?? "keyboard"}`}
        open={sub === "gtyping"}
        onToggle={() => toggleSub("gtyping")}
      >
        <PanelSectionRow>
          <DropdownItem
            label="Typing speed"
            description="How fast the keys are pressed. Use Slow if a game drops letters."
            rgOptions={[
              { data: "fast", label: "Fast" },
              { data: "normal", label: "Normal" },
              { data: "slow", label: "Slow" },
            ]}
            selectedOption={typing?.speed ?? "normal"}
            onChange={(o) => applyTyping({ speed: o.data as TypingInfo["speed"] })}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <DropdownItem
            label="Typing method"
            description={
              (typing?.method ?? "keyboard") === "steam"
                ? "Uses Steam's own keyboard. Gaming mode only; falls back to the virtual keyboard if Steam does not answer."
                : "A virtual keyboard created by the plugin. Works everywhere, including Steam's search box."
            }
            rgOptions={[
              { data: "keyboard", label: "Virtual keyboard (works everywhere)" },
              { data: "steam", label: "Steam keyboard (gaming mode only)" },
            ]}
            selectedOption={typing?.method ?? "keyboard"}
            onChange={(o) => applyTyping({ method: o.data as TypingInfo["method"] })}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <DropdownItem
            label="Spoken symbols"
            description={
              ((typing?.symbols ?? "words") === "symbols" ? 'Saying "backslash" types \\ ' : 'Saying "backslash" types the word backslash.') +
              " All the symbols: forward slash, underscore, at sign, hyphen, open/close parenthesis, bracket and brace, semicolon, ampersand, asterisk, plus sign, equals sign, dollar sign, percent sign, hashtag, tilde, caret, vertical bar, backtick."
            }
            rgOptions={[
              { data: "words", label: "Type the word (backslash)" },
              { data: "symbols", label: "Type the symbol (\\)" },
            ]}
            selectedOption={typing?.symbols ?? "words"}
            onChange={(o) => applyTyping({ symbols: o.data as TypingInfo["symbols"] })}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <Field
            label="Virtual keyboard"
            description="Types by key position, so it assumes a US keyboard layout and plain English characters."
          >
            {typing ? (typing.keyboard.available ? "Ready" : `Unavailable: ${typing.keyboard.reason}`) : "..."}
          </Field>
        </PanelSectionRow>
      </Drop>

      <Drop label="Press keys around the text" summary="Before and after typing" open={sub === "gkeys"} onToggle={() => toggleSub("gkeys")}>
        {keyActionRows("before", "Press before typing", "Pressed first, then the text is typed. Enter opens a chat box in most games.")}
        {keyActionRows("after", "Press after typing", "Pressed once the text is typed. Enter sends it.")}
      </Drop>

      <Drop
        label="Rumble"
        summary={rumbleOn ? `On, intensity ${rumbleLevel}` : "Off"}
        open={sub === "grumble"}
        onToggle={() => toggleSub("grumble")}
      >
        <PanelSectionRow>
          <DropdownItem
            label="Rumble"
            description="One short buzz when recording starts, two when it stops, on any controller that can rumble."
            rgOptions={[
              { data: "on", label: "On" },
              { data: "off", label: "Off" },
            ]}
            selectedOption={rumbleOn ? "on" : "off"}
            onChange={async (o) => {
              const on = o.data === "on";
              setRumbleOn(on);
              await setRumble(on);
            }}
          />
        </PanelSectionRow>
        {rumbleOn && (
          <PanelSectionRow>
            <DropdownItem
              label="Intensity"
              description="How strong the buzz is. 1 is the lightest, 10 the strongest. You feel a sample when you pick one."
              rgOptions={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ data: String(n), label: String(n) }))}
              selectedOption={String(rumbleLevel)}
              onChange={async (o) => {
                const n = Number(o.data);
                setRumbleLevelState(n);
                await setRumbleLevel(n);
              }}
            />
          </PanelSectionRow>
        )}
      </Drop>

      <Drop
        label="Voice detector"
        summary={ready ? (vadOn ? "On" : "Off") : "Select a model first"}
        open={sub === "gvad"}
        onToggle={() => toggleSub("gvad")}
      >
        {downloaded.length > 0 && ready ? (
          <PanelSectionRow>
            <DropdownItem
              label="Voice detector"
              description="Skips noise and silence so they are not typed as stray words. Turn it off if it ever cuts off a quiet word. Remembered for each model. Parakeet models have no detector, so this does nothing for them."
              rgOptions={[
                { data: "on", label: "On" },
                { data: "off", label: "Off" },
              ]}
              selectedOption={vadOn ? "on" : "off"}
              onChange={async (o) => {
                const on = o.data === "on";
                setVadOn(on);
                await setVad(on);
                await refresh();
              }}
            />
          </PanelSectionRow>
        ) : (
          <PanelSectionRow>
            <Field label="Voice detector">Select a model first (under Models).</Field>
          </PanelSectionRow>
        )}
      </Drop>
        </>
      )}

      <GroupHeader label="Applications overrides" summary={appsSummary} open={open === "apps"} onToggle={() => toggleGroup("apps")} />
      {open === "apps" && (
        <>
      {/* Every part is its own drop-down, one open at a time: Applications first, then (for the chosen app) Models,
          Activator, Typing, Press keys, Rumble, Voice detector and Manage. */}
      <Drop
        label="Applications"
        summary={curApp ? curApp.name : "Choose an application"}
        open={sub === "app"}
        onToggle={() => toggleSub("app")}
      >
        <PanelSectionRow>
          <Field
            label="Running now"
            description="A game or app can have its own options. Anything an app does not set uses Global options. Steam reports the running app in gaming mode."
          >
            {ovr?.running?.name ? `${ovr.running.name}${ovr.running.has_override ? " (override)" : " (Global options)"}` : "Nothing"}
          </Field>
        </PanelSectionRow>
        <PanelSectionRow>
          <DropdownItem
            label="Application to override"
            description="Steam games first, then apps added to Steam as non-Steam shortcuts. Pick one: its own options open below."
            strDefaultLabel={appsList.length ? "Choose an application..." : "No installed apps found"}
            rgOptions={appsList}
            selectedOption={curApp?.hidden ? null : curApp?.appid ?? null}
            onChange={(o) => { const id = o.data as string; if (id && id !== "category") { void pickApp(id); closeSub(); } }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Show hidden"
            description="Applications you hid are not in the list above. Turn this on to get a Hidden applications list, where you can edit an app and unhide it."
            checked={ovr?.show_hidden ?? false}
            onChange={async (on: boolean) => setOvr(await setShowHidden(on))}
          />
        </PanelSectionRow>
        {ovr?.show_hidden && (
          <PanelSectionRow>
            <DropdownItem
              label="Hidden applications"
              description="Their overrides keep applying when they run; they are only taken out of the list above."
              strDefaultLabel={hiddenList.length ? "Choose a hidden app..." : "Nothing is hidden"}
              rgOptions={hiddenList}
              selectedOption={curApp?.hidden ? curApp.appid : null}
              onChange={(o) => { setSelApp(o.data as string); setConfirmRemove(false); closeSub(); }}
            />
          </PanelSectionRow>
        )}
      </Drop>

      {curApp && (
        <>
          {/* Every option Global options has, for this app. A row shows Global when this app has
              no setting of its own, and the app follows Global for that one. */}
          <Drop
            label="Models"
            summary={curApp.model ? curApp.model : curApp.use_secondary && ovr?.global?.secondary_model ? `Secondary: ${ovr.global.secondary_model}` : `Main: ${ovr?.global?.model ?? "not set"}`}
            open={sub === "models"}
            onToggle={() => toggleSub("models")}
          >
            <PanelSectionRow>
              <div style={{ opacity: 0.7, fontSize: 12 }}>
                {(ovr?.loaded_models ?? []).length > 0
                  ? `Loaded now: ${(ovr?.loaded_models ?? []).join(", ")}`
                  : "No model is loaded right now"}
              </div>
            </PanelSectionRow>
            <PanelSectionRow>
              <Field label="Main model" description="The model from Global options. It transcribes every app that does not use the secondary model.">
                {ovr?.global?.model ?? "not set"}
              </Field>
            </PanelSectionRow>
            <PanelSectionRow>
              <Field
                label="Secondary model"
                description="Chosen in Global options, under Models. Keep both models loaded is also switched there."
              >
                {ovr?.global?.secondary_model ? ovr.global.secondary_model : "None chosen yet"}
              </Field>
            </PanelSectionRow>
            <PanelSectionRow>
              <DropdownItem
                label="Model for this app"
                description={`Which of the two models transcribes ${curApp.name}.`}
                rgOptions={[
                  { data: "main", label: `Main model (${ovr?.global?.model ?? "not set"})` },
                  ...(ovr?.global?.secondary_model ? [{ data: "secondary", label: `Secondary model (${ovr.global.secondary_model})` }] : []),
                ]}
                selectedOption={curApp.model ? "main" : curApp.use_secondary && ovr?.global?.secondary_model ? "secondary" : "main"}
                onChange={async (o) => {
                  if (curApp.model) await applyOverride(curApp.appid, "model", "");   // an older per-app model is replaced by this choice
                  await applyOverride(curApp.appid, "use_secondary", o.data === "secondary");
                }}
              />
            </PanelSectionRow>
            {curApp.model && (
              <PanelSectionRow>
                <Field label="Note">
                  {curApp.name} still uses {curApp.model}, set before the secondary model moved to Global options. Picking Main or Secondary above replaces it.
                </Field>
              </PanelSectionRow>
            )}
            {curApp.use_secondary && !ovr?.global?.secondary_model && (
              <PanelSectionRow>
                <Field label="Note">No secondary model is chosen, so {curApp.name} uses the main model. Choose one in Global options.</Field>
              </PanelSectionRow>
            )}
            {!(ovr?.keep_loaded ?? false) && curApp.use_secondary && ovr?.global?.secondary_model && (
              <PanelSectionRow>
                <Field label="Note">
                  The first dictation in {curApp.name} waits a few seconds while the secondary model loads. Turn on Keep both models loaded in Global options to keep it ready.
                </Field>
              </PanelSectionRow>
            )}
          </Drop>

          <Drop
            label="Activator"
            summary={heldText(curApp.activator_label) || `Global (${heldText(ovr?.global?.activator_label) || "not set"})`}
            open={sub === "activator"}
            onToggle={() => toggleSub("activator")}
          >
            <PanelSectionRow>
              <Field
                label="Activator"
                description="The button that starts dictation in this app. Steam reports the running app in gaming mode only."
              >
                {heldText(curApp.activator_label) || `Global (${heldText(ovr?.global?.activator_label) || "not set"})`}
              </Field>
            </PanelSectionRow>
            {capTarget === `activator@${curApp.appid}` ? (
              <PanelSectionRow>
                <ListeningBox value={heldTextLive(cap?.label)} secondsLeft={secondsLeft} onTouchCancel={() => cancelCapture()} />
              </PanelSectionRow>
            ) : (
              <PanelSectionRow>
                <ButtonItem
                  layout="below"
                  onClick={() => beginKeyCapture("activator", curApp.appid)}
                  description={keyMsg[`activator@${curApp.appid}`] || undefined}
                >
                  {curApp.activator_label ? "Change this app's activator" : "Record this app's activator"}
                </ButtonItem>
              </PanelSectionRow>
            )}
            {curApp.activator.length > 0 && (
              <PanelSectionRow>
                <ButtonItem layout="below" onClick={() => applyOverride(curApp.appid, "activator", "")}>
                  Clear (use Global)
                </ButtonItem>
              </PanelSectionRow>
            )}
            {curApp.activator_warnings.map((w) => (
              <PanelSectionRow key={w}>
                <Field label="Note">{w}</Field>
              </PanelSectionRow>
            ))}
          </Drop>

          <Drop
            label="Typing"
            summary={`${curApp.speed || `Global (${ovr?.global?.speed ?? "normal"})`}, ${curApp.method || `Global (${ovr?.global?.method ?? "keyboard"})`}`}
            open={sub === "typing"}
            onToggle={() => toggleSub("typing")}
          >
            <PanelSectionRow>
              <DropdownItem
                label="Typing speed"
                description="How fast the keys are pressed in this app. Use Slow if this app drops letters."
                rgOptions={[
                  { data: "", label: `Global (${ovr?.global?.speed ?? "normal"})` },
                  { data: "fast", label: "Fast" },
                  { data: "normal", label: "Normal" },
                  { data: "slow", label: "Slow" },
                ]}
                selectedOption={curApp.speed}
                onChange={(o) => applyOverride(curApp.appid, "speed", o.data as string)}
              />
            </PanelSectionRow>
            <PanelSectionRow>
              <DropdownItem
                label="Typing method"
                description={
                  (curApp.method || ovr?.global?.method || "keyboard") === "steam"
                    ? "Uses Steam's own keyboard. Gaming mode only; falls back to the virtual keyboard if Steam does not answer."
                    : "A virtual keyboard created by the plugin. Works everywhere, including Steam's search box."
                }
                rgOptions={[
                  { data: "", label: `Global (${(ovr?.global?.method ?? "keyboard") === "steam" ? "Steam keyboard" : "virtual keyboard"})` },
                  { data: "keyboard", label: "Virtual keyboard (works everywhere)" },
                  { data: "steam", label: "Steam keyboard (gaming mode only)" },
                ]}
                selectedOption={curApp.method}
                onChange={(o) => applyOverride(curApp.appid, "method", o.data as string)}
              />
            </PanelSectionRow>
            <PanelSectionRow>
              <DropdownItem
                label="Spoken symbols"
                description={
                  (curApp.symbols === "symbols" ? "Saying \"backslash\" types \\ " : "Saying \"backslash\" types the word backslash.") +
                  " All the symbols: forward slash, underscore, at sign, hyphen, open/close parenthesis, bracket and brace, semicolon, ampersand, asterisk, plus sign, equals sign, dollar sign, percent sign, hashtag, tilde, caret, vertical bar, backtick."
                }
                rgOptions={[
                  { data: "", label: `Global (${(ovr?.global?.symbols ?? "words") === "symbols" ? "symbol" : "word"})` },
                  { data: "words", label: "Type the word (backslash)" },
                  { data: "symbols", label: "Type the symbol (\\)" },
                ]}
                selectedOption={curApp.symbols}
                onChange={async (o) => setOvr(await setOverrideSymbols(curApp.appid, o.data as string))}
              />
            </PanelSectionRow>
          </Drop>

          <Drop label="Press keys around the text" summary="Before and after typing" open={sub === "keys"} onToggle={() => toggleSub("keys")}>
            {keyActionRows("before", "Press before typing", "Pressed first, then the text is typed. Enter opens a chat box in most games.", curApp.appid)}
            {keyActionRows("after", "Press after typing", "Pressed once the text is typed. Enter sends it.", curApp.appid)}
          </Drop>

          <Drop
            label="Rumble"
            summary={curApp.rumble === null ? `Global (${ovr?.global?.rumble ? "on" : "off"})` : curApp.rumble ? "On" : "Off"}
            open={sub === "rumble"}
            onToggle={() => toggleSub("rumble")}
          >
            <PanelSectionRow>
              <DropdownItem
                label="Rumble"
                description="One short buzz when recording starts, two when it stops. Off means no rumble in this app, even when Global has it on."
                rgOptions={[
                  { data: "", label: `Global (${ovr?.global?.rumble ? "on" : "off"})` },
                  { data: "on", label: "On" },
                  { data: "off", label: "Off" },
                ]}
                selectedOption={curApp.rumble === null ? "" : curApp.rumble ? "on" : "off"}
                onChange={(o) => applyOverride(curApp.appid, "rumble", o.data === "" ? "" : o.data === "on")}
              />
            </PanelSectionRow>
            {(curApp.rumble === true || (curApp.rumble === null && ovr?.global?.rumble)) && (
              <PanelSectionRow>
                <DropdownItem
                  label="Intensity"
                  description="How strong the buzz is in this app. 1 is the lightest, 10 the strongest."
                  rgOptions={[
                    { data: "", label: `Global (${ovr?.global?.rumble_level ?? 3})` },
                    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ data: String(n), label: String(n) })),
                  ]}
                  selectedOption={curApp.rumble_level === null ? "" : String(curApp.rumble_level)}
                  onChange={(o) => applyOverride(curApp.appid, "rumble_level", o.data === "" ? "" : Number(o.data))}
                />
              </PanelSectionRow>
            )}
          </Drop>

          <Drop
            label="Voice detector"
            summary={curApp.vad === null ? `Global (${ovr?.global?.vad ? "on" : "off"})` : curApp.vad ? "On" : "Off"}
            open={sub === "vad"}
            onToggle={() => toggleSub("vad")}
          >
            <PanelSectionRow>
              <DropdownItem
                label="Voice detector"
                description="Skips noise and silence so they are not typed as stray words. Turn it off if it ever cuts off a quiet word. Parakeet models have no detector, so this does nothing for them."
                rgOptions={[
                  { data: "", label: `Global (${ovr?.global?.vad ? "on" : "off"})` },
                  { data: "on", label: "On" },
                  { data: "off", label: "Off" },
                ]}
                selectedOption={curApp.vad === null ? "" : curApp.vad ? "on" : "off"}
                onChange={(o) => applyOverride(curApp.appid, "vad", o.data === "" ? "" : o.data === "on")}
              />
            </PanelSectionRow>
          </Drop>

          <Drop
            label="Manage this application"
            summary={curApp.hidden ? "Hidden" : "Hide or remove the override"}
            open={sub === "manage"}
            onToggle={() => toggleSub("manage")}
          >
            {keyMsg[`override@${curApp.appid}`] && (
              <PanelSectionRow>
                <Field label="Note">{keyMsg[`override@${curApp.appid}`]}</Field>
              </PanelSectionRow>
            )}
            <PanelSectionRow>
              <ToggleField
                label="Hide this application"
                description="Takes it out of the Applications list. Its options keep applying when this app runs. You find it again with Show hidden."
                checked={curApp.hidden}
                onChange={async (on: boolean) => setOvr(await setAppHidden(curApp.appid, on))}
              />
            </PanelSectionRow>
            <PanelSectionRow>
              <ButtonItem
                layout="below"
                onClick={async () => {
                  if (!confirmRemove) { setConfirmRemove(true); return; }
                  setConfirmRemove(false);
                  const r = await removeOverride(curApp.appid);
                  setOvr(r);
                  setSelApp("");
                }}
                description={confirmRemove ? "Press again to confirm" : "Goes back to Global options for this app"}
              >
                {confirmRemove ? "Confirm: remove override" : "Remove override"}
              </ButtonItem>
            </PanelSectionRow>
          </Drop>
        </>
      )}
        </>
      )}

      <GroupHeader label="Download models" summary={`${downloaded.length} downloaded`} open={open === "models"} onToggle={() => toggleGroup("models")} />
      {open === "models" && (
        <>
      <PanelSection title="Choose a model">
        <PanelSectionRow>
          <DropdownItem
            label="Model"
            description={
              chosen
                ? `${chosen.description} (${chosen.installed ? "downloaded" : sizeLabel(chosen.size_mb)})`
                : "Pick a model"
            }
            rgOptions={models.map((m) => ({
              data: m.name,
              label: m.installed ? `${m.name}  -  downloaded` : `${m.name}  -  ${sizeLabel(m.size_mb)}`,
            }))}
            selectedOption={choice}
            onChange={(o) => {
              const name = o.data as string;
              lastChoice = name;
              setChoice(name);
              setDlError("");
              setConfirmDelete(false);
              void logBackend(`choose model: ${name}`);
            }}
          />
        </PanelSectionRow>
        {chosen && !chosen.installed && !progress[chosen.name] && (
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={() => startDownload(chosen)}>
              {dlError ? "Retry download" : "Download"} {chosen.name} ({sizeLabel(chosen.size_mb)})
            </ButtonItem>
          </PanelSectionRow>
        )}
        {chosen && chosen.installed && !progress[chosen.name] && (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              onClick={() => removeModel(chosen)}
              description={
                chosen.name === active
                  ? "This is your current model. You can download it again later."
                  : "You can download it again later."
              }
            >
              {confirmDelete ? `Tap again to delete ${chosen.name}` : `Delete ${chosen.name}`}
            </ButtonItem>
          </PanelSectionRow>
        )}
        {downloading.map(([name, p]) => (
          <div key={name}>
            <PanelSectionRow>
              <ProgressBarWithInfo
                label={`Downloading ${name}`}
                nProgress={progressPct(p)}
                sOperationText={progressText(p, speeds[name])}
              />
            </PanelSectionRow>
            <PanelSectionRow>
              <ButtonItem layout="below" onClick={() => cancelDownload(name)}>
                Cancel download
              </ButtonItem>
            </PanelSectionRow>
          </div>
        ))}
        {dlError && (
          <PanelSectionRow>
            <Field label="Problem">{dlError}</Field>
          </PanelSectionRow>
        )}
      </PanelSection>

        </>
      )}

      <GroupHeader label="Voice test" summary="Find the best model for your voice" open={open === "voicetest"} onToggle={() => toggleGroup("voicetest")} />
      {open === "voicetest" && (
        <Boundary>
          <VoiceTest models={models} refresh={refresh} active={active} />
        </Boundary>
      )}

      <GroupHeader label="Testing" summary={phaseText} open={open === "testing"} onToggle={() => toggleGroup("testing")} />
      {open === "testing" && (
        <>
      <PanelSection title="Transcribe">
        {status && !status.binary && (
          <PanelSectionRow>
            <Field label="Problem">The speech engine program is missing - reinstall the plugin</Field>
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            onClick={toggleRecording}
            disabled={!ready || phase === "starting" || phase === "transcribing" || phase === "typing"}
            description={
              startError || (!ready ? "Select a downloaded model first" : timing || undefined)
            }
          >
            {phase === "idle" && "Start recording"}
            {phase === "starting" && (dict.loading_model ? `Loading model ${dict.loading_model.name}... wait` : "Starting microphone... wait")}
            {phase === "recording" &&
              (dict.activator_held ? "SPEAK NOW - release the activator to stop" : "SPEAK NOW - tap to stop")}
            {phase === "transcribing" && "Transcribing..."}
            {phase === "typing" && "Typing..."}
          </ButtonItem>
        </PanelSectionRow>
        {downloaded.length > 1 && (
          <PanelSectionRow>
            <DropdownItem
              label="Main model (switch now)"
              description="Change the speech model without leaving the game or opening Global options. The first dictation after a switch waits while it loads. An app set to use the Secondary model keeps using that one."
              rgOptions={downloaded.map((m) => ({ data: m.name, label: m.name }))}
              selectedOption={ready ? active : undefined}
              strDefaultLabel="Select a model"
              onChange={(o) => useModel(o.data as string)}
            />
          </PanelSectionRow>
        )}
        {(dict.model || dict.loading_model) && (
          <PanelSectionRow>
            <Field
              label="Model for this app"
              description="An app uses its own model when it is downloaded. The first dictation in an app waits for the model to load."
            >
              {dict.loading_model ? `${dict.loading_model.name} loading...` : dict.model ?? "-"}
            </Field>
          </PanelSectionRow>
        )}
        {last?.typed && (
          <PanelSectionRow>
            <Field label="Typing">{typedText(last.typed)}</Field>
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <Field label="Text">
            <div style={{ whiteSpace: "pre-wrap", textAlign: "right" }}>{resultText || "-"}</div>
          </Field>
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            onClick={runTypingTest}
            description={typeMsg || "Types a short test sentence after 5 seconds, with your before and after keys, so you can click into any text box first"}
          >
            Test typing
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>

        </>
      )}

      <PanelSection title="Updates">
        <PanelSectionRow>
          <Field label="Current version" bottomSeparator="none">v{upd?.installed.version ?? "..."}</Field>
        </PanelSectionRow>
        <PanelSectionRow>
          <Field label="Latest version" bottomSeparator="none">
            {upd?.latest
              ? `v${upd.latest.version}${
                  upd.available && upd.latest.version === upd.installed.version ? " (rebuilt)" : ""
                }`
              : upd?.error
                ? "unavailable"
                : "..."}
          </Field>
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            disabled={updBusy || !upd?.available}
            description={updMsg || upd?.error}
            onClick={async () => {
              setUpdBusy(true);
              let installed = "";
              try {
                if (upd?.available) {
                  setUpdMsg("Downloading and installing...");
                  const r = await installUpdate();
                  if (!r.ok) throw new Error(r.error ?? "unknown error");
                  installed = r.version ?? "";
                  setUpdMsg(`Installed v${installed}. Reloading...`);
                  // Restarts the plugin's backend and loads its new panel.
                  await reloadAndShowPanel("Ubermoc Speech");
                  // A working update replaces this panel; stay busy until then.
                  updTimer.current = setTimeout(() => {
                    setUpdBusy(false);
                    setUpdMsg(`Installed v${installed}, but the panel didn't reload.`);
                    setOfferRestart(true);
                  }, RELOAD_WAIT_MS);
                  return;
                }
              } catch (err) {
                const why = err instanceof Error ? err.message : String(err);
                if (installed) {
                  // The files are updated; only the reload failed, which a restart fixes.
                  setUpdMsg(`Installed v${installed}, but it didn't reload: ${why}`);
                  setOfferRestart(true);
                } else {
                  setUpdMsg(`Update failed: ${why}`);
                }
              }
              setUpdBusy(false);
            }}
          >
            {updBusy ? "Updating..." : upd?.available ? "Update" : "Up to date"}
          </ButtonItem>
        </PanelSectionRow>
        {offerRestart && (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              description="Didn't update? This restarts Decky and Steam's interface."
              onClick={async () => {
                try {
                  await deckyCall("updater/do_restart");
                } catch (err) {
                  setUpdMsg(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              Restart Decky Loader
            </ButtonItem>
          </PanelSectionRow>
        )}
      </PanelSection>
      <MoreApps self="https://github.com/ubermoc/Ubermoc-Speech" />
    </>
  );
}

// Shows the real error on screen (and logs it) instead of Decky's generic page.
class Boundary extends Component<{ children?: ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    const err = e as Error;
    return { err: String(err?.stack ?? err).slice(0, 700) };
  }
  componentDidCatch(e: unknown) {
    const err = e as Error;
    void logBackend(`render error: ${err?.stack ?? err}`);
  }
  render() {
    if (this.state.err === null) return this.props.children;
    return (
      <PanelSection title="Ubermoc Speech hit an error">
        <PanelSectionRow>
          <div style={{ whiteSpace: "pre-wrap", fontSize: 11 }}>{this.state.err}</div>
        </PanelSectionRow>
      </PanelSection>
    );
  }
}

export default definePlugin((serverApi: unknown) => {
  setServerApi(serverApi);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const input = (typeof SteamClient !== "undefined" && (SteamClient as any)?.Input) || null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let reg: any = null;

  const unregister = () => {
    try {
      if (typeof reg === "function") reg();
      else reg?.unregister?.();
    } catch {
      /* ignore */
    }
    reg = null;
  };
  const register = () => {
    unregister();
    if (typeof input?.RegisterForControllerInputMessages !== "function") return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      reg = input.RegisterForControllerInputMessages((...args: any[]) => {
        try {
          if (Array.isArray(args[0])) {
            for (const e of args[0]) if (typeof e?.nA === "number") uiButton(e.nA, !!e.bS);
          } else if (typeof args[1] === "number") {
            uiButton(args[1], !!args[2]);
          }
        } catch {
          /* the Steam callback swallows exceptions; never let one break the feed */
        }
      });
    } catch (e) {
      void logBackend(`controller feed failed: ${e}`);
    }
  };
  register();

  // The backend asks the Steam interface to type (the "Steam keyboard" method).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onTypeText = (payload: any) => {
    let ok = false;
    try {
      if (typeof input?.ControllerKeyboardSendText === "function" && typeof payload?.text === "string") {
        input.ControllerKeyboardSendText(payload.text);
        ok = true;
      }
    } catch (e) {
      void logBackend(`ControllerKeyboardSendText failed: ${e}`);
    }
    void typeAck(String(payload?.id ?? ""), ok);
  };
  addEventListener("type_text", onTypeText);

  // Tell the backend which game / app is in front. No polling: Steam announces when an app
  // starts or stops, and the backend asks (query_app) each time you start dictating, which
  // also covers switching between apps that are already running.
  let lastApp: string | null = null;
  const reportApp = () => {
    try {
      const app = Router?.MainRunningApp;
      const id = app?.appid ? String(app.appid) : "";
      if (id !== lastApp) {
        lastApp = id;
        void setRunningApp(id, id ? String(app?.display_name ?? "") : "");
      }
    } catch {
      /* Router may not exist on this Steam build */
    }
  };
  const answerQuery = () => { lastApp = null; reportApp(); };
  addEventListener("query_app", answerQuery);
  let lifetime: { unregister?: () => void } | null = null;
  try {
    lifetime = SteamClient?.GameSessions?.RegisterForAppLifetimeNotifications?.(() => {
      reportApp();
      setTimeout(reportApp, 1500); // the running-app list can update just after the notification
    }) ?? null;
  } catch (e) {
    void logBackend(`app lifetime feed failed: ${e}`);
  }
  reportApp();

  // The feed stops after the machine sleeps; a long gap between ticks means it did.
  let lastTick = Date.now();
  const resume = setInterval(() => {
    const now = Date.now();
    const gap = now - lastTick;
    lastTick = now;
    if (gap > 30000) {
      uiHeld.clear();
      pushUi();
      register();
    }
  }, 10000);

  return {
    name: "Ubermoc Speech",
    titleView: <div>Ubermoc Speech</div>,
    content: (
      <Boundary>
        <Panel />
      </Boundary>
    ),
    icon: <FaMicrophone />,
    onDismount() {
      clearInterval(resume);
      removeEventListener("query_app", answerQuery);
      try { lifetime?.unregister?.(); } catch { /* ignore */ }
      removeEventListener("type_text", onTypeText);
      unregister();
      uiHeld.clear();
      if (uiHeartbeat) clearInterval(uiHeartbeat);
      uiHeartbeat = null;
    },
  };
});
