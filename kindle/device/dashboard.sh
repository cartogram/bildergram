#!/bin/sh
# ============================================================
# Kindle dashboard (Phase 9) — runs on a jailbroken Kindle
# Paperwhite 3, installed to /mnt/us/dashboard/bin/.
#
# Shows one screen (SCREEN from the hub; Phase 15): a base image
# rendered by the server (date, weather, cinema, phrase, exercise) and
# downloaded at check-in, plus the Tempelhofer Feld tile that the
# Kindle draws itself from prebuilt images, with a new countdown every
# 5 minutes, and every minute in the last 15 before the Feld opens or
# closes. The screen's cards change with the time of day themselves.
#
# Between updates the Kindle suspends to RAM with Wi-Fi off and wakes
# on the RTC alarm. It checks in with the hub when the current
# screen's base is missing (at start, and for each new day), every
# CHECKIN_MINUTES, and when the power button is pressed. Plugging
# in USB (or the admin page's "exit") returns to the normal Kindle UI.
#
#   dashboard.sh start [TEST_MINUTES]  run (TEST_MINUTES > 0 stops after that long)
#   dashboard.sh once [EPOCH]          draw the current screen once, no suspend
#   dashboard.sh plan [EPOCH]          print what would be shown, draw nothing
#   dashboard.sh checkin               check in with the hub now (Wi-Fi on/off)
#
# Updates arrive over the air (kindle/publish.mjs): a check-in reply
# with UPDATE="<version>" makes the loop download that version's script
# and layout.env, check them (syntax, version, Kindle, images, a plan-mode
# run), keep the current pair as *.prev and restart into the new one. A new
# version that can't check in within 3 tries (or a few starts) rolls back.
# ============================================================

DIR=${DASHBOARD_DIR:-/mnt/us/dashboard}
LOG=$DIR/dashboard.log
PIDFILE=/tmp/dashboard.pid
RTC=${DASHBOARD_RTC:-/sys/class/rtc/rtc1/wakealarm}
# A second alarm on the other RTC, BACKUP_SECS after the main one, in case
# the main one doesn't wake the Kindle (issue #2: once it slept 24 h past it).
RTC_BACKUP=/sys/class/rtc/rtc0/wakealarm
[ -w "$RTC_BACKUP" ] && [ -z "$DASHBOARD_RTC" ] || RTC_BACKUP=""
BACKUP_SECS=60
EIPS=${EIPS:-/usr/sbin/eips}
FULL_EVERY=15    # full refresh every N Tempelhof redraws (clears ghosting)
# The countdown: in 5-minute steps (rounded up), every minute in the last
# 15. Each update is a suspend/resume, and ~1,400 a day wore out the
# battery and (it seems) wifid; this is about a quarter of that.
CD_STEP=5
CD_FINE=15
RETRY_SECS=900   # after a failed check-in, try again at most every 15 minutes
# The photo frame (Phase 19): a new photo every FRAME_POWER_SECS while
# plugged in (checking in every FRAME_POWER_CHECKIN_SECS, so the admin
# page's exit still arrives), every FRAME_BATTERY_SECS on battery; a full
# (flashing) refresh every FRAME_FLASH_EVERY photos against ghosting.
FRAME_POWER_SECS=5
FRAME_POWER_CHECKIN_SECS=300
FRAME_BATTERY_SECS=900
FRAME_FLASH_EVERY=12
FRAME_MAX_NEW=20   # pieces downloaded per check-in at most (the rest next time)
# Europe/Berlin as a POSIX rule: the Kindle's own zone setting is unreliable.
BERLIN_TZ='CET-1CEST,M3.5.0,M10.5.0/3'

. "${DASHBOARD_LAYOUT:-$DIR/layout.env}"   # (DASHBOARD_LAYOUT: an update's, for its plan-mode check) VERSION SCREENS HOURLY_SCREENS DEFAULT_SCREEN GAUGE_STEPS, DEVICE_*/TP_*/CD_*/GG_*/UPD_* (kindle/build.mjs)
[ -f "$DIR/hub.env" ] && . "$DIR/hub.env"   # HUB_URL HUB_TOKEN HUB_MAC (kindle/install.sh)

log() {
  echo "$(date -u '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"
}

# Run a command, killing it after $1 seconds (lipc and initctl can block
# with no timeout of their own). The watchdog writes nothing to stdout, so
# $(limit …) returns as soon as the command does.
limit() {  # seconds, command…
  _ls=$1
  shift
  "$@" &
  _lp=$!
  ( sleep "$_ls"; kill "$_lp" 2>/dev/null && log "timed out after ${_ls}s: $*" ) >/dev/null 2>&1 &
  _lw=$!
  wait "$_lp"
  _lr=$?
  kill "$_lw" 2>/dev/null
  return $_lr
}

# The loop's current step, kept on the user partition so that after a hang
# the next start can log where the previous run stopped (STEP is removed on
# a clean exit).
STEP=$DIR/step
step() {
  echo "$(date -u '+%Y-%m-%d %H:%M:%S') $*" > "$STEP"
}

# ------------------------------------------------------------------
# Time (busybox date on the Kindle; BSD date for local testing)
# ------------------------------------------------------------------

if date -d @0 +%s >/dev/null 2>&1; then
  berlin() { TZ=$BERLIN_TZ date -d "@$1" "+$2"; }                       # epoch, format
  berlin_epoch() { TZ=$BERLIN_TZ date -d "$1 $2" +%s; }                 # YYYY-MM-DD, HH:MM
else
  berlin() { TZ=$BERLIN_TZ date -r "$1" "+$2"; }
  berlin_epoch() { TZ=$BERLIN_TZ date -j -f '%Y-%m-%d %H:%M:%S' "$1 $2:00" +%s; }
fi

day_offset() {  # $1 YYYY-MM-DD, $2 days → YYYY-MM-DD (anchored at noon, DST-safe)
  berlin $(($(berlin_epoch "$1" 12:00) + $2 * 86400)) %Y-%m-%d
}

in_list() { case " $2 " in *" $1 "*) return 0 ;; esac; return 1; }

# Value of a generated per-screen variable, e.g. `var TP tag X` → $TP_tag_X
# (empty when the screen has none, e.g. GG without a gauge).
# Screen ids are checked against $SCREENS before they get here.
var() {
  eval "echo \"\${$1_$2${3:+_$3}}\""
}

# ------------------------------------------------------------------
# Device helpers
# ------------------------------------------------------------------

battery() { gasgauge-info -c 2>/dev/null | tr -dc '0-9'; }
charging() { limit 5 lipc-get-prop com.lab126.powerd isCharging 2>/dev/null | tr -dc '0-9'; }
# On USB power: charging, or full (a full battery may stop reporting
# "charging" while still plugged in; unplugged at 100 % it's only until 99).
plugged() {
  [ "$(charging)" = 1 ] && return 0
  _pb=$(battery)
  [ "${_pb:-0}" -ge 100 ]
}
is_frame() { in_list "$SCREEN" "$FRAME_SCREENS"; }

paste_png() {  # $1 file, $2 x, $3 y
  "$EIPS" -g "$1" -x "$2" -y "$3" >/dev/null 2>&1
}

full_png() {
  "$EIPS" -f -g "$1" >/dev/null 2>&1
}

# Keep the Kindle UI from drawing over the dashboard. framework stays
# up (it owns the power button); lab126_gui can be relaunched after a
# wake, so this runs every loop.
take_screen() {
  lipc-set-prop com.lab126.powerd preventScreenSaver 1 >/dev/null 2>&1
  initctl stop lab126_gui >/dev/null 2>&1
  initctl stop webreader >/dev/null 2>&1
}

restore_ui() {
  echo 0 > "$RTC" 2>/dev/null
  [ -n "$RTC_BACKUP" ] && echo 0 > "$RTC_BACKUP" 2>/dev/null
  lipc-set-prop com.lab126.powerd preventScreenSaver 0 >/dev/null 2>&1
  if [ "$WIFI_WAS" != 0 ]; then
    lipc-set-prop com.lab126.wifid enable 1 >/dev/null 2>&1
  fi
  initctl start lab126_gui >/dev/null 2>&1
  rm -f "$PIDFILE"
}

# ------------------------------------------------------------------
# State and the day
# ------------------------------------------------------------------

load_state() {
  SCREEN=$DEFAULT_SCREEN
  CHECKIN_MINUTES=60
  LAST_OK=0
  # Older state files also carry SCHEDULE (before Phase 15); it is ignored.
  [ -f "$DIR/state.env" ] && . "$DIR/state.env"
  in_list "$SCREEN" "$SCREENS" || SCREEN=$DEFAULT_SCREEN
}

save_state() {
  printf 'SCREEN="%s"\nCHECKIN_MINUTES=%s\nLAST_OK=%s\n' "$SCREEN" "$CHECKIN_MINUTES" "$LAST_OK" > "$DIR/state.env"
}

# Sets SLOT_DAY (the Berlin date the screen's base is for: today) and
# NEXT_SWITCH (the next midnight, when the date and the cards turn over)
# for epoch $1.
resolve_day() {
  in_list "$SCREEN" "$SCREENS" || SCREEN=$DEFAULT_SCREEN
  SLOT_DAY=$(berlin "$1" %Y-%m-%d)
  NEXT_SWITCH=$(berlin_epoch "$(day_offset "$SLOT_DAY" 1)" 00:00)
}

# The downloaded base for screen $1 exists and is for day $2.
have_base() {
  [ -f "$DIR/screens/$1.png" ] && [ "$(cat "$DIR/screens/$1.day" 2>/dev/null)" = "$2" ]
}

base_image() {  # $1 screen, $2 day
  if have_base "$1" "$2"; then echo "$DIR/screens/$1.png"; else echo "$DIR/fallback/$1.png"; fi
}

# A check-in is due: today's base is missing, or (a screen with hourly
# cards) it is older than CHECKIN_MINUTES.
checkin_due() {  # $1 now
  [ -n "$HUB_URL" ] || return 1
  have_base "$SCREEN" "$SLOT_DAY" || return 0
  in_list "$SCREEN" "$HOURLY_SCREENS" && [ $(($1 - LAST_OK)) -ge $((CHECKIN_MINUTES * 60)) ] && return 0
  is_frame && [ $(($1 - LAST_OK)) -ge "$FRAME_POWER_CHECKIN_SECS" ] && plugged && return 0
  return 1
}

# ------------------------------------------------------------------
# Tempelhof box (prebuilt images)
# ------------------------------------------------------------------

# "<event-epoch> <background-key> <minutes-left, rounded up> <previous-event-epoch>
#  <gauge pair>" for epoch $1. The gauge pair is the previous event's time and
# the next one's ("1800-0700"): an event's time is the opening (open) or the
# closing (close) of the hours in its background key.
# The countdown shown with $1 minutes left, and (CD_WAKE) when it next
# changes, for the next event at epoch $2 (now: $3, default the clock).
cd_minutes() {
  if [ "$1" -gt "$CD_FINE" ]; then
    _cm=$(( ($1 + CD_STEP - 1) / CD_STEP * CD_STEP ))
    CD_WAKE=$(( $2 - (_cm - CD_STEP) * 60 ))
  else
    _cm=$1
    CD_WAKE=$(( ${3:-$(date +%s)} / 60 * 60 + 60 ))
  fi
}

tempelhof_lookup() {
  awk -v now="$1" '
    function at(kind, bg) { sub(/^[a-z]+_/, "", bg); return kind == "open" ? substr(bg, 1, 4) : substr(bg, 6, 4) }
    $1 > now { print $1, $3, int(($1 - now + 59) / 60), pe, at(pk, pb) "-" at($2, $3); found = 1; exit }
    { pe = $1; pk = $2; pb = $3 }
    END { if (!found) exit 1 }
  ' "$DIR/schedule.txt"
}

# Gauge step (0..GAUGE_STEPS) at epoch $1 between events $2 (previous) and $3 (next).
gauge_step() {
  _g=$(( ($1 - $2) * GAUGE_STEPS / ($3 - $2) ))
  [ "$_g" -lt 0 ] && _g=0
  [ "$_g" -gt "$GAUGE_STEPS" ] && _g=$GAUGE_STEPS
  echo "$_g"
}

# ------------------------------------------------------------------
# The photo frame (Phase 19)
# ------------------------------------------------------------------

# At check-in (Wi-Fi up): fetch the hub's photo list and download each
# photo's two pieces (frame/<id>-full.png, frame/<id>-half.png, already
# in this panel's format) that aren't here yet, at most FRAME_MAX_NEW;
# delete those of photos removed on the hub. Sets FRAME_NOTE for the log.
frame_sync() {
  mkdir -p "$DIR/frame"
  FRAME_NOTE=""
  if ! hub_get "/api/kindle/frame.txt" /tmp/dashboard-frame.txt; then
    FRAME_NOTE=", photo list failed"
    return 1
  fi
  if grep -qvE '^[a-z0-9]{8,32}$' /tmp/dashboard-frame.txt; then
    FRAME_NOTE=", unexpected photo list"
    return 1
  fi
  _fnew=0
  _ffail=0
  for _id in $(cat /tmp/dashboard-frame.txt); do
    for _p in full half; do
      [ -f "$DIR/frame/$_id-$_p.png" ] && continue
      [ "$_fnew" -ge "$FRAME_MAX_NEW" ] && continue
      if hub_get "/api/kindle/frame/$_id-$_p.png" "$DIR/frame/$_id-$_p.png.part"; then
        mv "$DIR/frame/$_id-$_p.png.part" "$DIR/frame/$_id-$_p.png"
        _fnew=$((_fnew + 1))
      else
        rm -f "$DIR/frame/$_id-$_p.png.part"
        _ffail=$((_ffail + 1))
      fi
    done
  done
  _fgone=0
  for _f in "$DIR"/frame/*.png; do
    [ -e "$_f" ] || continue
    _b=$(basename "$_f" .png)
    if ! grep -qx "${_b%-*}" /tmp/dashboard-frame.txt; then
      rm -f "$_f"
      _fgone=$((_fgone + 1))
    fi
  done
  _ffailed=""
  [ "$_ffail" -gt 0 ] && _ffailed=", failed $_ffail"
  FRAME_NOTE=", photos $(wc -l < /tmp/dashboard-frame.txt | tr -d ' ') (new pieces $_fnew$_ffailed, removed $_fgone)"
  return 0
}

# Show the next photo: one filling the screen, or (with two or more) two
# side by side, at random. Without any pieces yet, the base ("Noch keine
# Fotos") or the fallback. Sets WAKE_AT for the next one.
frame_draw() {  # $1 now
  _fids=$(ls "$DIR/frame" 2>/dev/null | sed -n 's/-half\.png$//p' | while read -r _i; do [ -f "$DIR/frame/$_i-full.png" ] && echo "$_i"; done)
  _fn=$(echo $_fids | wc -w | tr -d ' ')
  if plugged; then WAKE_AT=$(($1 + FRAME_POWER_SECS)); else WAKE_AT=$(($1 + FRAME_BATTERY_SECS)); fi
  if [ "$_fn" -eq 0 ]; then
    _base=$(base_image "$SCREEN" "$SLOT_DAY")
    if [ "$shown" != "$SCREEN:$_base" ]; then
      full_png "$_base"
      shown="$SCREEN:$_base"
      log "showing $SCREEN ($SLOT_DAY): no photos yet"
      sleep 2
    fi
    return
  fi
  frame_n=$((${frame_n:-0} + 1))
  # pair (0/1), then two different photos' positions in the list (1-based)
  set -- $(awk -v s="$(($1 % 1000003 + frame_n * 7919))" -v n="$_fn" 'BEGIN { srand(s); a = int(rand() * n) + 1; b = a; if (n > 1) { b = int(rand() * (n - 1)) + 1; if (b >= a) b++ } print (n > 1 && rand() < 0.5), a, b }')
  _fa=$(echo $_fids | awk -v k="$2" '{ print $k }')
  _fb=$(echo $_fids | awk -v k="$3" '{ print $k }')
  _flash=""
  [ $((frame_n % FRAME_FLASH_EVERY)) = 1 ] && _flash=-f
  if [ "$1" = 1 ]; then
    "$EIPS" -g "$DIR/frame/$_fa-half.png" -x "$FRAME_L_X" -y "$FRAME_L_Y" >/dev/null 2>&1
    "$EIPS" $_flash -g "$DIR/frame/$_fb-half.png" -x "$FRAME_R_X" -y "$FRAME_R_Y" >/dev/null 2>&1
    shown="$SCREEN:$_fa+$_fb"
  else
    "$EIPS" $_flash -g "$DIR/frame/$_fa-full.png" >/dev/null 2>&1
    shown="$SCREEN:$_fa"
  fi
  # Give the e-ink update time to finish before the CPU stops.
  sleep 1
}

# ------------------------------------------------------------------
# Hub check-in (Wi-Fi on only for its duration)
# ------------------------------------------------------------------

# A default route: cmState can say CONNECTED while the Kindle has no
# network at all (Matt's Paperwhite 3 failed 36 check-ins in a row with
# "No route to host", even at the hub's saved address; issue #3). Without
# /proc/net/route (local testing) it counts as up.
net_ok() {
  [ -r /proc/net/route ] || return 0
  awk '$2 == "00000000" { f = 1 } END { exit !f }' /proc/net/route
}

# Wi-Fi on, then wait up to $1 seconds for it to connect with a route.
wifi_try() {
  limit 10 lipc-set-prop com.lab126.wifid enable 1 >/dev/null 2>&1
  _n=0
  while [ $_n -lt "$1" ]; do
    [ "$(limit 5 lipc-get-prop com.lab126.wifid cmState 2>/dev/null)" = CONNECTED ] && net_ok && return 0
    sleep 1
    _n=$((_n + 1))
  done
  return 1
}

wifi_state() {
  _route=no
  net_ok && _route=yes
  echo "cmState=$(limit 5 lipc-get-prop com.lab126.wifid cmState 2>/dev/null || echo ?), route=$_route"
}

# Reset Wi-Fi: $1 wifid (restart the daemon) or radio (airplane mode on
# and off, which also resets the driver, then restart the daemon).
wifi_reset() {
  if [ "$1" = radio ]; then
    step "resetting the radio"
    limit 10 lipc-set-prop com.lab126.cmd wirelessEnable 0 >/dev/null 2>&1
    sleep 3
    limit 10 lipc-set-prop com.lab126.cmd wirelessEnable 1 >/dev/null 2>&1
  fi
  step "restarting wifid"
  limit 30 initctl restart wifid >/dev/null 2>&1 || { limit 30 initctl stop wifid >/dev/null 2>&1; limit 30 initctl start wifid >/dev/null 2>&1; }
  sleep 5
}

# Wi-Fi on and connected. After many suspend/resume cycles (the Feld wakes
# the Kindle every minute) wifid can wedge: enabled but never connecting,
# or "connected" with no route. So when it doesn't connect, restart wifid
# and try again, then reset the radio and try once more.
wifi_up() {
  wifi_try 45 && return 0
  log "Wi-Fi not connecting ($(wifi_state)): restarting wifid"
  wifi_reset wifid
  wifi_try 45 && return 0
  log "Wi-Fi still not connecting ($(wifi_state)): resetting the radio"
  wifi_reset radio
  wifi_try 45
}

wifi_down() {
  limit 10 lipc-set-prop com.lab126.wifid enable 0 >/dev/null 2>&1
}

# After a check-in: Wi-Fi off again, unless it was already on before
# (a manual `dashboard.sh checkin` over SSH must not cut the session).
wifi_restore() {
  [ "$_wifi_before" = 1 ] || wifi_down
}

# The hub's host name, and the file keeping its address from the last
# check-in that worked: when the home router's DNS fails (both Kindles
# failed every check-in for a night with "Resolving timed out"), curl
# retries once at that address (--resolve keeps the name for TLS).
HUB_HOST=${HUB_URL#*://}
HUB_HOST=${HUB_HOST%%/*}
HUB_IP_FILE=$DIR/hub.ip

hub_curl() {  # curl arguments (stdout is curl's)
  curl "$@" 2>/tmp/dashboard-curl.err
  _rc=$?
  cat /tmp/dashboard-curl.err >> "$LOG"
  [ "$_rc" = 0 ] && return 0
  if grep -qi resolv /tmp/dashboard-curl.err && [ -s "$HUB_IP_FILE" ]; then
    _ip=$(cat "$HUB_IP_FILE")
    log "DNS failed: retrying at $_ip, the hub's last address"
    curl --resolve "$HUB_HOST:443:$_ip" "$@" 2>>"$LOG"
    _rc=$?
  fi
  return $_rc
}

hub_get() {  # $1 path, $2 output file
  hub_curl -fsS -m 60 -H "Access-Token: $HUB_TOKEN" -H "ID: $HUB_MAC" -o "$2" "$HUB_URL$1"
}

# POST the check-in (query $1, the log tail as the body); prints the
# address the hub answered from. Returns curl's exit code.
hub_post() {
  hub_curl -fsS -m 40 -X POST -H "Access-Token: $HUB_TOKEN" -H "ID: $HUB_MAC" \
    --data-binary @/tmp/dashboard-log.txt -o /tmp/dashboard-reply.env -w '%{remote_ip}' \
    "$HUB_URL/api/kindle/checkin?$1"
}

# Returns 0 on success, 2 when the hub says to exit, 1 on failure.
checkin() {  # $1 reason
  if [ -z "$HUB_URL" ] || [ -z "$HUB_TOKEN" ]; then
    log "check-in skipped ($1): no hub.env"
    return 1
  fi
  paste_png "$DIR/img/updating.png" "$UPD_X" "$UPD_Y"
  _wifi_before=$(limit 5 lipc-get-prop com.lab126.wifid enable 2>/dev/null)
  step "check-in ($1): Wi-Fi"
  if ! wifi_up; then
    log "check-in failed ($1): Wi-Fi did not connect"
    wifi_restore
    return 1
  fi

  _bat=$(battery)
  tail -n 40 "$LOG" > /tmp/dashboard-log.txt 2>/dev/null
  _q="battery=$_bat&charging=$(charging)&screen=$SCREEN&version=$VERSION&reason=$1"
  step "check-in ($1): hub"
  _ip=$(hub_post "$_q")
  _rc=$?
  # Couldn't resolve, connect or get an answer (curl 6, 7, 28): the network
  # is down although Wi-Fi says connected. Reset the radio and try again.
  case $_rc in
    6|7|28)
      log "no network (curl $_rc; $(wifi_state)): resetting the radio and retrying"
      wifi_reset radio
      if wifi_try 45; then
        _ip=$(hub_post "$_q")
        _rc=$?
      fi
      ;;
  esac
  if [ "$_rc" != 0 ]; then
    log "check-in failed ($1): hub request failed"
    wifi_restore
    return 1
  fi
  # Remember where the hub answered, for when DNS fails (hub_curl).
  if echo "$_ip" | grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' && [ "$_ip" != "$(cat "$HUB_IP_FILE" 2>/dev/null)" ]; then
    echo "$_ip" > "$HUB_IP_FILE"
  fi
  # Only accept plain KEY="value" / KEY=number lines before sourcing.
  if grep -qvE '^[A-Z_]+=("[A-Za-z0-9 :._-]*"|[0-9]+)$' /tmp/dashboard-reply.env; then
    log "check-in failed ($1): unexpected reply"
    wifi_restore
    return 1
  fi
  UPDATE=""
  . /tmp/dashboard-reply.env
  pending_ok

  # With Wi-Fi off most of the time the Kindle never syncs its clock; use
  # the hub's time (accurate to about a second) when it is off by > 10 s.
  _now=$(date +%s)
  _drift=$((${SERVER_TIME:-$_now} - _now))
  if [ "$_drift" -gt 10 ] || [ "$_drift" -lt -10 ]; then
    if date -u -s "$(date -u -d "@$SERVER_TIME" '+%Y-%m-%d %H:%M:%S')" >/dev/null 2>&1; then
      log "clock corrected by ${_drift}s"
      _now=$(date +%s)
    fi
  fi

  # Download today's base of the screen (the reply may have changed it).
  resolve_day "$_now"
  mkdir -p "$DIR/screens"
  _got=""
  _failed=""
  if hub_get "/api/kindle/screen/$SCREEN.png?day=$SLOT_DAY&battery=$_bat" "$DIR/screens/$SCREEN.png.part"; then
    mv "$DIR/screens/$SCREEN.png.part" "$DIR/screens/$SCREEN.png"
    echo "$SLOT_DAY" > "$DIR/screens/$SCREEN.day"
    _got=" $SCREEN"
  else
    rm -f "$DIR/screens/$SCREEN.png.part"
    _failed=" $SCREEN"
  fi
  FRAME_NOTE=""
  is_frame && frame_sync
  UPDATE_READY=""
  [ -n "$UPDATE" ] && [ "$EXIT" != 1 ] && fetch_update
  wifi_restore

  have_base "$SCREEN" "$SLOT_DAY" && LAST_OK=$_now
  save_state
  log "check-in ($1): screen $SCREEN, every ${CHECKIN_MINUTES} min, got:${_got:- none}${_failed:+, failed:$_failed}$FRAME_NOTE, clock drift ${_drift}s, battery ${_bat}%"
  [ "$EXIT" = 1 ] && return 2
  [ -n "$UPDATE_READY" ] && return 3
  [ -z "$_failed" ] || return 1
  return 0
}

# ------------------------------------------------------------------
# Updates over the air
# ------------------------------------------------------------------

UPDATE_DIR=$DIR/update
PENDING=$DIR/update.pending   # "<new version> <previous version> <tries>" until it checks in
SKIP=$DIR/update.skip         # a version that failed here; not tried again

# During a check-in (Wi-Fi up): download version $UPDATE into UPDATE_DIR
# and check it. Sets UPDATE_READY when it can be applied.
fetch_update() {
  [ "$UPDATE" = "$VERSION" ] && return
  [ "$UPDATE" = "$(cat "$SKIP" 2>/dev/null)" ] && return
  step "update $UPDATE: download"
  rm -rf "$UPDATE_DIR"
  mkdir -p "$UPDATE_DIR"
  if ! hub_get /api/kindle/release/dashboard.sh "$UPDATE_DIR/dashboard.sh" || ! hub_get /api/kindle/release/layout.env "$UPDATE_DIR/layout.env"; then
    log "update $UPDATE: download failed (the next check-in tries again)"
    rm -rf "$UPDATE_DIR"
    return
  fi
  _why=$(update_problem)
  if [ -n "$_why" ]; then
    log "update $UPDATE failed: $_why; staying on $VERSION"
    echo "$UPDATE" > "$SKIP"
    rm -rf "$UPDATE_DIR"
    return
  fi
  UPDATE_READY=1
}

# Why the downloaded update can't be applied (nothing when it can).
update_problem() {
  sh -n "$UPDATE_DIR/dashboard.sh" 2>/dev/null || { echo "syntax error in the script"; return; }
  grep -qx "VERSION=$UPDATE" "$UPDATE_DIR/layout.env" || { echo "its layout.env is for another version"; return; }
  grep -qx "DEVICE_ID=$DEVICE_ID" "$UPDATE_DIR/layout.env" || { echo "its layout.env is for another Kindle"; return; }
  _a=$(sed -n 's/^ASSETS=//p' "$UPDATE_DIR/layout.env")
  if [ -z "$ASSETS" ] || [ "$_a" != "$ASSETS" ]; then
    echo "it needs other images (assets ${ASSETS:-?} here, $_a in the update): install it over USB or SSH"
    return
  fi
  _out=$(DASHBOARD_DIR=$DIR DASHBOARD_LAYOUT="$UPDATE_DIR/layout.env" limit 30 sh "$UPDATE_DIR/dashboard.sh" plan 2>&1)
  case $_out in
    "at "*) ;;
    *) echo "its plan mode failed: $(echo "$_out" | head -n 1)" ;;
  esac
}

# Swap in the checked update, keeping the current pair, and restart into it.
apply_update() {
  log "updating $VERSION → $UPDATE"
  mv -f "$DIR/bin/dashboard.sh" "$DIR/bin/dashboard.sh.prev"   # mv, not cp: this shell still reads the old file
  cp -f "$DIR/layout.env" "$DIR/layout.env.prev"
  mv -f "$UPDATE_DIR/dashboard.sh" "$DIR/bin/dashboard.sh"
  chmod +x "$DIR/bin/dashboard.sh"
  mv -f "$UPDATE_DIR/layout.env" "$DIR/layout.env"
  rm -rf "$UPDATE_DIR"
  echo "$UPDATE $VERSION 0" > "$PENDING"
  restart
}

restart() {
  rm -f "$PIDFILE" "$STEP"
  DASHBOARD_WIFI_WAS=$WIFI_WAS exec sh "$DIR/bin/dashboard.sh" start
}

# A new version's start or failed check-in ($1, for the log): after 4
# (a start and 3 failed check-ins) without a good one, roll back.
pending_tick() {
  [ -f "$PENDING" ] || return 0
  read -r _pv _pp _pn < "$PENDING"
  if [ "$_pv" != "$VERSION" ]; then
    rm -f "$PENDING"
    return 0
  fi
  _pn=$((${_pn:-0} + 1))
  if [ "$_pn" -ge 4 ]; then
    log "update $VERSION failed: no good check-in after $_pn tries (last: $1); rolling back to $_pp"
    echo "$VERSION" > "$SKIP"
    rm -f "$PENDING"
    if [ -f "$DIR/bin/dashboard.sh.prev" ] && [ -f "$DIR/layout.env.prev" ]; then
      mv -f "$DIR/bin/dashboard.sh.prev" "$DIR/bin/dashboard.sh"
      mv -f "$DIR/layout.env.prev" "$DIR/layout.env"
      restart
    fi
    log "no previous version kept: staying on $VERSION"
    return 0
  fi
  echo "$_pv $_pp $_pn" > "$PENDING"
}

# A good check-in: the new version works.
pending_ok() {
  [ -f "$PENDING" ] || return 0
  log "update to $VERSION confirmed by a check-in"
  rm -f "$PENDING"
}

# Set the wake alarm $1 seconds from now and read it back: if it didn't
# take, set it again and log that. The backup alarm goes BACKUP_SECS later.
set_alarm() {
  echo 0 > "$RTC"
  echo "+$1" > "$RTC"
  if [ -z "$(cat "$RTC" 2>/dev/null)" ]; then
    echo 0 > "$RTC"
    echo "+$1" > "$RTC"
    log "alarm didn't set; again: $(cat "$RTC" 2>/dev/null || echo still empty)"
  fi
  if [ -n "$RTC_BACKUP" ]; then
    echo 0 > "$RTC_BACKUP" 2>/dev/null
    echo "+$(($1 + BACKUP_SECS))" > "$RTC_BACKUP" 2>/dev/null
  fi
}

# ------------------------------------------------------------------
# Drawing
# ------------------------------------------------------------------

# Draw the current screen. Sets WAKE_AT to the next countdown change when a
# Tempelhof box is showing. Uses and updates $shown and $since_full.
draw_screen() {  # $1 now
  _base=$(base_image "$SCREEN" "$SLOT_DAY")
  _dev=$(var DEVICE "$SCREEN")
  WAKE_AT=""
  if [ -z "$_dev" ]; then
    if [ "$shown" != "$SCREEN:$_base" ]; then
      full_png "$_base"
      shown="$SCREEN:$_base"
      log "showing $SCREEN ($SLOT_DAY) from $(basename "$(dirname "$_base")")"
      sleep 2
    fi
    return
  fi

  # Tempelhof box: a panel per state, the countdown (cd_minutes).
  _variant=${_dev#*:}
  _now=$1
  set -- $(tempelhof_lookup "$1")
  if [ $# -ne 5 ]; then
    log "Tempelhof schedule exhausted: rebuild and reinstall (npm run kindle:build)"
    return
  fi
  _full=0
  if [ "$shown" != "$SCREEN:$_base:$2" ] || [ "$since_full" -ge "$FULL_EVERY" ]; then
    full_png "$_base"
    paste_png "$DIR/tempelhof/$_variant/panel/$2.png" "$(var TP "$SCREEN" X)" "$(var TP "$SCREEN" Y)"
    shown="$SCREEN:$_base:$2"
    shown_gauge=""
    since_full=0
    _full=1
  fi
  # The gauge (short tiles only; its place differs per state): pasted when its step changes.
  _gst=${2%%_*}
  if [ -n "$(var GG "$SCREEN" "${_gst}_X")" ]; then
    _gs=$(gauge_step "$_now" "$4" "$1")
    if [ "$shown_gauge" != "$5:$_gs" ]; then
      paste_png "$DIR/tempelhof/$_variant/gauge/$_gst/$5/$_gs.png" "$(var GG "$SCREEN" "${_gst}_X")" "$(var GG "$SCREEN" "${_gst}_Y")"
      shown_gauge="$5:$_gs"
    fi
  fi
  # The countdown follows the state's sentence: its own set and position per state.
  _st=${2%%_*}
  cd_minutes "$3" "$1"
  paste_png "$DIR/tempelhof/$_variant/cd/$_st/$_cm.png" "$(var CD "$SCREEN" "${_st}_X")" "$(var CD "$SCREEN" "${_st}_Y")"
  since_full=$((since_full + 1))
  # Give the e-ink update time to finish before the CPU stops.
  if [ "$_full" = 1 ]; then sleep 2; else sleep 1; fi
  WAKE_AT=$CD_WAKE
}

# ------------------------------------------------------------------
# Main loop
# ------------------------------------------------------------------

run() {
  test_minutes=${1:-0}

  if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    log "already running (pid $(cat "$PIDFILE"))"
    exit 0
  fi
  echo $$ > "$PIDFILE"

  # Rotate the log before it grows large (it lives on the FAT user partition).
  if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 200000 ]; then
    mv "$LOG" "$LOG.1"
  fi
  log "start: version=$VERSION test_minutes=$test_minutes battery=$(battery)% rtc=$RTC"
  [ -f "$STEP" ] && log "previous run did not exit cleanly; its last step: $(cat "$STEP")"

  # Let the scriptlet launcher hand the screen back to the library first.
  sleep 4

  WIFI_WAS=${DASHBOARD_WIFI_WAS:-$(lipc-get-prop com.lab126.wifid enable 2>/dev/null)}
  wifi_down
  take_screen
  sleep 3

  trap 'log "stopped by signal"; restore_ui; rm -f "$STEP"; exit 0' TERM INT HUP

  load_state
  pending_tick "start"
  started=$(date +%s)
  shown=""
  since_full=$FULL_EVERY
  last_battery_log=0
  last_attempt=0

  while :; do
    now=$(date +%s)
    if [ "$test_minutes" -gt 0 ] && [ $((now - started)) -ge $((test_minutes * 60)) ]; then
      log "test run finished after $test_minutes min"
      break
    fi

    resolve_day "$now"
    if checkin_due "$now" && [ $((now - last_attempt)) -ge "$RETRY_SECS" ]; then
      last_attempt=$now
      checkin scheduled
      case $? in
        2) log "hub asked to exit"; break ;;
        3) apply_update ;;
        1) pending_tick "a scheduled check-in" ;;
      esac
      shown=""
      now=$(date +%s)
      resolve_day "$now"
    fi

    take_screen
    if is_frame; then frame_draw "$now"; else draw_screen "$now"; fi

    # Next wake: midnight (a new day's base), the next minute (Tempelhof),
    # or the next check-in (on the interval, or retrying a missing base).
    wake=$NEXT_SWITCH
    [ -n "$WAKE_AT" ] && [ "$WAKE_AT" -lt "$wake" ] && wake=$WAKE_AT
    if [ -n "$HUB_URL" ]; then
      due=""
      if ! have_base "$SCREEN" "$SLOT_DAY"; then
        due=$((last_attempt + RETRY_SECS))
      elif in_list "$SCREEN" "$HOURLY_SCREENS"; then
        due=$((LAST_OK + CHECKIN_MINUTES * 60))
        # After a failed attempt, wait out the retry delay first.
        [ "$last_attempt" -gt "$LAST_OK" ] && [ "$due" -lt $((last_attempt + RETRY_SECS)) ] && due=$((last_attempt + RETRY_SECS))
      fi
      [ -n "$due" ] && [ "$due" -lt "$wake" ] && wake=$due
    fi

    if [ $((now - last_battery_log)) -ge 3600 ]; then
      log "battery $(battery)% (screen $SCREEN)"
      last_battery_log=$now
    fi

    now=$(date +%s)
    secs=$((wake - now))
    [ "$secs" -lt 1 ] && secs=1
    # The photo frame on power: stay awake between photos (no suspend; no
    # step file either, which would write the user partition every 5 s).
    if is_frame && [ "$secs" -le "$FRAME_POWER_SECS" ] && plugged; then
      sleep "$secs"
      continue
    fi
    set_alarm "$secs"
    step "suspend for ${secs}s (alarm $(cat "$RTC" 2>/dev/null), backup $(cat "$RTC_BACKUP" 2>/dev/null))"
    echo mem > /sys/power/state 2>/dev/null
    rc=$?
    # A wake long after the alarm means it was missed (the power button
    # woke us instead): log it, it's how an overnight hang would show.
    late=$(($(date +%s) - now - secs))
    [ "$late" -gt 300 ] && log "woke ${late}s after the alarm (${secs}s)"
    # The backup alarm fires BACKUP_SECS after the main one: waking that
    # late means the main one didn't (and its wakealarm may still be set).
    if [ -n "$RTC_BACKUP" ]; then
      if [ "$late" -ge $((BACKUP_SECS - 10)) ] && [ "$late" -le 300 ] && [ -z "$(cat "$RTC_BACKUP" 2>/dev/null)" ]; then
        log "woke on the backup alarm (${late}s late): the main alarm was missed"
        echo 0 > "$RTC"
      fi
      echo 0 > "$RTC_BACKUP" 2>/dev/null
    fi
    step "awake"
    if [ "$rc" -ne 0 ]; then
      log "suspend failed (rc=$rc): staying awake for ${secs}s"
      sleep "$secs"
      continue
    fi

    # The alarm clears itself when it fires. Still pending means something
    # else woke us: USB (charging) → exit, otherwise the power button →
    # check in now and redraw.
    if [ -n "$(cat "$RTC" 2>/dev/null)" ]; then
      # The photo frame keeps running when plugged in: a photo every 5 s.
      if is_frame && [ "$(charging)" = 1 ]; then
        log "plugged in: a photo every ${FRAME_POWER_SECS}s"
        continue
      fi
      if [ "$(charging)" = 1 ]; then
        log "woke early with USB connected: exiting"
        break
      fi
      log "woke early (power button): checking in"
      last_attempt=$(date +%s)
      checkin button
      case $? in
        2) log "hub asked to exit"; break ;;
        3) apply_update ;;
        1) pending_tick "a button check-in" ;;
      esac
      shown=""
    fi
  done

  restore_ui
  rm -f "$STEP"
  log "exit: battery=$(battery)%"
}

case "$1" in
  start)
    run "${2:-0}"
    ;;
  checkin)
    load_state
    resolve_day "$(date +%s)"
    checkin manual
    echo "check-in returned $?; see $LOG"
    ;;
  once|plan)
    mode=$1   # kept: the Tempelhof lookup below overwrites $1 with `set --`
    at=${2:-$(date +%s)}
    load_state
    resolve_day "$at"
    _dev=$(var DEVICE "$SCREEN")
    due="no"
    checkin_due "$at" && due="yes"
    echo "at $(berlin "$at" '%a %Y-%m-%d %H:%M') Berlin: screen $SCREEN (day $SLOT_DAY), new day $(berlin "$NEXT_SWITCH" '%a %H:%M'), check-in due: $due"
    echo "  base: $(base_image "$SCREEN" "$SLOT_DAY")"
    if [ -n "$_dev" ]; then
      set -- $(tempelhof_lookup "$at")
      _gauge=""
      [ -n "$(var GG "$SCREEN" "${2%%_*}_X")" ] && _gauge=", gauge ${2%%_*}/$5 step $(gauge_step "$at" "$4" "$1")/$GAUGE_STEPS"
      echo "  tempelhof (${_dev#*:}): panel $2, countdown $3 min (shown: $(cd_minutes "$3" "$1" "$at"; echo "$_cm min, next at $(berlin "$CD_WAKE" %H:%M:%S)"))$_gauge, at TP $(var TP "$SCREEN" X),$(var TP "$SCREEN" Y)"
    fi
    if is_frame; then
      echo "  photo frame: $(ls "$DIR/frame" 2>/dev/null | grep -c -- '-half\.png$') photos here, plugged in: $(plugged && echo yes || echo no)"
    fi
    if [ "$mode" = once ]; then
      shown=""
      since_full=$FULL_EVERY
      if is_frame; then frame_draw "$at"; echo "  drew $shown"; else draw_screen "$at"; fi
    fi
    ;;
  *)
    echo "usage: $0 start [TEST_MINUTES] | once [EPOCH] | plan [EPOCH] | checkin" >&2
    exit 2
    ;;
esac
