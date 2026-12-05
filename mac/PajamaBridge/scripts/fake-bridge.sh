#!/bin/bash
# Stand-in for `pajama serve` to test the app without touching the real bridge or port.
# Run the app with PAJAMA_BRIDGE_COMMAND=<path to this script> and PAJAMA_PORT=<a free port>.
# FAKE_BRIDGE_MARK=<file> records that SIGINT arrived.
on_int() {
  echo "[info] shutting down"
  [[ -n "${FAKE_BRIDGE_MARK:-}" ]] && echo "sigint" > "$FAKE_BRIDGE_MARK"
  exit 0
}
trap on_int INT TERM
sleep 1
echo '[info] bridge listening {"url":"wss://fake-mac.example.ts.net:7878/v1","ip":"100.64.0.1","fp":"71d7aa00bb11cc22dd33ee44ff550000aabbccddeeff00112233445566778899"}'
sleep 1
echo '[warn] tls client error {"from":"100.64.0.9","err":"socket hang up"}' >&2
sleep 1
echo '[info] pairing waiting for confirmation on the Mac {"name":"iPhone","node":"iphone.example.ts.net"}'
echo '[info] client authenticated {"deviceId":"dev1","node":"iphone.example.ts.net","clients":1}'
while true; do sleep 1 & wait $!; done
