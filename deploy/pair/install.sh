#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
conf=/etc/paperdesk-pair
dest=/opt/paperdesk-pair
unit=/etc/systemd/system/paperdesk-pair.service
for p in "$conf" "$dest" "$unit" /var/lib/paperdesk-pair; do
  if test -e "$p"; then echo "Already exists: $p"; exit 1; fi
done
test -z "$(ss -Hlt 'sport = :9444')"
node --check server.mjs
install -d -m 700 "$conf"
install -d -m 755 "$dest" "$dest/node_modules"
install -m 644 server.mjs "$dest/"
cp -R node_modules/ws "$dest/node_modules/"
chmod -R a+rX "$dest/node_modules"
openssl rand 32 > "$conf/issuer"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 365 -subj "/CN=$1" -addext "subjectAltName=IP:$1" -keyout "$conf/relay.key" -out "$conf/relay.crt"
cat > "$unit" <<EOF
[Unit]
Description=PaperDesk pairing and pinned relay
After=network-online.target
[Service]
DynamicUser=yes
StateDirectory=paperdesk-pair
StateDirectoryMode=0700
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_UNIX
LoadCredential=relay.key:$conf/relay.key
LoadCredential=relay.crt:$conf/relay.crt
LoadCredential=issuer:$conf/issuer
ExecStart=/usr/bin/node $dest/server.mjs $2 9444
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
chmod 644 "$unit"
systemctl daemon-reload
systemctl enable --now paperdesk-pair
sleep 1
systemctl is-active paperdesk-pair multi-agent-relay
ss -Hlt 'sport = :9444'
