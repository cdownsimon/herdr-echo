import { MEDIA_EXTENSIONS } from "./model.js";

// POSIX case patterns, including mixed-case extensions, without a subprocess.
const mediaPatterns = MEDIA_EXTENSIONS.map(ext =>
  "*." + ext.replace(/[a-z]/g, c => "[" + c + c.toUpperCase() + "]")).join("|");

// On success, $verified is the canonical readable file on the target machine.
// Status 2 means the candidate is absent or unreadable; link callers can
// then try a filename without its line suffix. Paths are always passed as data. The sentinel preserves trailing newlines
// in a symlink target so the caller can reject it as an invalid path.
export const fileProbe = on => `probe_file() {
  candidate=$1
  case "$candidate" in '~/'*) candidate="$HOME/\${candidate#??}";; esac
  case "$candidate" in -*) candidate="./$candidate";; esac
  [ -f "$candidate" ] && [ -r "$candidate" ] || return 2
  verified=$(realpath "$candidate" && printf .) || return 1
  verified=\${verified%??}
  case "$verified" in ${mediaPatterns}) return ${on == null ? 0 : 1};; esac
  zeros=$({ dd if="$verified" bs=4096 count=1 2>/dev/null || printf '\\0'; } | LC_ALL=C tr -cd '\\0' | wc -c)
  [ "$zeros" -eq 0 ]
}`;
