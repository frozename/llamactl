export function invocationCleanupScript(): string {
  return [
    'marker=$1; proc_root=${2:-/proc}; mode=$3; invocation_environment_name="SANDBOX_INVOCATION"; [ -n "$marker" ] || { printf "%s\\n" "cleanup marker is required" >&2; exit 64; };',
    'IFS= read -r self < "$proc_root/self/stat" || { printf "%s\\n" "cannot read management process state" >&2; exit 64; };',
    "fields=${self##*) }; set -- $fields; management_group=$3;",
    'case "$management_group" in ""|*[!0-9]*) printf "%s\\n" "invalid management process group" >&2; exit 64 ;; esac; members=""; groups=""; found=0;',
    'for stat in "$proc_root"/[0-9]*/stat; do [ -r "$stat" ] || continue;',
    'pid=${stat#"$proc_root"/}; pid=${pid%/stat}; [ "$pid" = 1 ] && continue; IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields; process_group=$3; [ "$process_group" = 1 ] && continue; [ "$process_group" = "$management_group" ] && continue; cmdline=$(/bin/cat "$proc_root/$pid/cmdline" 2>/dev/null) || cmdline=""; environment=$(/bin/cat "$proc_root/$pid/environ" 2>/dev/null) || environment="";',
    'matched=0; case "$cmdline" in *"$marker"*) matched=1 ;; esac; case "$environment" in *"$invocation_environment_name=$marker"*) matched=1 ;; esac; [ "$matched" = 1 ] || continue; found=1;',
    'members="$members $pid"; groups="$groups $process_group";',
    'done; [ -n "$members" ] || { [ "$found" = 0 ] && { [ "$mode" = require ] && exit 2; exit 0; }; printf "%s\\n" "invocation marker found without killable members" >&2; exit 1; }; changed=1;',
    'while [ "$changed" = 1 ]; do changed=0; for stat in "$proc_root"/[0-9]*/stat; do',
    '[ -r "$stat" ] || continue; pid=${stat#"$proc_root"/}; pid=${pid%/stat};',
    'IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields;',
    'parent=$2; group=$3; [ "$pid" = 1 ] && continue; [ "$group" = 1 ] && continue; [ "$group" = "$management_group" ] && continue; case " $members " in *" $parent "*)',
    'case " $members " in *" $pid "*) : ;; *) members="$members $pid"; groups="$groups $group"; changed=1 ;; esac ;; esac;',
    'done; done; for group in $groups; do kill -TERM -- "-$group" 2>/dev/null || :; done; for pid in $members; do kill -TERM "$pid" 2>/dev/null || :; done;',
    '/bin/sleep 0.1; for group in $groups; do kill -KILL -- "-$group" 2>/dev/null || :; done; for pid in $members; do kill -KILL "$pid" 2>/dev/null || :; done;',
    '/bin/sleep 0.1; for pid in $members; do stat="$proc_root/$pid/stat"; [ -r "$stat" ] || continue; IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields; case "$1" in Z) continue ;; esac; kill -0 "$pid" 2>/dev/null && exit 1; done;',
    'for stat in "$proc_root"/[0-9]*/stat; do [ -r "$stat" ] || continue; pid=${stat#"$proc_root"/}; pid=${pid%/stat}; [ "$pid" = 1 ] && continue; IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields; case "$1" in Z) continue ;; esac; [ "$3" = "$management_group" ] && continue; cmdline=$(/bin/cat "$proc_root/$pid/cmdline" 2>/dev/null) || cmdline=""; environment=$(/bin/cat "$proc_root/$pid/environ" 2>/dev/null) || environment=""; case "$cmdline" in *"$marker"*) exit 1 ;; esac; case "$environment" in *"$invocation_environment_name=$marker"*) exit 1 ;; esac; done; exit 0',
  ].join(" ");
}
