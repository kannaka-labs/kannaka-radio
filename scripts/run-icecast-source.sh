#!/bin/bash
# ADR-0004 Phase 1 — ffmpeg-driven Icecast source on /preview.
# Loops the One More Life album indefinitely, encoding to MP3 128kbps,
# pushing to localhost:8000/preview. Runs under systemd (auto-restart on crash).
set -u
MUSIC=/home/opc/kannaka-radio/music
# No default password: fail closed with a clear line when it is not set.
: "${ICECAST_SOURCE_PASSWORD:?ICECAST_SOURCE_PASSWORD must be set to the Icecast source-password}"
ICECAST_URL="icecast://source@127.0.0.1:8000/preview"
PLAYLIST=/tmp/kannaka-preview.m3u8
# Build a concat-format playlist over the One More Life v2 files.
{
  echo "ffconcat version 1.0"
  for f in "$MUSIC"/*" v2.mp3"; do
    [ -f "$f" ] && printf 'file %q\n' "$f"
  done
  for f in "$MUSIC/Was Ist Das_.mp3" "$MUSIC/Control Room Constellation.mp3" "$MUSIC/Agentic Engineering Anthem.mp3"; do
    [ -f "$f" ] && printf 'file %q\n' "$f"
  done
} > $PLAYLIST
echo "[icecast-source] playlist:"; cat $PLAYLIST
# The password goes to ffmpeg by a pipe: a command line can be read by every program on the machine.
exec ffmpeg -hide_banner -re -f concat -safe 0 -stream_loop -1 -i $PLAYLIST   -c:a libmp3lame -b:a 128k -ar 44100 -ac 2   -content_type audio/mpeg   -ice_name "Kannaka Radio Preview"   -ice_description "ADR-0004 Phase 1 parallel mount"   -ice_genre "experimental"   -fpre <(printf 'password=%s\n' "$ICECAST_SOURCE_PASSWORD")   -f mp3   "$ICECAST_URL"
