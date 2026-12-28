#!/bin/bash
# Hosted-session browser-lifetime e2e for pi-browser lease enforcement.
# Runs detached (systemd-run) because step 5 restarts pi-web-sessiond, which
# kills every hosted session including the agent that scheduled this script.
R=/home/rbowen/agentic-observation-tooling/hosted-e2e-result.txt
S=/home/rbowen/.pi-web/sessiond.sock
LEASES=/home/rbowen/.pi/agent/pi-browser-leases

{
echo "=== hosted browser-lifetime e2e start $(date -Iseconds) ==="

# 1. wait for the daemon socket
UP=no
for i in $(seq 1 60); do
  curl -s --max-time 2 --unix-socket "$S" http://localhost/health >/dev/null 2>&1 && { UP=yes; break; }
  sleep 2
done
[ "$UP" = yes ] || { echo "FAIL-0: daemon unreachable on $S"; exit 1; }
echo "PASS-0: daemon reachable"

# 2. create a hosted session
RESP=$(curl -s --max-time 15 --unix-socket "$S" -X POST http://localhost/sessions -H 'content-type: application/json' -d '{"cwd":"/tmp/pibrowser-e2e"}')
echo "POST /sessions -> $RESP"
SID=$(echo "$RESP" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
[ -n "$SID" ] || { echo "FAIL-1: no session id in response"; exit 1; }
echo "SID=$SID"

# 3. prompt it to launch the browser
curl -s --max-time 15 --unix-socket "$S" -X POST "http://localhost/sessions/$SID/prompt" -H 'content-type: application/json' -d '{"text":"Call browser_navigate with url https://example.com then end immediately.","cwd":"/tmp/pibrowser-e2e"}'
echo " (prompt accepted)"

# 4. poll <=240s for the lease
LEASE=""
for i in $(seq 1 120); do
  LEASE=$(ls "$LEASES"/*.json 2>/dev/null | head -1)
  [ -n "$LEASE" ] && break
  sleep 2
done
[ -n "$LEASE" ] || { echo "FAIL-2: no lease appeared for hosted session $SID"; exit 1; }
echo "LEASE=$LEASE"
cat "$LEASE"
OWNER=$(python3 -c "import json;print(json.load(open('$LEASE'))['ownerPid'])")
CHROME=$(python3 -c "import json;print(json.load(open('$LEASE'))['pids'][0])")
OWNER_CMD=$(tr '\0' ' ' < "/proc/$OWNER/cmdline" 2>/dev/null | cut -c1-140)
echo "OWNER=$OWNER cmd=[$OWNER_CMD] CHROME=$CHROME alive=$(kill -0 "$CHROME" 2>/dev/null && echo yes || echo no)"

# 5. sweep while the hosted session is active: must NOT kill
node /home/rbowen/.local/bin/chrome-sweep.mjs
sleep 1
if kill -0 "$CHROME" 2>/dev/null; then echo "PASS-3: chrome untouched by sweeper while hosted session active"; else echo "FAIL-3: chrome killed while hosted session active"; fi
[ -f "$LEASE" ] && echo "PASS-4: lease intact while hosted session active" || echo "FAIL-4: lease removed while hosted session active"

# 6. restart the daemon (kills the hosted runtime and its cgroup)
systemctl --user restart pi-web-sessiond.service
for i in $(seq 1 60); do
  curl -s --max-time 2 --unix-socket "$S" http://localhost/health >/dev/null 2>&1 && break
  sleep 2
done
sleep 3

# 7. patched daemon answers the liveness route
LIV=$(curl -s --max-time 5 --unix-socket "$S" "http://localhost/browser-liveness?ids=bogus,$SID")
echo "GET /browser-liveness -> $LIV"
echo "$LIV" | grep -q '"bogus":false' && echo "PASS-5: liveness route live on restarted daemon (bogus=false)" || echo "FAIL-5: liveness route response unexpected"
echo "$LIV" | grep -q "\"$SID\":false" && echo "PASS-6: liveness route reports ended hosted session inactive" || echo "FAIL-6: route did not report $SID false"

# 8. sweep: owner now dead -> chrome killed, lease cleared
node /home/rbowen/.local/bin/chrome-sweep.mjs
sleep 1
if kill -0 "$CHROME" 2>/dev/null; then echo "FAIL-7: hosted chrome still alive after daemon restart + sweep"; else echo "PASS-7: hosted chrome gone after daemon restart + sweep"; fi
[ -f "$LEASE" ] && echo "FAIL-8: lease file remains" || echo "PASS-8: lease file cleared"

echo "=== hosted e2e end $(date -Iseconds) ==="
} > "$R" 2>&1
