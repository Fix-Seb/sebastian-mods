#!/bin/sh
# Installs the Herdr half of Radar: the Radar panel, a tab bar with a Radar
# button next to Files / Changes, and a copy of the main layout that uses both.
# Herdr's own mods and layouts stay untouched; switch back any time with
#   herdr-app do layout.switch --name main
# or press ctrl-alt-shift-escape.
set -eu

HOME_DIR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
HERE="$(cd "$(dirname "$0")" && pwd)"

command -v herdr-app >/dev/null || { echo "herdr-app not found: install and start Herdr first" >&2; exit 1; }

mkdir -p "$HOME_DIR/mods" "$HOME_DIR/radar-bridge/sessions" "$HOME_DIR/radar-bridge/inbox"
cp -R "$HERE/mods/radar" "$HERE/mods/sheet-tabs-radar" "$HOME_DIR/mods/"
herdr-app check "$HOME_DIR/mods/radar"
herdr-app check "$HOME_DIR/mods/sheet-tabs-radar"

# A personal copy of the main layout (shipped layouts cannot change structure).
if [ ! -f "$HOME_DIR/layouts/main-radar.json" ]; then
  herdr-app do layout.clone --name main --as main-radar >/dev/null
  sleep 1
fi

python3 - "$HOME_DIR/layouts/main-radar.json" <<'EOF'
import json, sys
path = sys.argv[1]
layout = json.load(open(path))

def walk(node):
    if isinstance(node, dict):
        content = node.get("content")
        if isinstance(content, dict) and content.get("mod") == "sheet-tabs":
            content["mod"] = "sheet-tabs-radar"
        if node.get("id") == "panel-body" and not any(child.get("id") == "radar" for child in node["children"]):
            node["children"].append({"id": "radar", "type": "block", "content": {"mod": "radar", "props": {"bare": True}}})
        for value in node.values():
            walk(value)
    elif isinstance(node, list):
        for value in node:
            walk(value)

walk(layout)
json.dump(layout, open(path, "w"), indent=2)
EOF

herdr-app do layout.switch --name main-radar >/dev/null
echo "Radar installed: click Radar at the top right of Herdr."
