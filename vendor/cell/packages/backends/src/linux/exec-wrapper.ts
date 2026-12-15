/**
 * Lets output relays drain for at most ~200 ms after the primary exits: the poll waits in ~10 ms
 * steps and each `wait` reaps finished children, because kill -0 still reports an unreaped relay
 * as alive. Descendant output after the bound may be dropped; the wrapper marker only feeds a
 * diagnostic flag that sandboxed code can forge.
 */
export const EXEC_WRAPPER = [
  'marker=$1; shift; directory=$(mktemp -d) || exit 125; trap \'rm -rf "$directory"\' EXIT; chmod 700 "$directory" || exit 125',
  'mkfifo "$directory/out" "$directory/err" || exit 125',
  'cat "$directory/out" & out_relay=$!',
  'cat "$directory/err" >&2 & err_relay=$!',
  'cpu_before=0; while IFS=" " read -r key value; do if [ "$key" = usage_usec ]; then cpu_before=$value; fi; done 2>/dev/null < /sys/fs/cgroup/cpu.stat || cpu_before=0',
  // A failed redirection on `exec` ends a POSIX shell such as dash, so probe the open in a subshell
  // first; the reset write's error must not reach the invocation's stderr.
  "peak_reset=0; if (: <> /sys/fs/cgroup/memory.peak) 2>/dev/null; then exec 4<> /sys/fs/cgroup/memory.peak && printf 0 >&4 2>/dev/null && peak_reset=1; fi",
  'exec 3<&0; "$@" <&3 3<&- >"$directory/out" 2>"$directory/err" & child=$!',
  'wait "$child"; result=$?',
  'cpu_after=0; while IFS=" " read -r key value; do if [ "$key" = usage_usec ]; then cpu_after=$value; fi; done 2>/dev/null < /sys/fs/cgroup/cpu.stat || cpu_after=0; peak_bytes=0; if [ "$peak_reset" -eq 1 ]; then IFS= read -r peak_bytes <&4 || peak_bytes=0; else IFS= read -r peak_bytes 2>/dev/null < /sys/fs/cgroup/memory.peak || peak_bytes=0; fi; case "$cpu_before:$cpu_after:$peak_bytes" in *[!0-9:]*|::*|:*:*) cpu_delta=0; peak_bytes=0 ;; *) cpu_delta=$((cpu_after - cpu_before)); [ "$cpu_delta" -ge 0 ] || cpu_delta=0 ;; esac',
  'i=0; while [ "$i" -lt 20 ] && { kill -0 "$out_relay" 2>/dev/null || kill -0 "$err_relay" 2>/dev/null; }; do (sleep 0.01) & tick=$!; wait "$tick"; i=$((i+1)); done',
  'closed=0; if kill -0 "$out_relay" 2>/dev/null || kill -0 "$err_relay" 2>/dev/null; then closed=1; kill "$out_relay" "$err_relay" 2>/dev/null || :; fi',
  'wait "$out_relay" 2>/dev/null || :; wait "$err_relay" 2>/dev/null || :',
  'if [ "$closed" -eq 1 ]; then printf \'\\n%s:streams-closed\\n\' "$marker" >&2; fi',
  'printf \'\\n%s:metrics:%s:%s\\n\' "$marker" "$cpu_delta" "$peak_bytes" >&2',
  'exit "$result"',
].join("; ");
