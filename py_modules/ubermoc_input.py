# Copyright (c) 2026 ubermoc. All rights reserved.
# Proprietary and confidential. No licence is granted to copy, modify, redistribute, sublicense,
# train or fine-tune machine-learning models on, or otherwise reuse this file, in whole or in part,
# except as stated in the LICENSE file. Provenance id: ubermoc-speech/8fb7b6c1-05a7-4b68-908f-9d76c129be5c
"""Activator input: keyboard keys, mouse buttons and controller buttons, read by
the plugin backend so they work while a game has focus.

Why the backend and not the panel:
  * The Steam client's controller feed (SteamClient.Input) stops delivering
    buttons while a game has focus, and a game takes keyboard focus away from
    the panel, so anything read in the panel goes silent exactly when it is needed.
  * Reading is PASSIVE. Nothing is grabbed (no EVIOCGRAB) and nothing is written
    to any device: the kernel delivers every event/report to every reader, so the
    game and Steam keep receiving all input.

Sources (each constant below names where it comes from):
  * keyboards / mice / generic gamepads: /dev/input/event*   (evdev)
  * Valve controllers (Steam Deck, Steam Controller 2015, Steam Controller 2026):
    /dev/hidraw* (raw HID reports). While Steam is running its client holds the
    device, and the kernel driver (drivers/hid/hid-steam.c) then withdraws the
    evdev gamepad, so evdev cannot be used for these.
  * "ui": the Steam interface's own controller feed, forwarded by the panel. It
    works for any controller Steam supports, but only while the Steam interface
    is active (not in a game), so it complements the raw readers.

While an activator is being RECORDED the keyboards, mice and gamepads that are
read through evdev are exclusively held (EVIOCGRAB), together with Valve's
emulated keyboard/mouse, so the system does not react to the keys being pressed.
The hold lasts only for the recording (at most ~15 s) and is released on any exit.

Privacy: this module reads every keyboard. It never logs, stores or exposes a
key/button except as the "held" set compared against the user's chosen
activator, and it only opens devices while an activator is set or being captured.
"""
import asyncio
import fcntl
import glob
import os
import re
import struct
import time

from ubermoc_codes import BTN_NAMES, KEY_NAMES
from ubermoc_devices import DeviceRegistry

# --- linux/input-event-codes.h -------------------------------------------------
EV_SYN, EV_KEY, EV_REL, EV_ABS = 0x00, 0x01, 0x02, 0x03
SYN_DROPPED = 3
KEY_A, KEY_Z, KEY_SPACE = 30, 44, 57
BTN_LEFT, BTN_RIGHT = 0x110, 0x111
BTN_MOUSE_FIRST, BTN_MOUSE_LAST = 0x110, 0x117        # BTN_LEFT .. BTN_TASK
BTN_SOUTH = 0x130
ABS_HAT0X, ABS_HAT0Y = 0x10, 0x11

# struct input_event on 64-bit Linux: timeval (2 x long) + type, code (u16) + value (s32)
EVENT = struct.Struct("llHHi")

VENDOR_VALVE = 0x28DE
# The plugin's own virtual keyboard (see ubermoc_typing). Never read as an activator
# source, so the text it types can never trigger the activator.
VIRTUAL_KEYBOARD_NAME = "Ubermoc Speech Keyboard"
VIRTUAL_MOUSE_NAME = "Ubermoc Speech Mouse"
VIRTUAL_GAMEPAD_NAME = "Ubermoc Speech Gamepad"
VIRTUAL_DEVICE_NAMES = {VIRTUAL_KEYBOARD_NAME, VIRTUAL_MOUSE_NAME, VIRTUAL_GAMEPAD_NAME}
PRODUCT_STEAM_VIRTUAL_PAD = 0x11FF   # Steam's emulated "X-Box 360 pad N"
# Steam also emulates a keyboard/mouse for the Deck's built-in controller. Its evdev
# product id is the controller's own (1205), so it is recognised by name: it is never a
# controller of its own, only the emulated output of one (held during a capture).
STEAM_EMULATED_KM_NAMES = {"Valve Software Steam Controller", "Valve Software Steam Deck"}
# evdev names Steam gives the emulated Xbox pad of the Deck's built-in controller.
# A device with this name and no usable serial is the Deck's own, not a second pad.
STEAM_EMULATED_PAD_NAMES = {"Microsoft X-Box 360 pad", "Xbox 360 Gamepad [Steam Deck Controller]"}

# --- Valve controllers (raw HID) -----------------------------------------------
# USB ids: Linux drivers/hid/hid-ids.h and SDL src/joystick/usb_ids.h.
EVIOCGRAB = 0x40044590           # _IOW('E', 0x90, int), linux/input.h
HID_MODELS = {
    0x1205: ("deck", "Steam Deck controller"),
    0x1102: ("sc", "Steam Controller"),
    0x1142: ("sc", "Steam Controller (wireless dongle)"),
    0x1302: ("triton", "Steam Controller (2026)"),         # kernel name: "Ibex"
    0x1303: ("triton", "Steam Controller (2026, Bluetooth)"),
    0x1304: ("triton", "Steam Controller (2026 dongle)"),
    0x1305: ("triton", "Steam Controller (2026 dongle)"),
}

# Steam Deck. hid-steam.c steam_raw_event(): size 64, data[0]==1, data[1]==0,
# data[2]==9 (ID_CONTROLLER_DECK_STATE). SDL controller_structs.h: u16 version(1),
# u8 type(9), u8 length, u32 packet number, then a u64 button mask (little endian):
# the mask is at bytes 8..15. hid-steam.c steam_deck_button_mappings[] ({byte, bit}
# with bit = (byte - 8) * 8 + bit_in_byte) matches SDL's STEAMDECK_LBUTTON_* /
# STEAMDECK_HBUTTON_* (high word shifted by 32) on every entry.
DECK_REPORT_LEN = 64
DECK_BUTTON_OFFSET = 8
DECK_BUTTONS = {
    0: "R2", 1: "L2", 2: "R1", 3: "L1",
    4: "Y", 5: "B", 6: "X", 7: "A",
    8: "D-pad Up", 9: "D-pad Right", 10: "D-pad Left", 11: "D-pad Down",
    12: "View", 13: "Guide", 14: "Menu",
    15: "L5", 16: "R5",
    17: "Left pad click", 18: "Right pad click",
    22: "L3", 26: "R3",
    41: "L4", 42: "R4",
    50: "QAM",
}

# Original Steam Controller (2015). Same 64-byte framing, data[2]==1 is the input
# state, and the 24-bit button mask is at bytes 8..10 (hid-steam.c
# steam_controller_button_mappings[], cross-checked with SDL_hidapi_steam.c
# STEAM_*_MASK). Its two rear grips are the Steam "back" buttons, named L5/R5 like
# on the Deck. Bit 23 means "left pad and joystick in use": then the left pad
# click bit is really the stick click (SDL does the same swap).
SC_BUTTON_OFFSET = 8
SC_BUTTONS = {
    0: "R2", 1: "L2", 2: "R1", 3: "L1",
    4: "Y", 5: "B", 6: "X", 7: "A",
    8: "D-pad Up", 9: "D-pad Right", 10: "D-pad Left", 11: "D-pad Down",
    12: "View", 13: "Guide", 14: "Menu",
    15: "L5", 16: "R5",
    17: "Left pad click", 18: "Right pad click",
    22: "L3",
}
SC_PAD_AND_STICK_BIT = 23

# Steam Controller (2026), kernel "Ibex" / SDL "Triton". Report id in byte 0 (0x42
# USB, 0x45 Bluetooth, 0x47 timestamped), byte 1 sequence number, then a u32 button
# mask at bytes 2..5. hid-steam.c steam_ibex_button_mappings[] ({byte, bit}, bit =
# (byte - 2) * 8 + bit_in_byte), SDL TRITON_*BUTTON_* and measurements on a real
# device (Steamcord) agree on every entry. The kernel and SDL swap the names of
# the two small buttons (bits 6 and 14); SDL's names (Valve's own) are used.
TRITON_STATE_REPORTS = (0x42, 0x45, 0x47)
TRITON_WIRELESS_STATUS = 0x79        # byte 1: 1 = disconnected
TRITON_BUTTON_OFFSET = 2
TRITON_BUTTONS = {
    0: "A", 1: "B", 2: "X", 3: "Y",
    4: "QAM", 5: "R3", 6: "View", 7: "R4", 8: "R5", 9: "R1",
    10: "D-pad Down", 11: "D-pad Right", 12: "D-pad Left", 13: "D-pad Up",
    14: "Menu", 15: "L3", 16: "Guide", 17: "L4", 18: "L5", 19: "L1",
    22: "Right pad click", 23: "R2", 26: "Left pad click", 27: "L2",
}

# --- generic gamepads (evdev), kernel BTN_* -> the same names as above ----------
EVDEV_PAD_NAMES = {
    0x130: "A", 0x131: "B", 0x134: "X", 0x133: "Y",      # SOUTH EAST WEST NORTH
    0x136: "L1", 0x137: "R1", 0x138: "L2", 0x139: "R2",  # TL TR TL2 TR2
    0x13A: "View", 0x13B: "Menu", 0x13C: "Guide",        # SELECT START MODE
    0x13D: "L3", 0x13E: "R3",                            # THUMBL THUMBR
    0x220: "D-pad Up", 0x221: "D-pad Down", 0x222: "D-pad Left", 0x223: "D-pad Right",
}

# --- labels ------------------------------------------------------------------
KEY_FRIENDLY = {
    "LEFTCTRL": "Left Ctrl", "RIGHTCTRL": "Right Ctrl",
    "LEFTSHIFT": "Left Shift", "RIGHTSHIFT": "Right Shift",
    "LEFTALT": "Left Alt", "RIGHTALT": "Right Alt",
    "LEFTMETA": "Left Super", "RIGHTMETA": "Right Super",
    "ESC": "Esc", "BACKSPACE": "Backspace", "ENTER": "Enter", "SPACE": "Space",
    "TAB": "Tab", "CAPSLOCK": "Caps Lock", "SCROLLLOCK": "Scroll Lock", "NUMLOCK": "Num Lock",
    "UP": "Up", "DOWN": "Down", "LEFT": "Left", "RIGHT": "Right",
    "PAGEUP": "Page Up", "PAGEDOWN": "Page Down", "HOME": "Home", "END": "End",
    "INSERT": "Insert", "DELETE": "Delete", "SYSRQ": "Print Screen", "PAUSE": "Pause",
    "GRAVE": "`", "MINUS": "-", "EQUAL": "=", "LEFTBRACE": "[", "RIGHTBRACE": "]",
    "BACKSLASH": "\\", "SEMICOLON": ";", "APOSTROPHE": "'", "COMMA": ",", "DOT": ".",
    "SLASH": "/",
}
MOUSE_FRIENDLY = {
    BTN_LEFT: "Left click", BTN_RIGHT: "Right click", 0x112: "Middle click",
    0x113: "Mouse side button", 0x114: "Mouse extra button",
    0x115: "Mouse forward button", 0x116: "Mouse back button", 0x117: "Mouse task button",
}
MODIFIER_CODES = {29, 42, 54, 56, 97, 100, 125, 126}
NOISY_MOUSE = {BTN_LEFT, BTN_RIGHT, 0x112}   # used constantly in games


def key_token(code: int) -> str:
    return f"key:{code}"


def mouse_token(code: int) -> str:
    return f"mouse:{code}"


def pad_token(name: str, device: str = "") -> str:
    """A controller button. With a device id it belongs to one physical controller
    (`pad:<deviceid>/<BUTTON>`); without, it means the same button on any controller
    (`pad:<BUTTON>`), which is how every settings file written before per-controller
    activators stores it.

    A token is built exactly once, here: a value that is already a pad token is kept as
    it stands (only re-scoped when it is plain and a device is now known), so however
    many times it passes through here it can never come out as `pad:pad:R4`. That is the
    bug this guard closes: the HID reader used to wrap what the parser had already
    prefixed, so the activator never matched and the panel showed `pad:A` for `A`.
    Anything that is not a button name - another token kind (`key:`, `mouse:`) or a
    doubly prefixed value (`pad:pad:R4`, only possible from a hand-edited or stale
    settings file) - is dropped rather than passed on."""
    if not name:
        return ""
    if name.startswith("pad:"):
        existing, existing_dev = split_pad_token(name)
        # `pad:pad:R4`, `pad:key:67`, `pad/`, `pad:`: not a button name, whatever made it.
        if existing is None or existing[:4] in ("pad:", "key:", "mouse:"):
            return ""
        if device and not existing_dev:
            return f"pad:{device}/{existing}"
        return name if existing_dev else f"pad:{existing}"
    if name[:4] in ("key:", "mouse:"):
        return ""
    return f"pad:{device}/{name}" if device else f"pad:{name}"


def split_pad_token(token: str):
    """`('R4', 'deck-1a0000000000')` for `pad:deck-1a0000000000/R4`,
    `('R4', '')` for the plain `pad:R4` (any controller), `(None, None)` for anything else.

    Button names never contain "/", so the last one separates the device id. A device id
    never contains "/" either, so a token can never be ambiguous.
    """
    if not token.startswith("pad:"):
        return None, None
    val = token[4:]
    if not val:
        return None, None
    dev, _, name = val.rpartition("/")
    return (name, dev) if name else (None, None)


def pad_device(token: str) -> str:
    """The device id inside a pad token, or "" for a plain `pad:<BUTTON>` token."""
    return split_pad_token(token)[1] or ""


def is_device_token(token: str) -> bool:
    """Is this a pad token that names one physical controller?"""
    return bool(pad_device(token))


def _slug(text: str) -> str:
    """A device id fragment: lowercase letters, digits, dashes and dots only, so a token
    stays free of spaces, slashes and colons however the kernel spelled the device."""
    out = re.sub(r"[^a-z0-9.-]+", "-", str(text).lower()).strip("-.")
    return out[:20] or "dev"


def evdev_device_id(vendor: int, product: int, phys: str = "", name: str = "",
                    serial: str = "", slot: str = "") -> str:
    """A stable id for one physical controller read through /dev/input/event*.

    Stable means: the same controller keeps the same id after a replug (event numbers
    change, the identity must not), and two physically identical controllers plugged in
    at once get different ids. The best proof of "the same piece of hardware" the kernel
    offers is used, in that order: a USB serial number, then the physical port path,
    then vendor:product plus the name (Bluetooth pads have neither serial nor port).
    `slot` is the fallback when two identical pads offer none of those.
    """
    base = f"{vendor:04x}-{product:04x}" if (vendor or product) else _slug(name) or "pad"
    ser = _slug(serial)
    if ser:
        return f"{base}-{ser}"
    port = _slug(phys)
    if port:
        return f"{base}-{port}"
    if name:
        return f"{base}-{_slug(name)}"
    return f"{base}-{slot}" if slot else base


def valve_device_id(model: str, serial: str = "", node: str = "") -> str:
    """A stable id for one Valve controller read through /dev/hidraw*. The USB serial
    number survives replugging and a renumbered hidraw node; with no serial the node is
    all we have and is better than nothing."""
    ser = _slug(serial)
    if ser:
        return f"{model}-{ser}"
    return f"{model}-{node}" if node else model


def device_sort_key(dev_id: str):
    """Controller order in the panel: by model, then name/id, so a Deck is first and
    identical controllers come in a stable order."""
    model = re.split(r"[-_]", dev_id, maxsplit=1)[0] if dev_id else ""
    return (model or "zzz", dev_id)


def label_for(token: str) -> str:
    kind, _, val = token.partition(":")
    if kind == "key":
        raw = KEY_NAMES.get(int(val), f"KEY_{val}")
        return KEY_FRIENDLY.get(raw, raw)
    if kind == "mouse":
        return MOUSE_FRIENDLY.get(int(val), BTN_NAMES.get(int(val), f"Mouse button {val}"))
    name, _ = split_pad_token(token)
    return name if name else val


def _sort_key(token: str):
    kind, _, val = token.partition(":")
    if kind == "key":
        code = int(val)
        return (0, 0 if code in MODIFIER_CODES else 1, code, "")
    if kind == "mouse":
        return (1, 0, int(val), "")
    name, dev = split_pad_token(token)
    return (2, 0, 0, f"{dev}/{name}" if dev else f"\x00{name}")


def describe(tokens) -> str:
    """Human text for an activator, e.g. 'Left Ctrl + F9' or 'R4 + R5'. Buttons that
    belong to one named controller say so once: 'On Steam Deck: R4 + R5'; buttons from
    two controllers are shown per controller: 'Steam Deck: R4 + R5, Xbox pad: A'."""
    toks = sorted(tokens, key=_sort_key)
    groups, plain, order = {}, [], []
    for t in toks:
        name, dev = split_pad_token(t)
        if dev:
            if dev not in groups:
                groups[dev] = []
                order.append(dev)
            groups[dev].append(name)
        else:
            plain.append(label_for(t))
    # Plain ("any controller") pad buttons read as they always did: "R4 + R5".
    parts = list(plain)
    for dev in order:
        parts.append(" + ".join(groups[dev]))
    return " + ".join(parts)


def device_name(dev_id: str) -> str:
    """A short human name for a device id, when a label has to say which controller a
    button belongs to. The full name comes from the panel's controller list; this is the
    fallback for a token seen on its own."""
    from ubermoc_devices import short_name
    return short_name("", dev_id) if dev_id else "controller"


def describe_with_names(tokens, names=None) -> str:
    """`describe()`, but naming each controller from `names` ({device id: human name}).
    Used by the panel: 'Steam Deck: R4 + R5, Xbox pad: A'."""
    names = names or {}
    toks = sorted(tokens, key=_sort_key)
    groups, order, plain = {}, [], []
    for t in toks:
        name, dev = split_pad_token(t)
        if dev:
            if dev not in groups:
                groups[dev] = []
                order.append(dev)
            groups[dev].append(name)
        else:
            plain.append(label_for(t))
    parts = list(plain)
    for dev in order:
        parts.append(f"{names.get(dev) or device_name(dev)}: {' + '.join(groups[dev])}")
    return " + ".join(parts)


def valid_tokens(tokens) -> list:
    """Keep only well-formed tokens (settings files can be stale or hand-edited).

    A pad token is either plain (`pad:<BUTTON>`, that button on any controller) or
    device-scoped (`pad:<deviceid>/<BUTTON>`, that button on one controller). Both
    forms are stored exactly as they were: a settings file from an older version keeps
    working and is never rewritten."""
    out = []
    if not isinstance(tokens, (list, tuple, set, frozenset)):
        return out
    for t in tokens:
        if not isinstance(t, str) or ":" not in t:
            continue
        kind, _, val = t.partition(":")
        if kind in ("key", "mouse") and val.isdigit() and t not in out:
            out.append(t)
        elif kind == "pad" and val and len(val) < 40 and split_pad_token(t)[0] \
                and not val.startswith("pad:") and t not in out:
            out.append(t)
    return sorted(out, key=_sort_key)[:8]


def pad_kind(token: str) -> str:
    """What kind of controller a pad token belongs to: "deck", "sc", "triton", or "" for
    a plain token or a non-Valve controller. Used to keep a controller's own combination
    on the right kind of hardware."""
    dev = pad_device(token)
    for model in ("deck", "triton", "sc"):
        if dev.startswith(model + "-") or dev == model:
            return model
    return ""


def _pad_sort(token: str):
    """Order inside a combination: a controller's own buttons first, then the plain
    "any controller" ones, each group alphabetical. So a device-scoped combination reads
    like the buttons on that pad, and a plain one reads exactly as it did before."""
    name, dev = split_pad_token(token)
    return (0 if dev else 1, dev or "", name or token)


def warnings_for(tokens) -> list:
    out = []
    toks = list(tokens)
    if len(toks) == 1 and toks[0].startswith("mouse:") and int(toks[0][6:]) in NOISY_MOUSE:
        out.append("This mouse button is used constantly in games. A combination or a side button is safer.")
    if len(toks) == 1 and toks[0].startswith("key:") and int(toks[0][4:]) in MODIFIER_CODES:
        out.append("A modifier key on its own triggers during normal typing and shortcuts.")
    return out


# ---------------------------------------------------------------------------
# parsing (pure functions, unit-tested without any device)
# ---------------------------------------------------------------------------
def _mask_to_tokens(mask: int, table: dict, device: str = "") -> frozenset:
    """Held buttons of one report as tokens, built exactly once: `pad:<BUTTON>` for any
    controller, `pad:<deviceid>/<BUTTON>` when the report came from a known controller."""
    return frozenset(pad_token(name, device) for bit, name in table.items() if mask >> bit & 1)


def parse_hid_report(model: str, data: bytes, device: str = ""):
    """Held button tokens from a raw report of the given controller model, or None
    when the report is not a button state (battery, status, other interfaces).

    `device` is the id of the physical controller the report came from: with one, the
    tokens are device-scoped (`pad:<deviceid>/<BUTTON>`); without, they are the plain
    "any controller" form (`pad:<BUTTON>`). The tokens are complete when this returns:
    callers store them as they are and must not wrap them in `pad_token` again."""
    if model == "deck":
        if len(data) != DECK_REPORT_LEN or data[0] != 1 or data[1] != 0 or data[2] != 9:
            return None
        mask = int.from_bytes(data[DECK_BUTTON_OFFSET:DECK_BUTTON_OFFSET + 8], "little")
        return _mask_to_tokens(mask, DECK_BUTTONS, device)
    if model == "sc":
        if len(data) != 64 or data[0] != 1 or data[1] != 0:
            return None
        if data[2] == 1:
            mask = int.from_bytes(data[SC_BUTTON_OFFSET:SC_BUTTON_OFFSET + 3], "little")
            held = set(_mask_to_tokens(mask, SC_BUTTONS, device))
            if mask >> SC_PAD_AND_STICK_BIT & 1 and pad_token("Left pad click", device) in held:
                held.discard(pad_token("Left pad click", device))
                held.add(pad_token("L3", device))
            return frozenset(held)
        if data[2] == 3 and data[4] == 1:       # wireless: controller went away
            return frozenset()
        return None
    if model == "triton":
        if len(data) >= 2 and data[0] == TRITON_WIRELESS_STATUS:
            return frozenset() if data[1] == 1 else None
        if len(data) >= 6 and data[0] in TRITON_STATE_REPORTS:
            mask = int.from_bytes(data[TRITON_BUTTON_OFFSET:TRITON_BUTTON_OFFSET + 4], "little")
            return _mask_to_tokens(mask, TRITON_BUTTONS, device)
        return None
    return None


def parse_deck_report(data: bytes, device: str = ""):
    return parse_hid_report("deck", data, device)


def _proc_bit(bitmap: str, bit: int) -> bool:
    """Test a bit in a `B: KEY=...` bitmap from /proc/bus/input/devices.

    The kernel prints unsigned-long-sized hex words, most significant first, so
    the LAST word holds bits 0..(word-1).
    """
    words = bitmap.split()
    word_bits = 8 * struct.calcsize("L")
    idx = bit // word_bits
    if idx >= len(words):
        return False
    try:
        return bool((int(words[len(words) - 1 - idx], 16) >> (bit % word_bits)) & 1)
    except ValueError:
        return False


def parse_proc_devices(text: str) -> list:
    """Input devices listed by /proc/bus/input/devices.

    Each: {name, vendor, product, event (e.g. 'event3'), phys, serial, kind, raw_kind},
    kind being 'keyboard', 'mouse', 'pad' or None. Valve-made devices (Steam's emulated
    keyboard/mouse of the Deck controller) are never 'keyboard'/'mouse'.
    """
    out = []
    for block in text.split("\n\n"):
        name, vendor, product, handlers, keybits, evbits, phys, serial = "", 0, 0, "", "", "", "", ""
        for line in block.splitlines():
            if line.startswith("N: Name="):
                name = line.split("=", 1)[1].strip().strip('"')
            elif line.startswith("H: Handlers="):
                handlers = line.split("=", 1)[1]
            elif line.startswith("P: Phys="):
                phys = line.split("=", 1)[1].strip()
            elif line.startswith("A: Serial="):
                serial = line.split("=", 1)[1].strip()
            elif line.startswith("B: KEY="):
                keybits = line.split("=", 1)[1]
            elif line.startswith("B: EV="):
                evbits = line.split("=", 1)[1]
            elif line.startswith("I: "):
                mv = re.search(r"Vendor=([0-9a-fA-F]+)", line)
                mp = re.search(r"Product=([0-9a-fA-F]+)", line)
                vendor = int(mv.group(1), 16) if mv else 0
                product = int(mp.group(1), 16) if mp else 0
        event = next((h for h in handlers.split() if re.fullmatch(r"event\d+", h)), None)
        if not event:
            continue
        kind = None
        if _proc_bit(keybits, BTN_SOUTH):
            kind = "pad"
        elif all(_proc_bit(keybits, c) for c in (KEY_A, KEY_Z, KEY_SPACE)):
            kind = "keyboard"
        elif _proc_bit(keybits, BTN_LEFT) and _proc_bit(keybits, BTN_RIGHT) and _proc_bit(evbits, EV_REL):
            kind = "mouse"
        raw_kind = kind
        if vendor == VENDOR_VALVE and not (kind == "pad" and product == PRODUCT_STEAM_VIRTUAL_PAD):
            kind = None
        out.append({"name": name, "vendor": vendor, "product": product, "event": event,
                    "phys": phys, "serial": serial, "kind": kind, "raw_kind": raw_kind})
    return out


def parse_sys_usb(text: str) -> dict:
    """Serial numbers from the `bus/usb/devices/` info files: {busnum:devnum: serial}.

    /proc/bus/input/devices prints a device's Phys as `usb-0:1.1:1.0` without the bus and
    device numbers, so the numbers in this file are what ties a pad to its serial number.
    Each file looks like: D:  #=4 Bus=3 Dev=5 ... Serial=ABC123.
    """
    out = {}
    for block in text.split("\n\n"):
        bus = dev = serial = ""
        for line in block.splitlines():
            if line.startswith("D:"):
                mb = re.search(r"Bus=(\d+)", line)
                md = re.search(r"Dev=(\d+)", line)
                bus, dev = (mb.group(1) if mb else ""), (md.group(1) if md else "")
            elif line.startswith("S: Serial="):
                serial = line.split("=", 1)[1].strip()
        if bus and dev and serial:
            out[f"{bus}:{dev}"] = serial
    return out


def usb_serial(phys: str, serials: dict) -> str:
    """The serial number of the USB device a Phys path (`usb-0:1.1:1.0`) belongs to."""
    m = re.match(r"usb-(\d+):(\d+)\.", str(phys or ""))
    return serials.get(f"{m.group(1)}:{m.group(2)}", "") if m else ""


def _phys_slot(phys: str) -> str:
    """The last part of a physical path: the hub port a device is plugged into."""
    return str(phys or "").split(":")[0] or ""


def valve_hid_nodes(sys_root: str = "/sys"):
    """Valve hidraw nodes: ({node: (model, name, serial)}, [unrecognised 'vendor:product', ...]).

    The serial number comes from the USB device the hidraw node hangs off, so a controller
    keeps its identity when the kernel hands it a different hidraw number.
    """
    known, unknown = {}, []
    for dev in sorted(glob.glob(os.path.join(sys_root, "class/hidraw/hidraw*"))):
        try:
            with open(os.path.join(dev, "device", "uevent")) as f:
                uevent = f.read()
        except OSError:
            continue
        m = re.search(r"^HID_ID=[0-9A-Fa-f]+:([0-9A-Fa-f]+):([0-9A-Fa-f]+)$", uevent, re.M)
        if not m or int(m.group(1), 16) != VENDOR_VALVE:
            continue
        product = int(m.group(2), 16)
        node = os.path.basename(dev)
        serial = ""
        for up in (os.path.join(dev, "device", "serial"), os.path.join(dev, "device", "..", "serial")):
            try:
                with open(up, encoding="utf-8", errors="replace") as f:
                    serial = f.read().strip()
            except OSError:
                continue
            if serial:
                break
        if product in HID_MODELS:
            known[node] = (*HID_MODELS[product], serial)
        else:
            ident = f"28de:{product:04x}"
            if ident not in unknown:
                unknown.append(ident)
    return known, unknown


# ---------------------------------------------------------------------------
# the hub
# ---------------------------------------------------------------------------
class _Source:
    __slots__ = ("fd", "key", "kind", "name", "held", "keep", "dev")

    def __init__(self, fd, key, kind, name="", keep=False, dev=""):
        self.fd, self.key, self.kind, self.name, self.keep = fd, key, kind, name, keep
        self.dev = dev            # device id this pad's buttons belong to ("" = not a pad)
        self.held = set()


class InputHub:
    """Watches input devices and reports when the activator combination is held.

    on_change(active: bool) is called on the event loop when the activator
    becomes held / released.

    A combination is a set of tokens. `key:` / `mouse:` tokens and plain `pad:BUTTON`
    tokens match whatever is held, as they always did. A device-scoped `pad:<id>/BUTTON`
    token matches only that button on that one physical controller, so a combination
    built on one pad cannot be triggered by another pad that happens to have the same
    buttons. `self._devices` (a DeviceRegistry) is what the panel's controller list and
    the per-controller status come from.
    """

    GRACE_S = 0.25          # presses this soon after capture starts are the click that started it
    HOLD_PROMOTE_S = 0.6    # ...unless that button is kept held this long: then the user means it
    RESCAN_S = 10.0         # pick up hot-plugged / renumbered devices (also after resume)

    def __init__(self, loop, on_change, proc_path="/proc/bus/input/devices",
                 dev_root="/dev", sys_root="/sys"):
        self._loop = loop
        self._on_change = on_change
        self._proc_path, self._dev_root, self._sys_root = proc_path, dev_root, sys_root
        self._sources = {}
        self._devices = DeviceRegistry()
        self._activator = frozenset()
        self._per_device = {}         # dev_id -> frozenset(tokens) of a per-controller activator
        self._app_owns_activator = False
        self._active = False
        self._held = frozenset()
        self._running = False
        self._timer = None
        self._capture = None
        self._unreadable = 0
        self._unrecognized = []
        self._emulated = []          # Valve's emulated keyboard/mouse: held only while capturing
        self._extra = {}             # fd -> key, opened just to hold them during a capture
        self._ui_held = frozenset()
        self._ui_timer = None

    # ----- configuration -----
    def set_activator(self, tokens):
        """Arm the combination that applies now (the running app's own, or the global one).

        Changing it never fires by itself: `_active` is recomputed from what is held, but
        `on_change` is only ever called from `_recompute` on a real change of state."""
        self._activator = frozenset(tokens)
        # What is armed is the app's own combination when it has one; only then do the
        # per-controller combinations stand aside (see DESIGN.md: an app's activator wins).
        self._app_owns_activator = bool(tokens)
        plain, per = self._held_sets()
        eff = self._effective(plain, per)
        # Arming a combination never fires by itself: a combination that is already held
        # becomes active silently, and one that was active and no longer applies is
        # reported as released (that is what stops a stuck "recording" state).
        active = bool(eff) and self._matches(eff, plain, per)
        if self._active and not active:
            self._active = False
            self._on_change(False)
        else:
            self._active = active
        if self._activator:
            self.start()
        else:
            self._maybe_stop()

    def set_per_device_activators(self, mapping):
        """Remember each controller's own combination: {device id: [tokens]}.

        These are never armed by themselves: when the running app has no activator of its
        own, the activator that fires is the global one plus the combination of the
        controller that is currently being pressed (see `_effective`)."""
        out = {}
        for dev, toks in (mapping or {}).items():
            kept = frozenset(t for t in valid_tokens(toks) if t.startswith(f"pad:{dev}/"))
            if kept:
                out[str(dev)] = kept
        self._per_device = out

    @property
    def devices(self):
        """The controller registry (see ubermoc_devices.DeviceRegistry)."""
        return self._devices

    @property
    def activator(self):
        return sorted(self._activator, key=_sort_key)

    @property
    def active(self):
        return self._active

    def any_held(self, tokens) -> bool:
        """Is any of these inputs held right now?"""
        return bool(self._held & frozenset(tokens))

    # ----- lifecycle -----
    def start(self):
        if self._running:
            return
        self._running = True
        self.rescan()
        self._schedule()

    def stop(self):
        self._running = False
        if self._timer:
            self._timer.cancel()
            self._timer = None
        self._release_grabs()
        for fd in list(self._sources):
            self._drop(fd)
        was_active = self._active
        self._held = frozenset()
        self._active = False
        if was_active:
            self._on_change(False)

    def _maybe_stop(self):
        if self._running and not self._activator and not self._capture_active():
            self.stop()

    def _schedule(self):
        if self._running:
            self._timer = self._loop.call_later(self.RESCAN_S, self._periodic)

    def _periodic(self):
        if self._running:
            self.rescan()
            self._schedule()

    # ----- devices -----
    def _discover(self):
        """{key: (kind, name, dev_info)} for everything we want to read. kind is keyboard,
        mouse, pad or a Valve model (deck / sc / triton); dev_info is what the device
        registry needs to give this source a stable id (None for the keyboard)."""
        found = {}
        try:
            with open(self._proc_path, encoding="utf-8", errors="replace") as f:
                devices = parse_proc_devices(f.read())
        except OSError:
            devices = []
        try:
            with open(os.path.join(self._sys_root, "bus/usb/devices/usbinfo"),
                      encoding="utf-8", errors="replace") as f:
                serials = parse_sys_usb(f.read())
        except OSError:
            serials = {}
        known, self._unrecognized = valve_hid_nodes(self._sys_root)
        for node, (model, name, serial) in known.items():
            found[node] = (model, name, {"hidraw": node, "model": model, "name": name,
                                         "serial": serial, "slot": _phys_slot(node)})
        self._emulated = []
        for d in devices:
            if d["name"] in VIRTUAL_DEVICE_NAMES:
                continue
            if d["vendor"] == VENDOR_VALVE and d.get("raw_kind") in ("keyboard", "mouse"):
                self._emulated.append("input/" + d["event"])
            if not d["kind"]:
                continue
            # With a Valve controller covered by its raw reports, Steam's emulated Xbox
            # pad would only echo remapped output; ignore it as a controller of its own.
            # It is still remembered as that controller's emulated pad, so a capture on
            # the Deck can hold its buttons too. For other controllers that Steam has
            # taken over this emulated pad is the only way to see their buttons at all.
            if d["vendor"] == VENDOR_VALVE and d["product"] == PRODUCT_STEAM_VIRTUAL_PAD and known:
                self._devices.note_emulated_pad(model="deck", name=d["name"],
                                                serial=usb_serial(d.get("phys", ""), serials))
                continue
            if not d["kind"]:
                continue
            found["input/" + d["event"]] = (d["kind"], d["name"], {
                "vendor": d["vendor"], "product": d["product"], "name": d["name"],
                "phys": d.get("phys", ""), "serial": d.get("serial", "") or usb_serial(d.get("phys", ""), serials),
                "source": "input/" + d["event"], "slot": _phys_slot(d.get("phys", ""))})
        return found

    def rescan(self):
        wanted = self._discover()      # {key: (kind, name, dev_info)}; key "input/event3" or "hidraw2"
        changed = False
        for fd, src in list(self._sources.items()):
            if src.key not in wanted and not src.keep:
                self._drop(fd)
                changed = True
        have = {s.key for s in self._sources.values()}
        gone = {s.dev for s in self._sources.values() if s.dev}
        self._unreadable = 0
        live = set()
        for key, (kind, name, info) in wanted.items():
            if key in have:
                continue
            try:
                fd = os.open(os.path.join(self._dev_root, key), os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
            except OSError:
                self._unreadable += 1
                continue
            self.add_source(fd, key, kind, name, dev_info=info)
        for src in self._sources.values():
            if src.dev:
                live.add(src.dev)
        # A controller whose nodes are gone is marked disconnected, so its activator can
        # no longer fire but is kept for when it comes back.
        for dev_id in gone - live:
            self._devices.forget(dev_id)
        if changed:
            self._recompute()

    def add_source(self, fd, key, kind, name="", keep=False, dev_info=None):
        """Register an already-open descriptor. keep=True stops a rescan from
        dropping it (used by the tests for synthetic devices). dev_info says which
        physical controller the buttons from this descriptor belong to."""
        os.set_blocking(fd, False)
        dev = ""
        if dev_info:
            dev = (self._devices.device_for_hidraw(**dev_info) if dev_info.get("hidraw")
                   else self._devices.device_for_evdev(**dev_info))
        elif kind in ("deck", "sc", "triton"):
            # A Valve report source with no device info (a synthetic device in the tests,
            # or a node whose details could not be read): its buttons are that kind of
            # controller, but which one is unknown, so it stays "any controller".
            dev = ""
        self._sources[fd] = _Source(fd, key, kind, name, keep, dev=dev)
        try:
            self._loop.add_reader(fd, self._readable, fd)
        except Exception:
            self._sources.pop(fd, None)
            os.close(fd)

    def _drop(self, fd):
        try:
            self._loop.remove_reader(fd)
        except Exception:
            pass
        try:
            os.close(fd)
        except OSError:
            pass
        self._sources.pop(fd, None)

    # ----- reading -----
    def _readable(self, fd):
        src = self._sources.get(fd)
        if src is None:
            return
        changed = False
        while True:
            try:
                data = os.read(fd, EVENT.size * 64 if not self._is_hid(src) else 256)
            except BlockingIOError:
                break
            except OSError:
                # unplugged, or the machine slept and the node was renumbered
                self._drop(fd)
                self._recompute()
                self._loop.call_soon(self.rescan)
                return
            if not data:
                break
            if self._is_hid(src):
                held = parse_hid_report(src.kind, data, src.dev)
                if held is not None and held != src.held:
                    src.held = held
                    changed = True
            elif self._parse_evdev(src, data):
                changed = True
        if changed:
            self._recompute()

    @staticmethod
    def _is_hid(src) -> bool:
        return src.kind in ("deck", "sc", "triton")

    def _parse_evdev(self, src, data) -> bool:
        changed = False
        for off in range(0, len(data) - EVENT.size + 1, EVENT.size):
            _s, _us, etype, code, value = EVENT.unpack_from(data, off)
            if etype == EV_SYN and code == SYN_DROPPED:
                # the kernel dropped events, so our "held" view may be wrong
                if src.held:
                    src.held.clear()
                    changed = True
                continue
            if etype == EV_KEY:
                if value == 2:          # auto-repeat: neither press nor release
                    continue
                token = self._token(src.kind, code, src.dev)
                if token is None:
                    continue
                if value and token not in src.held:
                    src.held.add(token)
                    changed = True
                elif not value and token in src.held:
                    src.held.discard(token)
                    changed = True
            elif etype == EV_ABS and src.kind == "pad" and code in (ABS_HAT0X, ABS_HAT0Y):
                neg, pos = (("D-pad Left", "D-pad Right") if code == ABS_HAT0X
                            else ("D-pad Up", "D-pad Down"))
                for name in (neg, pos):
                    src.held.discard(pad_token(name, src.dev))
                if value < 0:
                    src.held.add(pad_token(neg, src.dev))
                elif value > 0:
                    src.held.add(pad_token(pos, src.dev))
                changed = True
        return changed

    @staticmethod
    def _token(kind, code, dev=""):
        """The token for one event code on one device. Pad buttons are device-scoped, so
        the same button on two controllers is two different tokens; a source with no
        device id (a synthetic test device) keeps the plain form."""
        if BTN_MOUSE_FIRST <= code <= BTN_MOUSE_LAST:
            return mouse_token(code)
        if kind == "pad" and code >= 0x120:
            return pad_token(EVDEV_PAD_NAMES.get(code) or BTN_NAMES.get(code, f"BTN_{code}"), dev)
        if code < 0x100:
            return key_token(code)
        return None

    # ----- activator + capture -----
    def _held_sets(self):
        """(plain, {device id: tokens}): what is held right now, split by controller.

        A pad source with no device id (a source added without device info, as the tests
        do) is "any pad": its buttons count as plain, which is what keeps a legacy
        `pad:BUTTON` activator working on every controller, old and new.

        Buttons from the Steam interface (`set_ui_held`) cannot say which pad they came
        from, so they count as plain too: they satisfy "any controller" combinations and
        the plain part of a device-scoped one, never the device-scoped part on their own.
        """
        plain, per = set(), {}
        for src in self._sources.values():
            if not src.held:
                continue
            if src.dev:
                per.setdefault(src.dev, set()).update(src.held)
            else:
                plain.update(src.held)
        plain.update(self._ui_held)
        return frozenset(plain), {k: frozenset(v) for k, v in per.items()}

    def _pad_groups(self, plain, per):
        """Held controller buttons grouped by controller *kind* ("deck", "sc", "triton"),
        so a plain pad token is satisfied by any controller of that kind. Keys and mouse
        buttons are not part of this; they match on their own.

        A source with no device id is a controller of unknown identity: its buttons count
        for every kind, which is what keeps a plain activator working on a controller
        whose details could not be read (and on the synthetic devices in the tests)."""
        groups = {}
        unknown = set()
        for dev, tokens in per.items():
            for tok in tokens:
                name, _ = split_pad_token(tok)
                # The controller's own id says what kind it is. The token's own text is
                # only trusted when no source told us who sent it (a token can never be
                # double-prefixed, so a scoped token always names its own controller).
                groups.setdefault(pad_kind(f"pad:{dev}/{name}" if dev else tok), set()).add(name)
        for tok in plain:
            name, dev = split_pad_token(tok)
            if name is not None and not dev:
                unknown.add(name)
        if unknown:
            for kind in list(groups) + ["", "deck", "sc", "triton"]:
                groups.setdefault(kind, set()).update(unknown)
        return groups

    def _plain_pad_available(self, tok, groups):
        """Is a plain pad token (that button on any controller) satisfied? A plain token
        means the same button on a controller of the same kind, so a Deck activator does
        not fire on an Xbox pad; a token whose kind is unknown (a source we could not
        identify) counts for any kind."""
        name, _ = split_pad_token(tok)
        kind = pad_kind(tok)
        if name in groups.get(kind, set()):
            return True
        return any(name in g for k, g in groups.items() if k and k != kind)

    def _effective(self, plain, per):
        """The combination that applies right now: the armed one, plus the activator of
        every controller being pressed (unless the app in front has an activator of its
        own, which then decides on its own). A controller's own combination only ever
        counts when that controller is being pressed, so it cannot fire from another pad.
        """
        eff = set(self._activator)
        if not self._app_owns_activator:
            for dev, tokens in self._per_device.items():
                held = per.get(dev, frozenset())
                if held and tokens <= held:
                    eff |= tokens
        return frozenset(eff)

    def _matches(self, eff, plain, per):
        """Does what is held satisfy the combination `eff`?

        Device-scoped pad tokens must be held on their own controller. Everything else
        (keys, mouse buttons, plain pad tokens) matches whatever is held, exactly as
        before, so a mixed combination still fires when the parts are split across
        controllers, a keyboard and the Steam interface feed.
        """
        groups = self._pad_groups(plain, per)
        for tok in eff:
            if tok in plain:
                continue
            name, dev = split_pad_token(tok)
            if dev:
                if tok in per.get(dev, ()):
                    continue
            elif name is not None and self._plain_pad_available(tok, groups):
                continue
            return False
        return True

    def _recompute(self):
        plain, per = self._held_sets()
        held = set(plain)
        for tokens in per.values():
            held |= tokens
        self._held = frozenset(held)
        if self._capture_active():
            self._capture_step()
            return
        eff = self._effective(plain, per)
        active = bool(eff) and self._matches(eff, plain, per)
        if active != self._active:
            self._active = active
            self._on_change(active)

    def _capture_active(self):
        return bool(self._capture and self._capture["state"] == "active")

    def begin_capture(self, timeout=15.0, on_done=None, purpose="activator", device=""):
        """Record the next combination the user holds and then releases. Anything
        that can produce an input counts: keyboard keys, mouse buttons, controller
        buttons. `purpose` says what the recording is for (the panel shows it).

        `device` is a controller id from the registry: when it is given, only that
        controller's buttons are recorded and they come out device-scoped
        (`pad:<id>/BUTTON`); buttons from any other controller are ignored. With no
        device the recording is the old "any controller" kind and pad buttons come out
        plain (`pad:BUTTON`), exactly as they always did.
        """
        self.cancel_capture()
        self.start()
        self.rescan()
        self._grab_all()
        self._capture = {
            "state": "active", "pre": set(self._held), "t0": time.monotonic(),
            "acc": set(), "tokens": [], "on_done": on_done, "purpose": purpose,
            "device": str(device or ""),
            "timer": self._loop.call_later(timeout, self._capture_timeout),
        }
        if self._capture["pre"]:
            self._capture["promote_timer"] = self._loop.call_later(self.HOLD_PROMOTE_S + 0.02, self._capture_promote)

    def _capture_held(self):
        """What the capture can see right now: everything, or only the chosen controller
        plus the keyboard and mouse (a device-scoped activator is about one pad)."""
        cap = self._capture
        if not cap.get("device"):
            return set(self._held)
        plain, per = self._held_sets()
        return set(plain) | set(per.get(cap["device"], frozenset()))

    def _capture_step(self):
        """Work out what the user is pressing for the recording.

        The press that started the recording (e.g. the A that tapped "Record") is
        ignored, so a tap does not record itself. It does count when the user means
        it: pressing it again after letting go is a fresh press, and keeping it held
        for HOLD_PROMOTE_S (alone or together with other inputs) makes it part of
        the combination."""
        cap = self._capture
        held = self._capture_held()
        cap["pre"] &= held                          # released => no longer excluded
        fresh = held - cap["pre"]
        now = time.monotonic()
        if now - cap["t0"] < self.GRACE_S:
            cap["pre"] |= fresh                     # the click that started the capture
            fresh = set()
        if cap["pre"] and now - cap["t0"] >= self.HOLD_PROMOTE_S:
            cap["acc"] |= cap["pre"]                # held on purpose, not just a tap
            cap["pre"] = set()
        cap["acc"] |= fresh
        if cap["acc"] and not (held - cap["pre"]):
            self._finish_capture("done")

    def _capture_promote(self):
        if self._capture_active():
            self._capture_step()

    def _capture_timeout(self):
        if self._capture_active():
            self._finish_capture("timeout")

    def cancel_capture(self):
        if self._capture_active():
            self._finish_capture("cancelled")

    def _finish_capture(self, state):
        cap = self._capture
        cap["state"] = state
        for name in ("timer", "promote_timer"):
            if cap.get(name):
                cap[name].cancel()
        cap["tokens"] = valid_tokens(cap["acc"]) if state == "done" else []
        cb = cap.get("on_done")
        if state == "done" and cb:
            cb(cap["tokens"])
        self._release_grabs()
        # while capturing, the activator was ignored; resume from the current state
        plain, per = self._held_sets()
        eff = self._effective(plain, per)
        self._active = bool(eff) and self._matches(eff, plain, per)
        self._maybe_stop()

    def capture_status(self):
        cap = self._capture
        if not cap:
            return {"state": "idle", "tokens": [], "label": "", "purpose": "", "device": ""}
        seen = cap["acc"] if cap["state"] == "active" else cap["tokens"]
        return {"state": cap["state"], "tokens": valid_tokens(seen), "label": describe(valid_tokens(seen)),
                "purpose": cap.get("purpose", ""), "device": cap.get("device", "")}

    # ----- exclusive hold while recording an activator -----
    @staticmethod
    def _grab(fd, on: bool) -> bool:
        try:
            fcntl.ioctl(fd, EVIOCGRAB, 1 if on else 0)
            return True
        except OSError:
            return False          # not an evdev node, or another program holds it

    def _grab_all(self):
        """Hold keyboards/mice/gamepads (and Valve's emulated keyboard/mouse) so the
        system does not react to the keys pressed while recording. Hidraw devices
        (Deck, Steam Controllers) cannot be held; Steam itself still sees those."""
        for src in self._sources.values():
            if not self._is_hid(src):
                self._grab(src.fd, True)
        have = {s.key for s in self._sources.values()}
        for key in self._emulated:
            if key in have or key in self._extra.values():
                continue
            try:
                fd = os.open(os.path.join(self._dev_root, key), os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
            except OSError:
                continue
            if self._grab(fd, True):
                self._extra[fd] = key
            else:
                os.close(fd)

    def _release_grabs(self):
        for fd, src in list(self._sources.items()):
            if not self._is_hid(src):
                self._grab(fd, False)
        for fd in list(self._extra):
            self._grab(fd, False)
            try:
                os.close(fd)
            except OSError:
                pass
        self._extra.clear()

    # ----- Steam interface feed -----
    UI_TTL_S = 2.5

    def set_ui_held(self, tokens):
        """Buttons currently held according to the Steam interface (sent by the
        panel, with a heartbeat while something is held). Expires if updates stop,
        so a lost message can never leave a button stuck.

        The interface feed cannot say which pad a press came from, so these are always
        plain `pad:BUTTON` tokens: they satisfy "any controller" combinations, and a
        per-controller combination has to come from that controller's own node.
        """
        toks = frozenset(t for t in valid_tokens(tokens) if t.startswith("pad:"))
        if self._ui_timer:
            self._ui_timer.cancel()
            self._ui_timer = None
        if toks:
            self._ui_timer = self._loop.call_later(self.UI_TTL_S, self.set_ui_held, [])
        if toks == self._ui_held:
            return
        self._ui_held = toks
        if self._running:
            self._recompute()

    # ----- diagnostics -----
    def controller_activity(self):
        """{device id: [tokens]} for every controller being pressed right now. The panel
        lights these up, which is how you tell two identical pads apart."""
        out = {}
        for src in self._sources.values():
            if src.dev and src.held:
                out.setdefault(src.dev, set()).update(src.held)
        return {k: sorted(v, key=_sort_key) for k, v in out.items()}

    def status(self):
        kinds = [s.kind for s in self._sources.values()]
        controllers = [s.name for s in self._sources.values() if self._is_hid(s)]
        names = []
        for n in controllers:                 # a controller exposes several raw interfaces
            if n not in names:
                names.append(n)
        return {
            "running": self._running,
            "keyboards": kinds.count("keyboard"),
            "mice": kinds.count("mouse"),
            "pads": kinds.count("pad"),
            "controllers": names,
            "unreadable": self._unreadable,
            "unrecognized": list(self._unrecognized),
        }
