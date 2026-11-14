#!/bin/sh
# Geyser with automatic updates.
#
# Every start: install the newest Geyser build (sha256 checked against GeyserMC's API) into the
# volume, falling back to the last good one, then to the build baked into the image. While it runs,
# a watcher checks for a newer build every UPDATE_HOURS. When one is ready and no Bedrock
# player is connected, Geyser is restarted onto it. Set AUTO_UPDATE=false to pin the baked build.
set -eu

API=https://download.geysermc.org/v2/projects/geyser/versions/latest/builds/latest
BIN=/geyser/bin
BAKED=/opt/geyser/Geyser-Standalone.jar
CHECK_SECONDS=$(( ${UPDATE_HOURS:-6} * 3600 ))
mkdir -p "$BIN" /geyser/native /geyser/tmp

log() { echo "[worldsmith] $*" >&2; }

# Prints "<version>-b<build> <sha256>" for the newest build, or nothing.
latest() {
  wget -qO- -T 20 "$API" 2>/dev/null | jq -r '"\(.version)-b\(.build) \(.downloads.standalone.sha256)"' 2>/dev/null | grep -E '^[0-9.]+-b[0-9]+ [0-9a-f]{64}$' || true
}

# Downloads and verifies a build into $BIN (no-op if it is already there). Returns non-zero on failure.
fetch() {
  id=$1 sha=$2
  [ -f "$BIN/geyser-$id.jar" ] && return 0
  ver=${id%-b*} build=${id##*-b}
  url="https://download.geysermc.org/v2/projects/geyser/versions/$ver/builds/$build/downloads/standalone"
  wget -qO "$BIN/.download" -T 120 "$url" || { rm -f "$BIN/.download"; return 1; }
  if ! echo "$sha  $BIN/.download" | sha256sum -c - >/dev/null 2>&1; then
    log "Geyser $id failed its hash check; not using it"
    rm -f "$BIN/.download"
    return 1
  fi
  mv "$BIN/.download" "$BIN/geyser-$id.jar"
}

# Picks the jar to run and prints its path; old downloaded builds are cleaned up.
choose_jar() {
  if [ "${AUTO_UPDATE:-true}" = true ]; then
    set -- $(latest)
    if [ $# -eq 2 ] && fetch "$1" "$2"; then echo "$1" > "$BIN/current"; fi
  fi
  cur=$(cat "$BIN/current" 2>/dev/null || true)
  if [ "${AUTO_UPDATE:-true}" = true ] && [ -n "$cur" ] && [ -f "$BIN/geyser-$cur.jar" ]; then
    for j in "$BIN"/geyser-*.jar; do [ "$j" = "$BIN/geyser-$cur.jar" ] || rm -f "$j"; done
    echo "$BIN/geyser-$cur.jar"
  else
    echo "$BAKED"
  fi
}

# Bedrock players connected right now = Geyser's TCP links to the gatekeeper (127.0.0.1:25565 = 0100007F:63DD).
# Geyser shares the gatekeeper's network namespace, so /proc/net/tcp* shows them.
bedrock_players() {
  cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$3 ~ /0100007F:63DD$/ && $4 == "01"' | wc -l
}

# Runs in the background: when a newer verified build is downloaded, waits for an empty server, then stops Geyser.
watch_updates() {
  running=$1
  while sleep "$CHECK_SECONDS"; do
    set -- $(latest)
    [ $# -eq 2 ] && [ "$1" != "$running" ] || continue
    fetch "$1" "$2" || continue
    echo "$1" > "$BIN/current"
    log "Geyser $1 is ready; switching once no Bedrock player is online"
    while [ "$(bedrock_players)" -gt 0 ]; do sleep 300; done
    touch "$BIN/.restart"
    kill -TERM "$JAVA_PID" 2>/dev/null || true
    return
  done
}

# Fresh config every start (the template is the source of truth) + the shared Floodgate key.
cp /opt/geyser/config.yml /geyser/config.yml
# WorldSmith custom content (lucky block textures for Bedrock), also from the image every start.
mkdir -p /geyser/packs /geyser/custom_mappings
rm -f /geyser/packs/worldsmith.mcpack /geyser/custom_mappings/worldsmith_*.json
cp /opt/geyser/packs/worldsmith.mcpack /geyser/packs/
cp /opt/geyser/custom_mappings/worldsmith_*.json /geyser/custom_mappings/
if [ -z "${FLOODGATE_KEY_B64:-}" ]; then
  echo "FLOODGATE_KEY_B64 is not set; Bedrock players can't be authenticated" >&2
  exit 1
fi
umask 077
echo "$FLOODGATE_KEY_B64" | base64 -d > /geyser/key.pem
if [ -n "${NXS_TOKEN:-}" ]; then
  printf '%s' "$NXS_TOKEN" > /geyser/nxs-token
else
  # No playit NetherNet tunnel yet: older Bedrock clients still join over RakNet; 26.60+ can't.
  log "GEYSER_NXS_TOKEN (deploy/.env) is not set; Bedrock 26.60+ players can't join until the playit NetherNet tunnel token is added"
  rm -f /geyser/nxs-token
  sed -i -e 's/^    mode: nxs$/    mode: builtin/' -e 's/^    stun-discovery: false$/    stun-discovery: true/' /geyser/config.yml
fi
umask 022

JAVA_PID=
WATCH_PID=
trap 'rm -f "$BIN/.restart"; [ -n "$JAVA_PID" ] && kill -TERM "$JAVA_PID" 2>/dev/null' TERM INT

while :; do
  rm -f "$BIN/.restart"
  jar=$(choose_jar)
  running=$(cat "$BIN/current" 2>/dev/null || echo baked)
  [ "$jar" = "$BAKED" ] && running=baked
  log "starting Geyser from $jar"
  # Netty and NetherNet (libdatachannel) unpack native libraries; /tmp is a noexec tmpfs in this
  # hardened container, so they go in the volume instead.
  rm -rf /geyser/tmp/*
  java -Xmx"${MEMORY:-512M}" -Djava.io.tmpdir=/geyser/tmp -Dio.netty.native.workdir=/geyser/native -jar "$jar" --nogui &
  JAVA_PID=$!
  if [ "${AUTO_UPDATE:-true}" = true ]; then
    watch_updates "$running" &
    WATCH_PID=$!
  fi
  code=0
  wait "$JAVA_PID" || code=$?
  # `wait` returns early when a trapped signal arrives; wait again for Java to finish shutting down.
  while kill -0 "$JAVA_PID" 2>/dev/null; do wait "$JAVA_PID" || code=$?; done
  [ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null || true
  if [ -f "$BIN/.restart" ]; then
    log "restarting Geyser onto the new build"
    continue
  fi
  exit "$code"
done
