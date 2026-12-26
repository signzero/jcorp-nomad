#!/bin/bash
# Prepare films and episodes for the car server.
#
#   ./backseat-encode.sh encode  OUT_DIR film.mkv [more files...]   slow: makes OUT_DIR/film.mp4
#   ./backseat-encode.sh package OUT_DIR film.mp4 [more files...]   fast: makes the streaming set
#
# encode gives a normal MP4 that plays on the server's current pages.
# package copies it, without re-encoding, into film.mp4 cut into 2-second pieces, with
# film.pieces.m3u8 listing them and film.m3u8 on top. Pages open film.m3u8: without that
# top file, which states the bitrate and codecs, an iPhone on a slow link drops every
# piece. Only use these once the server's pages know to open the .m3u8.
#
# HW=1 uses the Mac's hardware encoder: much faster, lower quality at the same size.
# Existing results are skipped, so a stopped batch can be started again.
set -u
VBR=${VBR:-1600}   # average video kbit/s; peaks are held to 1.5x over about a second

die() { echo "error: $*" >&2; exit 1; }

encode() {
  local in=$1 out=$2 tmp="$2.part.mp4" work trc
  trc=$(ffprobe -v error -select_streams v:0 -show_entries stream=color_transfer -of csv=p=0 "$in" | head -1)
  case $trc in
    smpte2084*|arib-std-b67*) echo "skipped, HDR source needs colour conversion first: $in" >&2; return 1 ;;
  esac
  local common=(-map 0:v:0 -map_metadata -1 -map_chapters -1 -sn -dn
    -vf "yadif=deint=interlaced,scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,format=yuv420p"
    -fpsmax 30 -b:v "${VBR}k" -maxrate "$((VBR * 3 / 2))k" -bufsize "$((VBR * 3 / 2))k"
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

# the film's average and fastest piece in bits per second, from the piece list
rates() {
  awk -F'[:,@]' '/^#EXTINF/ {d=$2}
    /^#EXT-X-BYTERANGE/ {bits=$2*8; all+=bits; time+=d; if (d>=0.5 && bits/d>peak) peak=bits/d}
    END {if (!time) exit 1; avg=all/time; if (peak<avg) peak=avg; printf "%d %d\n", avg, peak}' "$1"
}

top_playlist() {
  local film=$1 pieces=$2 link=$3 avg peak profile level width height fps codecs
  read -r avg peak < <(rates "$pieces")
  [ -n "${peak:-}" ] || { echo "no pieces found in the playlist" >&2; return 1; }
  field() { ffprobe -v error -select_streams "$1" -show_entries "stream=$2" -of default=nw=1:nk=1 "$film" | head -1; }
  [ "$(field v:0 codec_name)" = h264 ] || { echo "package only knows H.264 so far" >&2; return 1; }
  case $(field v:0 profile) in
    High) profile=6400 ;; Main) profile=4D40 ;; 'Constrained Baseline') profile=42C0 ;;
    *) echo "unexpected H.264 profile" >&2; return 1 ;;
  esac
  level=$(field v:0 level) width=$(field v:0 width) height=$(field v:0 height)
  fps=$(field v:0 avg_frame_rate | awk -F/ '{printf "%.3f", $1/($2?$2:1)}')
  codecs="avc1.$profile$(printf %02X "$level")"
  case $(field a:0 codec_name) in
    aac) codecs="$codecs,mp4a.40.2" ;;
    '') ;;
    *) echo "package expects AAC sound" >&2; return 1 ;;
  esac
  printf '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n'
  printf '#EXT-X-STREAM-INF:BANDWIDTH=%s,AVERAGE-BANDWIDTH=%s,CODECS="%s",RESOLUTION=%sx%s,FRAME-RATE=%s\n%s\n' \
    "$peak" "$avg" "$codecs" "$width" "$height" "$fps" "$link"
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
    "$work/film.m3u8" > "$work/pieces.m3u8" || { rm -rf "$work"; return 1; }
  top_playlist "$work/film.mp4" "$work/pieces.m3u8" "$url.pieces.m3u8" > "$work/top.m3u8" &&
    mv "$work/film.mp4" "$out" && mv "$work/pieces.m3u8" "${out%.mp4}.pieces.m3u8" &&
    mv "$work/top.m3u8" "${out%.mp4}.m3u8"      # last, so a finished set always has it
  local rc=$?
  rm -rf "$work"
  return $rc
}

[ $# -ge 3 ] || { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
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
