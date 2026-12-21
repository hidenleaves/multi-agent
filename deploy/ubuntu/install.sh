#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
public=${1:?Usage: install.sh PUBLIC_IPV4 BIND_IPV4 [--check]}
bind=${2:?Missing bind address}
mode=${3:---install}
[[ $mode == --install || $mode == --check ]] || exit 2
for addr in "$public" "$bind"; do
  [[ $addr =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || exit 2
  for octet in ${addr//./ }; do ((10#$octet <= 255)) || exit 2; done
done
dest=/opt/multi-agent-relay
conf=/etc/multi-agent-relay
unit=/etc/systemd/system/multi-agent-relay.service
for f in A.crt B.crt; do
  openssl x509 -in "$f" -noout -checkend 0 -subject -enddate -fingerprint -sha256
  openssl verify -CAfile "$f" "$f"
done
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
for f in A.crt B.crt; do openssl x509 -in "$f" -out "$tmp/$f"; done
if cmp -s "$tmp/A.crt" "$tmp/B.crt"; then echo 'Duplicate certificates'; exit 1; fi
if [[ -e "$conf/relay.key" || -e "$conf/relay.crt" ]]; then
  openssl x509 -in "$conf/relay.crt" -noout -checkend 0
  openssl verify -CAfile "$conf/relay.crt" -verify_ip "$public" "$conf/relay.crt"
  cmp <(openssl pkey -in "$conf/relay.key" -pubout) <(openssl x509 -in "$conf/relay.crt" -pubkey -noout)
else
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 90 -subj "/CN=$public" -addext "subjectAltName=IP:$public" -keyout "$tmp/relay.key" -out "$tmp/relay.crt"
fi
cat > "$tmp/multi-agent-relay.service" <<EOF
[Unit]
Description=Multi-Agent paired WSS relay
After=network-online.target
Wants=network-online.target
[Service]
DynamicUser=yes
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_UNIX
LoadCredential=relay.key:$conf/relay.key
LoadCredential=relay.crt:$conf/relay.crt
LoadCredential=A.crt:$conf/A.crt
LoadCredential=B.crt:$conf/B.crt
ExecStart=/usr/bin/node $dest/start.mjs $bind 9443
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
test -f node_modules/ws/wrapper.mjs
test -f start.mjs
test -f relay-server.mjs
if [[ $mode == --check ]]; then
  echo 'Certificate and package check passed. No changes made.'
  exit 0
fi
[[ $EUID == 0 ]] || { echo 'Run installation with sudo'; exit 1; }
/usr/bin/node -e 'if (+process.versions.node.split(".")[0]<18) process.exit(1)'
ip -4 -o addr show | awk '{split($4,a,"/");print a[1]}' | grep -Fx "$bind"
if ! systemctl is-active --quiet multi-agent-relay && [[ -n $(ss -H -ltn 'sport = :9443') ]]; then
  echo 'TCP 9443 already in use'; exit 1
fi
install -d -m 755 "$dest" "$dest/node_modules"
install -d -m 700 "$conf"
install -m 644 start.mjs relay-server.mjs "$dest/"
cp -R node_modules/ws "$dest/node_modules/"
chmod -R a+rX "$dest/node_modules/ws"
install -m 600 "$tmp"/*.crt "$conf/"
if [[ -f $tmp/relay.key ]]; then install -m 600 "$tmp/relay.key" "$conf/"; fi
install -m 644 "$tmp/multi-agent-relay.service" "$unit"
systemctl daemon-reload
systemctl enable multi-agent-relay
systemctl restart multi-agent-relay
sleep 2
systemctl is-active multi-agent-relay
ss -H -ltn 'sport = :9443' | grep -F "$bind:9443"
sha256sum "$conf/relay.crt"
