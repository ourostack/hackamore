set -x
ID=bot.ouro.reins.agent
launchctl bootout gui/$(id -u)/$ID; mv "$HOME/Applications/Ouro Reins Agent.app" /tmp/adhoc.app; sleep 1
node bin/hackamore.mjs agent install
codesign -d -r- "$HOME/Applications/Ouro Reins Agent.app" 2>/dev/null | sed 's/^designated => //' > /tmp/req.txt; cat /tmp/req.txt
csreq -r /tmp/req.txt -b /tmp/req.bin; HEX=$(xxd -p /tmp/req.bin | tr -d '\n')
sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,csreq,indirect_object_identifier) VALUES ('kTCCServiceAccessibility','$ID',0,2,4,1,X'$HEX','UNUSED');"
sudo killall tccd; launchctl kickstart -k gui/$(id -u)/$ID; sleep 3
node bin/hackamore.mjs agent status
echo "=== update the granted, signed agent"
node bin/hackamore.mjs agent install --when-idle --force
node bin/hackamore.mjs agent status
echo "=== an ad-hoc build must not take the grant"
node bin/hackamore.mjs agent build --ad-hoc >/dev/null
node bin/hackamore.mjs agent install --when-idle --from dist
node bin/hackamore.mjs agent status
true
