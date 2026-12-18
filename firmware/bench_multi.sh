#!/usr/bin/env bash
# bench_multi.sh - N parallel streams against a Backseat board, from a laptop on its hotspot.
# Works with the macOS bash 3.2 and curl. See BENCH.md for the test plan.
#
#   ./bench_multi.sh -n 6 -t 60 blast                    network only: /bench/blast, no card
#   ./bench_multi.sh -n 6 -t 60 /Movies/a.mp4            six streams of one file
#   ./bench_multi.sh -n 6 -t 60 /Movies/a.mp4 /Movies/b.mp4 ...   one file per stream (cycled)
#   ./bench_multi.sh -n 6 -t 120 -r 625k /Movies/a.mp4   paced like six 5 Mbit/s players
#
# Options: -n streams (6)  -t seconds (60)  -r curl --limit-rate per stream (none)
#          -H board address (192.168.4.1)   -o offset step between streams in MB (64)
#
# Each stream asks for open-ended ranges ("bytes=N-") the way a player does, so the
# board answers in 8 MB pieces and every piece after the first is a continuing stream.
# A 503 (no media slot, or DMA floor) is counted and retried after a second.
# Needs a NOMAD_BENCH=1 build only for the "blast" target and the before/after stats;
# plain /media streams work against any build.

set -u
N=6; T=60; RATE=""; HOST="192.168.4.1"; STEP_MB=64
while getopts "n:t:r:H:o:" opt; do
  case $opt in
    n) N=$OPTARG ;; t) T=$OPTARG ;; r) RATE=$OPTARG ;; H) HOST=$OPTARG ;; o) STEP_MB=$OPTARG ;;
    *) sed -n '2,20p' "$0"; exit 2 ;;
  esac
done
shift $((OPTIND - 1))
if [ $# -lt 1 ]; then sed -n '2,20p' "$0"; exit 2; fi
TARGETS=("$@")
BASE="http://$HOST"
TMP=$(mktemp -d /tmp/bench_multi.XXXXXX)

stream() {   # stream INDEX TARGET
  local i=$1 tgt=$2 off=$(( $1 * STEP_MB * 1048576 )) bytes=0 reqs=0 busy=0 errs=0
  local deadline=$(( $(date +%s) + T )) left out code got
  local rate_opt=""
  [ -n "$RATE" ] && rate_opt="--limit-rate $RATE"
  while :; do
    left=$(( deadline - $(date +%s) ))
    [ $left -le 0 ] && break
    if [ "$tgt" = "blast" ]; then
      out=$(curl -s -o /dev/null $rate_opt --max-time $left -w '%{http_code} %{size_download}' \
            "$BASE/bench/blast?bytes=268435456")
    else
      out=$(curl -s -o /dev/null $rate_opt --max-time $left -r "$off-" -w '%{http_code} %{size_download}' \
            -G "$BASE/media" --data-urlencode "file=$tgt")
    fi
    code=${out%% *}; got=${out##* }
    reqs=$((reqs + 1)); bytes=$((bytes + got)); off=$((off + got))
    case $code in
      200|206) ;;
      416) off=0 ;;                                  # ran off the end: start over
      503) busy=$((busy + 1)); sleep 1 ;;
      000) [ $(( deadline - $(date +%s) )) -gt 0 ] && errs=$((errs + 1)) ;;   # 000 at the deadline is the cut-off
      *) errs=$((errs + 1)); sleep 1 ;;
    esac
  done
  echo "$i $bytes $reqs $busy $errs $tgt" > "$TMP/s$i"
}

echo "board $BASE, $N streams, ${T}s${RATE:+, limit $RATE each}"
curl -s --max-time 5 "$BASE/bench/stats?reset=1" > /dev/null || echo "(no /bench/stats: not a bench build, server-side numbers skipped)"
curl -s --max-time 5 "$BASE/api/performance" > "$TMP/perf_before.json"

i=0
while [ $i -lt "$N" ]; do
  stream $i "${TARGETS[$(( i % ${#TARGETS[@]} ))]}" &
  i=$((i + 1))
done
wait

echo
printf '%-3s %12s %9s %5s %5s %5s  %s\n' "#" "bytes" "Mbit/s" "reqs" "503s" "errs" "target"
total=0
for f in "$TMP"/s*; do
  read -r i bytes reqs busy errs tgt < "$f"
  total=$((total + bytes))
  printf '%-3s %12s %9s %5s %5s %5s  %s\n' "$i" "$bytes" \
    "$(awk -v b="$bytes" -v t="$T" 'BEGIN{printf "%.2f", b*8/t/1e6}')" "$reqs" "$busy" "$errs" "$tgt"
done
echo "total $(awk -v b="$total" -v t="$T" 'BEGIN{printf "%.2f", b*8/t/1e6}') Mbit/s"
echo
echo "server /bench/stats after the run (marks = low-water marks during it):"
curl -s --max-time 5 "$BASE/bench/stats" | tee "$TMP/stats_after.json"
echo
echo "raw files in $TMP"
