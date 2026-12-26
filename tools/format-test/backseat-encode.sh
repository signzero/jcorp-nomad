#!/bin/bash
# Prepare films and episodes for the car server.
#
#   ./backseat-encode.sh encode  OUT_DIR film.mkv [more files...]   slow: makes OUT_DIR/film.mp4
#   ./backseat-encode.sh package OUT_DIR film.mp4 [more files...]   fast: makes the streaming set
#   ./backseat-encode.sh status  OUT_DIR                            what is in there, and its size
#
# encode gives a normal MP4 that plays on the server's current pages.
# package copies it, without re-encoding, into film.mp4 cut into 2-second pieces, with
# film.pieces.m3u8 listing them and film.m3u8 on top. Pages open film.m3u8: without that
# top file, which states the bitrate and codecs, an iPhone on a slow link drops every
# piece. Only use these once the server's pages know to open the .m3u8.
#
# Films are H.265, which plays on Apple devices from 2017 on. CODEC=h264 makes files that
# play on everything, about a third bigger for the same picture.
# H.265 is one pass of x265 superfast: on a test clip as good as two passes of H.264 at 1600k,
# as quick, and a sixth smaller. PRESET and PASSES=2 change that; slower presets scored lower.
# Two of these at once get through a little more film an hour on an Apple Silicon Mac.
# HW=1 uses the Mac's hardware encoder: six times faster, but fast scenes go blocky and key
# frames come more often than asked. Not for films people will watch.
# Existing results are skipped, so a stopped batch can be started again.
#
# Subtitles: encode saves English ones as film.en.vtt, from film.en.srt or film.srt beside
# the source, else from the source itself. Package adds film.en.vtt (or .srt) to the set,
# also to one that is already there. Subtitles stored as pictures can't be used.
# Sound: the English track, else the default one; AUDIO_LANG=jpn prefers another language.
# HDR films are turned into normal colour when this ffmpeg has the zscale filter.
set -u
CODEC=${CODEC:-h265}
case $CODEC in
  h265) VBR=${VBR:-1220} PRESET=${PRESET:-superfast} PASSES=${PASSES:-1} ;;   # average video kbit/s; peaks are held to 1.5x over about a second
  h264) VBR=${VBR:-1600} PRESET=${PRESET:-medium} PASSES=${PASSES:-2} ;;
  *) echo "error: CODEC must be h265 or h264" >&2; exit 1 ;;
esac

die() { echo "error: $*" >&2; exit 1; }

# one line for each sound (a) or subtitle (s) track: rank, number, format, channels, name.
# The lowest rank is the one to use; 9 means don't.
tracks() {
  ffprobe -v error -select_streams "$2" -of compact=p=0 -show_entries \
    stream=index,codec_name,channels:stream_disposition=default,forced,hearing_impaired,visual_impaired,comment:stream_tags=language,title "$1" |
  KIND=$2 WANT=${AUDIO_LANG:-eng} perl -ne 'chomp; next unless /^index=/;
    my %t = map { my ($k, $v) = split /=/, $_, 2; $k =~ s/^(tag|disposition)://; (lc $k, $v // "") } split /(?<!\\)\|/;
    my ($lang, $title, $rank) = (lc($t{language} // ""), $t{title} // "");
    $lang = "" if $lang eq "und";
    my $side = $t{comment} || $title =~ /comment|descri/i;
    if ($ENV{KIND} eq "a") {
      my $hit = $lang eq lc $ENV{WANT} || ($ENV{WANT} eq "eng" && $lang =~ /^en/);
      $rank = $side || $t{visual_impaired} ? 8 : $hit ? ($t{default} ? 0 : 1) : $t{default} ? 2 : 3;
    } else {
      my $english = $lang =~ /^en/;
      my $forced = $t{forced} || $title =~ /forced|signs/i;
      my $deaf = $t{hearing_impaired} || $title =~ /\bsdh\b|\bcc\b|hearing/i;
      $rank = $side || $forced || !($english || $lang eq "") ? 9 : ($english ? 0 : 2) + ($deaf ? 1 : 0);
      $rank = 5 if $forced && $english && !$side;      # said, not used: only the foreign lines
    }
    print join("\t", $rank, $t{index}, $t{codec_name} // "?", $t{channels} // 0, $title), "\n";' | sort -n -s -k1,1 -k2,2
}

# srt file to WebVTT; old files that aren't UTF-8 are read as Western European
from_srt() {
  local cs=()
  if [ "$(head -c 2 "$1" | od -An -tx1 | tr -d ' \n')" != fffe ] && ! iconv -f UTF-8 -t UTF-8 "$1" >/dev/null 2>&1; then cs=(-sub_charenc CP1252); fi
  ffmpeg -nostdin -v error -y ${cs[@]+"${cs[@]}"} -i "$1" -map 0:s:0 -c:s webvtt -f webvtt "$2"
}

# the .srt or .vtt a person put beside a film, English first
beside() {
  local base=${1%.*} e
  for e in en.srt en.vtt eng.srt english.srt srt vtt en.sdh.srt en.cc.srt en.hi.srt; do
    [ -s "$base.$e" ] && { printf '%s\n' "$base.$e"; return 0; }
  done
  return 1
}

# film.en.vtt from a file beside the film, or from inside it. Never fails the film.
subtitles() {
  local in=$1 vtt=$2 tmp="$2.part" found rank num codec rest pictures="" forced=""
  [ -s "$vtt" ] && return 0
  if found=$(beside "$in"); then
    case $found in *.vtt) cp "$found" "$tmp" ;; *) from_srt "$found" "$tmp" ;; esac
    found="$(basename "$found")"
  else
    found=""
    while IFS=$'\t' read -r rank num codec rest; do
      [ "$rank" -lt 9 ] || break
      if [ "$rank" = 5 ]; then forced=1; continue; fi
      case $codec in
        subrip|srt|ass|ssa|mov_text|webvtt|text|subviewer|microdvd)
          found="track $num"
          ffmpeg -nostdin -v error -y -i "$in" -map "0:$num" -c:s webvtt -f webvtt "$tmp"
          break ;;
        *) pictures=$codec ;;
      esac
    done < <(tracks "$in" s)
  fi
  if [ -n "$found" ] && grep -q -e '-->' "$tmp" 2>/dev/null; then
    mv "$tmp" "$vtt" && echo "subtitles: $found"
  else
    rm -f "$tmp"
    if [ -n "$found" ]; then echo "subtitles: $found could not be read, left out" >&2
    elif [ -n "$pictures" ]; then echo "subtitles: skipped, they are stored as pictures ($pictures). To have some, put a .en.srt of the same name beside the film" >&2
    elif [ -n "$forced" ]; then echo "subtitles: skipped, only the foreign lines (forced) are in the file" >&2
    fi
  fi
  return 0
}

have_filter() { ffmpeg -hide_banner -filters 2>/dev/null | awk -v f="$1" '$2 == f {ok = 1} END {exit !ok}'; }

# A network drive that drops out looks to ffmpeg like the end of the film, and it reports no
# error: check that the result is as long as its source.
whole() {
  local want got
  # The picture's own length where the source states it: another language's sound can run on
  # long after the film ends. Capital V leaves out cover pictures.
  want=$(ffprobe -v error -select_streams V:0 -show_entries stream=duration:stream_tags=DURATION,DURATION-eng -of default=nw=1:nk=1 "$1" |
    awk -F: 'NF==3 {$0=$1*3600+$2*60+$3} $0+0>0 {print $0+0; exit}')
  [ -n "$want" ] || want=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$1") || return 1
  got=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$2") || return 1
  awk -v w="$want" -v g="$got" 'BEGIN {exit !(w !~ /^[0-9]/ || g >= w - 5 - w * 0.01)}' && return 0
  echo "cut short: $got of $want seconds. Is the drive with the originals still there?" >&2
  return 1
}

encode() {
  local in=$1 out=$2 tmp="$2.part.mp4" work trc dv colour="" flags=() rank num codec channels rest
  trc=$(ffprobe -v error -select_streams v:0 -show_entries stream=color_transfer -of csv=p=0 "$in" | head -1)
  dv=$(ffprobe -v error -select_streams v:0 -show_entries stream_side_data=dv_profile -of default=nw=1:nk=1 "$in" 2>/dev/null | head -1)
  if [ "$dv" = 5 ]; then echo "skipped, this Dolby Vision kind (profile 5) can't be converted: $in" >&2; return 1; fi
  case $trc in
    smpte2084*|arib-std-b67*)
      if have_filter zscale && have_filter tonemap; then
        colour="zscale=pin=bt2020:tin=${trc%%,*}:min=bt2020nc:rin=tv:p=bt709:t=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,"
        flags=(-color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv)
        echo "HDR source, converting to normal colour"
      else
        echo "skipped, HDR source needs colour conversion first: $in" >&2; return 1
      fi ;;
  esac
  local common=(-map 0:v:0 -map_metadata -1 -map_chapters -1 -sn -dn
    -vf "yadif=deint=interlaced,scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,${colour}format=yuv420p"
    ${flags[@]+"${flags[@]}"}
    -fpsmax 30 -b:v "${VBR}k" -maxrate "$((VBR * 3 / 2))k" -bufsize "$((VBR * 3 / 2))k"
    -force_key_frames "expr:gte(t,n_forced*2)")
  if [ "$CODEC" = h265 ]; then common+=(-profile:v main -tag:v hvc1); else common+=(-profile:v high); fi
  local sound=(-map "0:a:0?") mix=()
  IFS=$'\t' read -r rank num codec channels rest < <(tracks "$in" a)
  if [ -n "${num:-}" ]; then
    sound=(-map "0:$num")
    # In surround the voices are in the middle speaker. A plain mix buries them, so they
    # stay at full level, the back speakers at half, and loud and quiet parts move closer.
    [ "${channels:-0}" -gt 2 ] && mix=(-af "aresample=48000:center_mix_level=1:surround_mix_level=0.5:rematrix_maxval=1,aformat=channel_layouts=stereo,acompressor=threshold=0.063:ratio=3:attack=20:release=300:makeup=3,alimiter=limit=0.9:level=0")
  fi
  local finish=("${sound[@]}" ${mix[@]+"${mix[@]}"} -c:a aac -b:a 128k -ac 2 -ar 48000 -chunk_duration 1000000 -movflags +faststart)
  if [ "${HW:-0}" = 1 ]; then
    local hw=h264_videotoolbox
    [ "$CODEC" = h264 ] || hw=hevc_videotoolbox
    ffmpeg -nostdin -v error -stats -y -i "$in" "${common[@]}" -c:v "$hw" "${finish[@]}" "$tmp"
  else
    work=$(mktemp -d) || return 1
    local soft=(-c:v libx264 -preset "$PRESET" -g 60 -sc_threshold 0 -passlogfile "$work/pass")
    local one=(-pass 1) two=(-pass 2)
    if [ "$CODEC" = h265 ]; then
      # closed groups, so every piece can be played without the one before it
      local x265="log-level=error:keyint=60:scenecut=0:open-gop=0:stats=$work/pass"
      soft=(-c:v libx265 -preset "$PRESET" -forced-idr 1)
      one=(-x265-params "$x265:pass=1") two=(-x265-params "$x265:pass=2")
      [ "$PASSES" = 1 ] && two=(-x265-params "$x265")
    elif [ "$PASSES" = 1 ]; then two=()
    fi
    { [ "$PASSES" = 1 ] || ffmpeg -nostdin -v error -stats -y -i "$in" "${common[@]}" "${soft[@]}" "${one[@]}" -an -f null /dev/null; } &&
      ffmpeg -nostdin -v error -stats -y -i "$in" "${common[@]}" "${soft[@]}" ${two[@]+"${two[@]}"} "${finish[@]}" "$tmp"
    local rc=$?
    rm -rf "$work"
    [ $rc = 0 ]
  fi && whole "$in" "$tmp" && mv "$tmp" "$out" || { rm -f "$tmp"; return 1; }
  subtitles "$in" "${out%.mp4}.en.vtt"
}

# the film's average and fastest piece in bits per second, from the piece list
rates() {
  awk -F'[:,@]' '/^#EXTINF/ {d=$2}
    /^#EXT-X-BYTERANGE/ {bits=$2*8; all+=bits; time+=d; if (d>=0.5 && bits/d>peak) peak=bits/d}
    END {if (!time) exit 1; avg=all/time; if (peak<avg) peak=avg; printf "%d %d\n", avg, peak}' "$1"
}

# the H.265 codec name, such as hvc1.1.6.L93.B0, from the settings stored in the file
hevc_name() {
  perl -e 'binmode STDIN; read STDIN, my $d, 4194304; my $i = index $d, "hvcC"; exit 1 if $i < 0;
    my ($p, $compat, @c) = unpack "x C N C7", substr $d, $i + 4, 13;
    my $level = pop @c;
    my $flip = oct "0b" . reverse sprintf "%032b", $compat;
    pop @c while @c && !$c[-1];
    printf "hvc1.%s%d.%X.%s%d%s", ("", "A", "B", "C")[$p >> 6], $p & 31, $flip, $p & 32 ? "H" : "L", $level,
      join "", map { sprintf ".%X", $_ } @c' < "$1"
}

top_playlist() {
  local film=$1 pieces=$2 link=$3 subs=$4 more="" avg peak profile level width height fps codecs
  read -r avg peak < <(rates "$pieces")
  [ -n "${peak:-}" ] || { echo "no pieces found in the playlist" >&2; return 1; }
  field() { ffprobe -v error -select_streams "$1" -show_entries "stream=$2" -of default=nw=1:nk=1 "$film" | head -1; }
  case $(field v:0 codec_name) in
    hevc) codecs=$(hevc_name "$film") || { echo "no H.265 settings found in the file" >&2; return 1; } ;;
    h264)
      case $(field v:0 profile) in
        High) profile=6400 ;; Main) profile=4D40 ;; 'Constrained Baseline') profile=42C0 ;;
        *) echo "unexpected H.264 profile" >&2; return 1 ;;
      esac
      level=$(field v:0 level)
      codecs="avc1.$profile$(printf %02X "$level")" ;;
    *) echo "package expects H.264 or H.265" >&2; return 1 ;;
  esac
  width=$(field v:0 width) height=$(field v:0 height)
  fps=$(field v:0 avg_frame_rate | awk -F/ '{printf "%.3f", $1/($2?$2:1)}')
  case $(field a:0 codec_name) in
    aac) codecs="$codecs,mp4a.40.2" ;;
    '') ;;
    *) echo "package expects AAC sound" >&2; return 1 ;;
  esac
  printf '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n'
  if [ -n "$subs" ]; then
    printf '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,FORCED=NO,URI="%s"\n' "$subs"
    more=',SUBTITLES="subs",CLOSED-CAPTIONS=NONE'
  fi
  printf '#EXT-X-STREAM-INF:BANDWIDTH=%s,AVERAGE-BANDWIDTH=%s,CODECS="%s",RESOLUTION=%sx%s,FRAME-RATE=%s%s\n%s\n' \
    "$peak" "$avg" "$codecs" "$width" "$height" "$fps" "$more" "$link"
}

web_name() { printf %s "$1" | LC_ALL=C perl -pe 's/([^A-Za-z0-9_.~-])/sprintf("%%%02X",ord($1))/ge'; }

first_time() {
  ffprobe -v error -select_streams v:0 -show_entries packet=pts_time -read_intervals '%+#8' -of csv=p=0 "$1" |
    awk -F, '$1 ~ /^-?[0-9]/ {if (n++ == 0 || $1 + 0 < min) min = $1 + 0} END {if (!n) exit 1; printf "%.6f", min}'
}

# The subtitle list and its one piece: the whole film's text, about 100 KB. The film's own
# clock starts a few frames after 0, so the piece says which film time its 0:00 stands for.
subtitle_set() {
  local film=$1 pieces=$2 vtt=$3 to=$4 link=$5 at
  at=$(first_time "$film") || return 1
  AT=$at perl -0777 -pe 's/^\xEF\xBB\xBF//; s/\r\n?/\n/g; s/^X-TIMESTAMP-MAP=.*\n//m;
    s/^(WEBVTT[^\n]*)\n?/sprintf "%s\nX-TIMESTAMP-MAP=MPEGTS:%d,LOCAL:00:00:00.000\n", $1, $ENV{AT} * 90000 + 0.5/e or die "not WebVTT\n"' \
    "$vtt" > "$to.vtt" || return 1
  awk -F'[:,]' -v link="$link" '/^#EXTINF/ {t += $2}
    END {if (!t) exit 1; n = int(t); if (n < t) n++
      printf "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:%.6f,\n%s\n#EXT-X-ENDLIST\n", n, t, link}' \
    "$pieces" > "$to.m3u8"
}

# WebVTT for a film about to be packaged: film.en.vtt or .srt beside it or in the output folder
text_for() {
  local in=$1 out=$2 work=$3 f
  for f in "${out%.mp4}.en.vtt" "${in%.*}.en.vtt"; do
    [ -s "$f" ] && { cp "$f" "$work/text.vtt"; return; }
  done
  f=$(beside "$in") || f=$(beside "$out") || return 1
  case $f in *.vtt) cp "$f" "$work/text.vtt" ;; *) from_srt "$f" "$work/text.vtt" ;; esac
}

# a set made before its subtitles were there: only the subtitle files and the top list change
add_subtitles() {
  local in=$1 out=$2 set=${2%.mp4} work url
  work=$(mktemp -d "$(dirname "$out")/.package.XXXXXX") || return 1
  url=$(web_name "$(basename "$set")")
  text_for "$in" "$out" "$work" &&
    subtitle_set "$out" "$set.pieces.m3u8" "$work/text.vtt" "$work/sub" "$url.sub.en.vtt" &&
    top_playlist "$out" "$set.pieces.m3u8" "$url.pieces.m3u8" "$url.sub.en.m3u8" > "$work/top.m3u8" &&
    mv "$work/sub.vtt" "$set.sub.en.vtt" && mv "$work/sub.m3u8" "$set.sub.en.m3u8" && mv "$work/top.m3u8" "$set.m3u8"
  local rc=$?
  rm -rf "$work"
  return $rc
}

package() {
  local in=$1 out=$2 base work start subs=""
  base=$(basename "$out" .mp4)
  work=$(mktemp -d "$(dirname "$out")/.package.XXXXXX") || return 1
  # a plain name inside, so spaces and % in titles can't upset ffmpeg; renamed below
  local tag=()
  [ "$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 "$in")" != hevc ] || tag=(-tag:v hvc1)
  ffmpeg -nostdin -v error -y -i "$in" -map 0 -c copy ${tag[@]+"${tag[@]}"} -f hls -hls_time 2 -hls_playlist_type vod \
    -hls_segment_type fmp4 -hls_flags single_file+independent_segments \
    -hls_segment_filename "$work/film.mp4" "$work/film.m3u8" || { rm -rf "$work"; return 1; }
  # players start at 0; pictures timed before that are dropped or freeze the start
  start=$(first_time "$work/film.mp4")
  case ${start:-none} in
    none|-*) echo "the first picture's time is ${start:-missing}, not 0 or later" >&2; rm -rf "$work"; return 1 ;;
  esac
  local url
  url=$(web_name "$base")
  URL="$url.mp4" perl -pe 's/^film\.mp4$/$ENV{URL}/; s/URI="film\.mp4"/URI="$ENV{URL}"/' \
    "$work/film.m3u8" > "$work/pieces.m3u8" || { rm -rf "$work"; return 1; }
  if text_for "$in" "$out" "$work"; then
    if subtitle_set "$work/film.mp4" "$work/pieces.m3u8" "$work/text.vtt" "$work/sub" "$url.sub.en.vtt" &&
      mv "$work/sub.vtt" "${out%.mp4}.sub.en.vtt" && mv "$work/sub.m3u8" "${out%.mp4}.sub.en.m3u8"; then
      subs="$url.sub.en.m3u8"
    else
      echo "subtitles could not be added" >&2
    fi
  fi
  top_playlist "$work/film.mp4" "$work/pieces.m3u8" "$url.pieces.m3u8" "$subs" > "$work/top.m3u8" &&
    mv "$work/film.mp4" "$out" && mv "$work/pieces.m3u8" "${out%.mp4}.pieces.m3u8" &&
    mv "$work/top.m3u8" "${out%.mp4}.m3u8"      # last, so a finished set always has it
  local rc=$?
  rm -rf "$work"
  return $rc
}

size_of() { perl -e 'my $n = 0; $n += (-s $_) || 0 for @ARGV; printf $n < 1e9 ? "%.0f MB" : "%.1f GB", $n / ($n < 1e9 ? 1e6 : 1e9)' -- "$@"; }

status() {
  local dir=$1 f set ready=0 plain=0 subs=0 parts=0 all=() left=()
  [ -d "$dir" ] || die "no such folder: $dir"
  while IFS= read -r -d '' f; do
    case $f in
      *.part.mp4|*.part) parts=$((parts + 1)); left+=("$f"); continue ;;
    esac
    all+=("$f")
    case $f in *.mp4) ;; *) continue ;; esac
    set=${f%.mp4}
    if [ -s "$set.m3u8" ]; then ready=$((ready + 1)); else plain=$((plain + 1)); echo "not packaged: ${f#"$dir"/}"; fi
    if [ -s "$set.sub.en.m3u8" ] || [ -s "$set.en.vtt" ]; then subs=$((subs + 1)); fi
  done < <(find "$dir" -type f ! -name '._*' \( -name '*.mp4' -o -name '*.m3u8' -o -name '*.vtt' -o -name '*.part' \) -print0 | sort -z)
  for f in ${left[@]+"${left[@]}"}; do echo "unfinished: ${f#"$dir"/}"; done
  echo "streaming sets: $ready, plain MP4s: $plain, with subtitles: $subs, unfinished: $parts, total $(size_of ${all[@]+"${all[@]}"})"
}

command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null || die "ffmpeg is not installed"
if [ "${1:-}" = status ] && [ $# = 2 ]; then status "${2%/}"; exit; fi
[ $# -ge 3 ] || { sed -n '2,/^set -u/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2; }
mode=$1 dir=$2; shift 2
case $mode in encode|package) ;; *) die "first word must be encode, package or status" ;; esac
mkdir -p "$dir" || exit 1
bad=0 made=0 kept=0 results=()
summary() { echo "$mode: $made done, $kept already there, $bad failed, total $(size_of ${results[@]+"${results[@]}"})"; }
trap 'echo; echo "stopped"; summary; exit 130' INT TERM
for f in "$@"; do
  # a leading ./ keeps ffmpeg from reading "Mission: x.mkv" or "-x.mkv" as something else
  case $f in /*|./*|../*) ;; *) f="./$f" ;; esac
  name=$(basename "$f"); out="$dir/${name%.*}.mp4"; set=${out%.mp4}
  case $out in /*|./*|../*) ;; *) out="./$out" ;; esac
  [ -f "$f" ] || { echo "missing: $f" >&2; bad=$((bad + 1)); continue; }
  [ "$f" -ef "$out" ] && die "output folder must differ from the source folder"
  if [ "$mode" = encode ] && [ -s "$out" ]; then
    echo "already done: $out"; subtitles "$f" "$set.en.vtt"; kept=$((kept + 1)); results+=("$out"); continue
  fi
  if [ "$mode" = package ] && [ -s "$set.m3u8" ]; then
    if [ ! -s "$set.sub.en.m3u8" ] && add_subtitles "$f" "$out" 2>/dev/null; then echo "subtitles added: $out"; else echo "already done: $out"; fi
    kept=$((kept + 1)); results+=("$out"); continue
  fi
  echo "$mode: $name"
  if "$mode" "$f" "$out"; then made=$((made + 1)); results+=("$out"); else echo "FAILED: $f" >&2; bad=$((bad + 1)); fi
done
summary
[ $bad = 0 ] || die "$bad file(s) did not finish"
