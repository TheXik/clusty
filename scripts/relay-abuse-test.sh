#!/bin/bash
# Safe abuse test for the hosted relay: a small burst from THIS machine's IP. Run it from 2 or 3 machines
# at once (laptop, a server, a CI runner) to see that the limits are per IP and the relay stays up for
# everyone else. Never a real flood: 40 connect attempts and 10 junk requests per source.
#   scripts/relay-abuse-test.sh [host]        default relay.clusty.lukashellesch.com
set -u
HOST="${1:-relay.clusty.lukashellesch.com}"
N="${N:-40}"
junk=$(for i in $(seq 1 10); do curl -s -o /dev/null --max-time 10 -w '%{http_code}\n' "https://$HOST/x$i"; done | sort | uniq -c | tr '\n' ' ')
codes=""
for i in $(seq 1 "$N"); do
  room=$(openssl rand -hex 32)
  c=$(curl -s -o /dev/null --http1.1 --max-time 4 -w '%{http_code}' "https://$HOST/v2/connect" \
    -H 'Upgrade: websocket' -H 'Connection: Upgrade' -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" \
    -H 'Sec-WebSocket-Version: 13' -H "x-clusty-room: $room" -H 'x-clusty-role: bridge')
  codes="$codes $c"
done
ip=$(curl -s --max-time 10 https://api.ipify.org)
echo "source $ip"
echo "junk (expect 403): $junk"
echo "connects: $(echo $codes | tr ' ' '\n' | sort | uniq -c | tr '\n' ' ')"
echo "first 429 at request: $(echo $codes | tr ' ' '\n' | grep -n '^429$' | head -1 | cut -d: -f1)"
