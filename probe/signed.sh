set -x
ID=bot.ouro.reins.agent
APP="$HOME/Applications/Ouro Reins Agent.app"
PLIST="$HOME/Library/LaunchAgents/$ID.plist"
launchctl bootout gui/$(id -u)/$ID; mv "$APP" /tmp/adhoc.app; rm -f "$PLIST"; sleep 1
mkdir /tmp/r473; cd /tmp/r473
curl -fsSLO https://github.com/ourostack/hackamore/releases/download/v0.1.473/ouro-reins-agent.json
curl -fsSLO https://github.com/ourostack/hackamore/releases/download/v0.1.473/ouro-reins-agent.tgz
cd "$GITHUB_WORKSPACE"
node bin/hackamore.mjs agent install --from /tmp/r473
codesign -d -r- "$APP" 2>/dev/null | sed 's/^designated => //' > /tmp/req.txt; cat /tmp/req.txt
csreq -r /tmp/req.txt -b /tmp/req.bin; HEX=$(xxd -p /tmp/req.bin | tr -d '\n')
sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,csreq,indirect_object_identifier) VALUES ('kTCCServiceAccessibility','$ID',0,2,4,1,X'$HEX','UNUSED');"
sudo killall tccd; launchctl kickstart -k gui/$(id -u)/$ID; sleep 3
echo "=== v0.1.473, granted"
node bin/hackamore.mjs agent status
echo "=== a release update, by itself, from an agent that can't say when it was used"
node bin/hackamore.mjs agent install --when-idle
node bin/hackamore.mjs agent status
echo "=== again: nothing to do"
node bin/hackamore.mjs agent install --when-idle
echo "=== an ad-hoc build must not take the grant"
node bin/hackamore.mjs agent build --ad-hoc >/dev/null
node bin/hackamore.mjs agent install --when-idle --from dist
node bin/hackamore.mjs agent status
true
