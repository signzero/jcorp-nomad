#!/bin/bash
# Prepare films and episodes for the car server.
#
#   ./backseat-encode.sh encode  OUT_DIR film.mkv [more files...]   slow: makes OUT_DIR/film.mp4
#   ./backseat-encode.sh package OUT_DIR film.mp4 [more files...]   fast: makes the streaming pair
#
# encode gives a normal MP4 that plays on the server's current pages.
# package copies it, without re-encoding, into film.mp4 + film.m3u8 cut into 2-second
# pieces. Only use those once the server's pages know to open the .m3u8.
#
# HW=1 uses the Mac's hardware encoder: much faster, lower quality at the same size.
# Existing results are skipped, so a stopped batch can be started again.
set -u
VBR=${VBR:-1600}   # average video kbit/s; peaks are held to 1.5x

die() { echo "error: $*" >&2; exit 1; }

encode() {
  local in=$1 out=$2 tmp="$2.part.mp4" work trc
  trc=$(ffprobe -v error -select_streams v:0 -show_entries stream=color_transfer -of csv=p=0 "$in" | head -1)
  case $trc in
    smpte2084*|arib-std-b67*) echo "skipped, HDR source needs colour conversion first: $in" >&2; return 1 ;;
  esac
  local common=(-map 0:v:0 -map_metadata -1 -map_chapters -1 -sn -dn
    -vf "yadif=deint=interlaced,scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,format=yuv420p"
    -fpsmax 30 -b:v "${VBR}k" -maxrate "$((VBR * 3 / 2))k" -bufsize "$((VBR * 3))k"
    -profile:v high -force_key_frames "expr:gte(t,n_forced*2)")
  local finish=(-map 0:a:0? -c:a aac -b:a 128k -ac 2 -ar 48000 -chunk_duration 1000000 -movflags +faststart)
  if [ "${HW:-0}" = 1 ]; then
    ffmpeg -nostdin -v error -stats -y -i "$in" "${common[@]}" -c:v h264_videotoolbox "${finish[@]}" "$tmp"
  else
    work=$(mktemp -d) || return 1
    local x264=(-c:v libx264 -preset medium -g 60 -sc_threshold 0 -passlogfile "$work/pass")
    ffmpeg -nostdin -v error -stats -y -i "$in" "${common[@]}" "${x264[@]}" -pass 1 -an -f null /dev/null &&
      ffmpeg -nostdin -v error -stats -y -i "$in" "${common[@]}" "${x264[@]}" -pass 2 "${finish[@]}" "$tmp"
    local rc=$?
    rm -rf "$work"
    [ $rc = 0 ]
  fi && mv "$tmp" "$out" || { rm -f "$tmp"; return 1; }
}

package() {
  local in=$1 out=$2 base work
  base=$(basename "$out" .mp4)
  work=$(mktemp -d "$(dirname "$out")/.package.XXXXXX") || return 1
  # a plain name inside, so spaces and % in titles can't upset ffmpeg; renamed below
  ffmpeg -nostdin -v error -y -i "$in" -map 0 -c copy -f hls -hls_time 2 -hls_playlist_type vod \
    -hls_segment_type fmp4 -hls_flags single_file+independent_segments \
    -hls_segment_filename "$work/film.mp4" "$work/film.m3u8" || { rm -rf "$work"; return 1; }
  local url
  url=$(printf %s "$base" | LC_ALL=C perl -pe 's/([^A-Za-z0-9_.~-])/sprintf("%%%02X",ord($1))/ge')
  URL="$url.mp4" perl -pe 's/^film\.mp4$/$ENV{URL}/; s/URI="film\.mp4"/URI="$ENV{URL}"/' \
    "$work/film.m3u8" > "$work/done.m3u8" &&
    mv "$work/film.mp4" "$out" && mv "$work/done.m3u8" "${out%.mp4}.m3u8"
  local rc=$?
  rm -rf "$work"
  return $rc
}

[ $# -ge 3 ] || { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null || die "ffmpeg is not installed"
mode=$1 dir=$2; shift 2
case $mode in encode|package) ;; *) die "first word must be encode or package" ;; esac
mkdir -p "$dir" || exit 1
bad=0
for f in "$@"; do
  name=$(basename "$f"); out="$dir/${name%.*}.mp4"
  [ -f "$f" ] || { echo "missing: $f" >&2; bad=$((bad + 1)); continue; }
  [ "$f" -ef "$out" ] && die "output folder must differ from the source folder"
  if [ "$mode" = encode ] && [ -s "$out" ]; then echo "already done: $out"; continue; fi
  if [ "$mode" = package ] && [ -s "${out%.mp4}.m3u8" ]; then echo "already done: $out"; continue; fi
  echo "$mode: $name"
  "$mode" "$f" "$out" || { echo "FAILED: $f" >&2; bad=$((bad + 1)); }
done
[ $bad = 0 ] || die "$bad file(s) did not finish"
