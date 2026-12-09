// Keep the launch gate closed until the host has received the PID record's acknowledgement.
export const refillLaunchReady = 'replay-refill-launch-ready';
export const refillLaunchCommand = `
  path=$1
  shift
  read -r stat < "/proc/$$/stat" || exit 1
  (set -- \${stat##*) }; printf '%s %s\\n' "$$" "\${20}") > "$path-pid" || exit 1
  printf '%s\\n' ${refillLaunchReady} && read -r reply && [ "$reply" = launch ] || exit 1
  exec "$@"
`;

// Check the recorded start time and the unique log prefix before signalling the process.
// The launch shell and the optional affinity shell both exec in place.
export const stopRefillCommand = `
  read -r pid started < "$1-pid" || exit 1
  case "$pid" in ''|0|1|*[!0-9]*) exit 1 ;; esac
  case "$started" in ''|*[!0-9]*) exit 1 ;; esac
  same_process() {
    { read -r stat < "/proc/$pid/stat"; } 2>/dev/null || return 1
    set -- \${stat##*) }
    [ "\${20}" = "$started" ] && [ "$1" != Z ] && [ "$1" != X ]
  }
  same_process || exit 0
  grep -zFxq -- "--log-prefix=$1" "/proc/$pid/cmdline" 2>/dev/null || { ! same_process; exit $?; }
  same_process || exit 0
  kill -KILL "$pid" 2>/dev/null || { ! same_process; exit $?; }
  attempts=0
  while same_process; do
    [ "$attempts" -lt 40 ] || exit 1
    attempts=$((attempts + 1))
    sleep 0.05
  done
`;
