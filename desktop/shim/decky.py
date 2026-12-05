# Copyright (c) 2026 ubermoc. All rights reserved.
# Proprietary and confidential. See the LICENSE file.
"""Stand-in for Decky Loader's `decky` module, so main.py runs unchanged as a desktop service.

Decky's loader is not present on a normal Linux desktop. main.py only needs the folders below and
a logger. There is deliberately no `emit`: main.py then uses its own event queue, which raises when
nobody is listening (it has no Steam interface here, which is what it expects on a desktop).
"""
import logging
import os

DECKY_PLUGIN_DIR = os.environ.get("UBERMOC_APP_DIR") or os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DECKY_USER_HOME = os.path.expanduser("~")
DECKY_PLUGIN_SETTINGS_DIR = os.path.join(
    os.environ.get("XDG_CONFIG_HOME") or os.path.join(DECKY_USER_HOME, ".config"), "ubermoc-speech")
DECKY_PLUGIN_LOG_DIR = os.path.join(
    os.environ.get("XDG_STATE_HOME") or os.path.join(DECKY_USER_HOME, ".local", "state"), "ubermoc-speech")

logger = logging.getLogger("ubermoc-speech")
