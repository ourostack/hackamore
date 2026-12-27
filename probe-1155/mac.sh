#!/bin/bash
# mac.sh <tag> : first the real thing against the real GitHub, then the controlled releases
set -euo pipefail
sw_vers
git clone -q --depth 1 --branch "$1" https://github.com/ourostack/hackamore hk
git -C hk log -1 --oneline
echo "REAL GITHUB:"; node hk/bin/hackamore.mjs agent install
sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,indirect_object_identifier,flags) VALUES ('kTCCServiceAccessibility','bot.ouro.reins.agent',0,2,4,1,'UNUSED',0);"
sudo killall tccd || true
sleep 2
for t in v0.1.474 v0.1.475 v0.1.476 v0.1.477; do gh release download "$t" --repo ourostack/hackamore -D "files/$t" -p 'ouro-reins-agent.*'; shasum -a 256 "files/$t/ouro-reins-agent.tgz"; done
mkdir tls
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout tls/key.pem -out tls/cert.pem -subj "/CN=github.com" -addext "subjectAltName=DNS:github.com,DNS:api.github.com"
echo "127.0.0.1 github.com api.github.com" | sudo tee -a /etc/hosts
sudo "$(which node)" probe-1155/server.mjs tls/cert.pem tls/key.pem files &
sleep 3
node probe-1155/mac.mjs hk files tls/cert.pem
