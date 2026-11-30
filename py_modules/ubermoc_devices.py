# Copyright (c) 2026 ubermoc. All rights reserved.
# Proprietary and confidential. No licence is granted to copy, modify, redistribute.
"""Who is holding what: the device identity behind every controller button.

A controller token used to be ``pad:R4``. That is enough while there is one
controller, but as soon as a second pad is plugged in - a Pro Controller next to
the Deck's own controls, two identical Pro Controllers, a pad on a Steam Deck -
``pad:R4`` cannot say which pad was pressed, so a per-controller activator is
impossible with it.

This module answers the one question that makes per-controller activators
possible: *which physical controller is this?* An id is built only from things
the kernel reports about the hardware, so it survives

* a replug (the ``event``/``hidraw`` number changes, the hardware does not),
* a reboot (the kernel may enumerate the pads in another order),
* a re-pair (Bluetooth keeps the pad's own address).

Two id forms, one per reader:

``<model>-<serial>``      a Valve pad read from /dev/hidraw* (``deck``, ``sc``,
                          ``sc2``); with no serial, the node name.
``<vendor>-<product>-<x>``  everything else, read from /dev/input/event*; ``x``
                          is the pad's own proof of being itself - a USB serial,
                          else the port it sits in, else its name, else a slot.

``ui`` is the feed the Steam overlay forwards to the plugin. It carries buttons
only and cannot say which pad they came from, so it stays its own device and is
never given a per-controller activator (documented in DESIGN.md).

A stored token is never rewritten here: an old ``pad:R4`` keeps working and keeps
meaning "any controller".
"""
from __future__ import annotations


def _slug(text) -> str:
    """One fragment of a device id: lowercase letters, digits, dashes and dots, so
    a token stays free of spaces, slashes and colons however the kernel spelled
    the device. Never empty, never longer than 20 characters."""
    out = "".join(ch if (ch.isalnum() and ch.isascii()) else "-"
                  for ch in str(text or "").lower())
    while "--" in out:
        out = out.replace("--", "-")
    return out.strip("-.")[:20] or "dev"


def short_name(name: str, dev_id: str = "") -> str:
    """A name short enough to read in a panel list.

    Called two ways: with a device name (``Wireless Controller`` ->
    ``DualShock/DualSense``), or with an empty name and a device id, where the id
    is all there is (``deck-1a0000000000`` -> ``Steam Deck``).
    """
    s = " ".join(str(name or "").split())
    low = s.lower()
    if "valve" in low:
        if "gamepad" in low:
            return "Steam Deck controls"
        if "steambtn" in low:
            return "Steam Controller"
        return "Valve controller"
    if low in ("uinput", "x-box 360 pad", "x-box 360 pad 0"):
        return "Steam's emulated pad"
    if low == "ui":
        return "Steam's own feed"
    dev = str(dev_id or "")
    if dev.startswith("deck-"):
        return "Steam Deck controls"
    if dev.startswith("sc2-"):
        return "Steam Controller (2026)"
    if dev.startswith("sc-"):
        return "Steam Controller (2015)"
    cut = low
    for junk in ("wireless controller", "wired controller", "usb receiver",
                 "for nintendo switch", "for xbox series", "for xbox one",
                 "for switch", "for android", "for pc", "x-input", "xinput",
                 "xbox wireless", "xbox 360", "dualsense", "dualshock",
                 "controller", "gamepad", "game pad", "joystick", "pad",
                 "co.,ltd.", "co., ltd.", "co.,ltd", "co ltd", "limited",
                 "inc.", "inc", "ltd.", "ltd", "gmbh", "technology",
                 "electronics", "science", "(", ")", "[", "]", ",", ".",
                 "/", ":", "|"):
        cut = cut.replace(junk, " ")
    words = [w for w in cut.split() if len(w) > 1]
    out = " ".join(words[:3]).strip(" -")
    if out:
        return out[:28]
    if "xbox" in low:
        return "Xbox controller"
    if "dualsense" in low or "dualshock" in low:
        return "PlayStation controller"
    if "switch" in low:
        return "Switch-style controller"
    return s or dev or "Controller"


class DeviceRegistry:
    """The controllers the plugin can see, with a human name each.

    ``ubermoc_input`` is the only writer: it asks for an id when it opens a pad
    and forgets it when the pad goes away. The panel reads the registry to list
    the controllers and to name the device part of a token.

    Nothing here reads the system: every ``device_for_*`` call is fed what the
    reader already found, so the whole module is testable without devices.
    """

    def __init__(self):
        self._ids: dict[str, dict] = {}
        self._emulated: dict[str, str] = {}   # emulated pad -> the real controller

    # ---- identity ---------------------------------------------------------
    def device_for_hidraw(self, node: str = "", model: str = "", name: str = "",
                          serial: str = "", slot: str = "", **_ignored) -> str:
        """The id of a Valve pad read through ``/dev/hidraw*``.

        The USB serial survives a replug and a renumbered node; with no serial
        the node is all there is and is better than nothing.
        """
        dev = valve_device_id(model, serial=serial, node=node)
        self._note(dev, name or short_name("", dev), "valve", node or slot)
        return dev

    def device_for_evdev(self, vendor=0, product=0, name: str = "", phys: str = "",
                         serial: str = "", slot: str = "", source: str = "",
                         **_ignored) -> str:
        """The id of a pad read through ``/dev/input/event*``."""
        dev = evdev_device_id(vendor, product, phys=phys, name=name,
                              serial=serial, slot=slot)
        self._note(dev, name or short_name("", dev), "pad", source or phys or slot)
        return dev

    def _note(self, dev_id: str, name: str, kind: str, where: str = ""):
        if dev_id:
            self._ids[dev_id] = {"name": name or dev_id, "kind": kind, "where": where}
        return dev_id

    def note_emulated_pad(self, model: str = "deck", name: str = "", serial: str = "",
                          node: str = "", **_ignored) -> str:
        """Steam's emulated Xbox pad for a Valve controller is not a controller of
        its own: remember it as that controller's emulated output, so its presses
        count as the real device's and it is never listed on its own."""
        owner = valve_device_id(model or "deck", serial=serial, node=node)
        self._note(owner, short_name("", owner), "valve", node)
        self._emulated[_slug(name or "uinput")] = owner
        return owner

    def forget(self, dev_id: str):
        """A controller whose nodes are gone: drop it so it shows as disconnected."""
        self._ids.pop(dev_id, None)

    def owner_of(self, dev_id: str) -> str:
        """The real controller a device's presses belong to (itself, normally)."""
        seen = set()
        cur = dev_id
        while cur in self._emulated and cur not in seen:
            seen.add(cur)
            cur = self._emulated[cur]
        return cur or dev_id

    # ---- reading ----------------------------------------------------------
    def names(self) -> dict:
        return {d: info["name"] for d, info in self._ids.items()}

    def name(self, dev_id: str) -> str:
        info = self._ids.get(dev_id)
        return info["name"] if info else (dev_id or "")

    def kind(self, dev_id: str) -> str:
        info = self._ids.get(dev_id)
        return info["kind"] if info else ""

    def where(self, dev_id: str) -> str:
        info = self._ids.get(dev_id)
        return info["where"] if info else ""

    def known(self) -> set:
        return set(self._ids)

    def ids(self) -> list:
        return sorted(self._ids, key=device_sort_key)

    def list(self) -> list:
        """Every known controller as ``{id, name, kind, where}``, panel order."""
        return [{"id": d, "name": i["name"], "kind": i["kind"], "where": i["where"]}
                for d, i in ((d, self._ids[d]) for d in self.ids())]


# ---------------------------------------------------------------------------
# the ids themselves (pure, unit-tested)
# ---------------------------------------------------------------------------
def evdev_device_id(vendor, product, phys: str = "", name: str = "",
                    serial: str = "", slot: str = "") -> str:
    """The id of one physical pad read through ``/dev/input/event*``.

    Stable means the same pad keeps the same id after a replug, and two
    physically identical pads plugged in at once get different ids. The best
    proof of "this piece of hardware" the kernel offers is used, in order: a USB
    serial number, the physical port path, the name, then a slot number.
    """
    base = "%04x-%04x" % (_num(vendor), _num(product)) if (_num(vendor) or _num(product)) else _slug(name)
    for proof in (serial, phys, name):
        s = _slug(proof)
        if s and s != "dev":
            return "%s-%s" % (base, s)
    s = _slug(slot)
    return "%s-%s" % (base, s) if s and s != "dev" else base


def valve_device_id(model: str, serial: str = "", node: str = "") -> str:
    """The id of one Valve pad read through ``/dev/hidraw*``: ``deck-1a0000000000``.

    The serial survives a replug and a renumbered node; with no serial the node
    name is used, which is stable for as long as the pad stays plugged in.
    """
    model = (str(model or "pad").lower().strip("-_") or "pad")
    s = _slug(serial)
    if s and s != "dev":
        return "%s-%s" % (model, s)
    n = _slug(node)
    return "%s-%s" % (model, n) if n and n != "dev" else model


def _num(value) -> int:
    """A number, or a decimal/hex string; junk counts as 0."""
    if isinstance(value, str):
        try:
            return int(value, 16) if value.lower().startswith("0x") else int(value)
        except ValueError:
            return 0
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def device_sort_key(dev_id: str):
    """Controller order in the panel: the Deck first, then the other Valve pads,
    then everything else alphabetically, so a list always reads the same way."""
    d = str(dev_id or "")
    group = 0 if d.startswith("deck-") or d == "deck" else 1 if d.startswith(("sc-", "sc2-")) else 2
    return (group, d)
