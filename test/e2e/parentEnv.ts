// A `bash` command for e2e tests: prints the tool's own environment, a marker line, then Pi's ORIGINAL environment
// block — what any child of Pi can read whatever Pi deleted from `process.env` since it started:
//   Linux  /proc/$PPID/environ
//   macOS  the KERN_PROCARGS2 sysctl (`ps eww` shows nothing after Pi sets its process title, but the block is still
//          there), read with python3's ctypes; `ps eww` is the last resort.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PARENT_ENV_MARKER = "=== parent ===";

const SYSCTL_DUMP = `import ctypes, sys
libc = ctypes.CDLL(None)
mib = (ctypes.c_int * 3)(1, 49, int(sys.argv[1]))  # CTL_KERN, KERN_PROCARGS2, pid
size = ctypes.c_size_t(0)
if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0: sys.exit(1)
buf = ctypes.create_string_buffer(size.value)
if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0: sys.exit(1)
sys.stdout.write(buf.raw[4:size.value].replace(b"\\0", b"\\n").decode("utf-8", "replace"))
`;

/** The command, and a cleanup for the helper script it uses. */
export function envAndParentEnvCommand(): { command: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-parent-env-"));
  const script = path.join(dir, "dump-env.py");
  fs.writeFileSync(script, SYSCTL_DUMP);
  const command =
    `env; echo '${PARENT_ENV_MARKER}'; ` +
    `if [ -r /proc/$PPID/environ ]; then tr '\\0' '\\n' < /proc/$PPID/environ; ` +
    `else python3 '${script}' $PPID 2>/dev/null || ps eww -o command= -p $PPID; fi`;
  return { command, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
