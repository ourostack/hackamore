#!/bin/bash
# Installs a release's agent on a throwaway GitHub Mac and turns on its Accessibility. setup.sh <tag> <latest|pinned>
set -euo pipefail
sw_vers
git clone -q --depth 1 --branch "$1" https://github.com/ourostack/hackamore hk
git -C hk log -1 --oneline
if [ "$2" = latest ]; then
  node hk/bin/hackamore.mjs agent install || true
else
  mkdir -p rel && gh release download "$1" --repo ourostack/hackamore -D rel -p 'ouro-reins-agent.*'
  node hk/bin/hackamore.mjs agent install --from "$PWD/rel" || true
fi
sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,indirect_object_identifier,flags) VALUES ('kTCCServiceAccessibility','bot.ouro.reins.agent',0,2,4,1,'UNUSED',0);"
sudo killall tccd || true
sleep 2
launchctl kickstart -k "gui/$UID/bot.ouro.reins.agent"
sleep 3
echo "RUNNING COPY:"
node hk/bin/hackamore.mjs agent status | tee status.json
codesign -dvvv "$HOME/Applications/Ouro Reins Agent.app" 2>&1 | grep -E 'CDHash=|TeamIdentifier|Authority=Developer'
ps -axo pid,command | grep '[o]uro-reins-agent'
open -a Finder "$HOME"
sleep 2
