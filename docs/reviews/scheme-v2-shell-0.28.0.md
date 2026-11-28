# Scheme v2 project config, sync locks, and shell tools — 0.28.0

Status: released as annotated tag `v0.28.0`. Release code: `1c1bd93 feat: ship
project config, sync locks, and fixed shell tools (0.28.0)`; review fixes:
`0caa7f6 fix: close 0.28 shell review findings`. Independent code/docs/security
reviews returned REQUEST CHANGES; the blocking findings were fixed and re-tested
on the working tree. A limited fix verifier returned APPROVE after those fixes;
the remaining non-blocking note (the omitted `maxOutputBytes` default) was also
fixed. The shared 0.27+0.28 1-hour soak and 5-minute smoke PASS on `0caa7f6`.

## Scope

This candidate folds the 0.27.0 work (never tagged) into 0.28.0:

1. project-level `dsh-data-curation.config.json` for mount entries and fixed
   shell tools, read once at `SchemeV2Runtime.open` and frozen;
2. in-process `SerialQueue` plus a cooperative cross-process advisory lock for
   mount sync;
3. a fixed-argv `(dsh shell (6))` library exposed to verified rules.

The shell is a capability reduction and audit surface, not an OS sandbox. The
host directory, config file, and rule authors are trusted; the shell runs with
the host user's permissions.

## Implementation

- `lib/rules/scheme/v2/project-config.js` validates the tracked JSON config:
  mount entries, absolute-host-path opt-in, case-insensitive guest-path
  conflicts, and fixed shell tool entries. `shell.enabled` is required for the
  shell; `maxOutputBytes` is capped at 48 KiB.
- `lib/rules/scheme/v2/loader.js` reads the config once at open, emits
  `E-CONFIG-CONFLICT` for non-empty `options.mounts`, and records
  `configHash`/`mountManifestHash` in metrics. `flushMounts` is serialized per
  runtime and takes the advisory lock around `vm.syncMounts`.
- `lib/rules/scheme/v2/sync-lock.js` uses `os.tmpdir()` lock files with
  pid/token metadata. Reclaim is serialized through a `.reclaim` guard and only
  applies to dead pid or unparseable stale locks; an active holder is never
  aged out.
- `lib/rules/scheme/v2/shell-executor.js` validates fixed executables and
  executable-mount cwd, runs with `shell: false`, caps stdout/stderr, kills the
  process tree on timeout/overflow, and supports an abort signal.
- `lib/rules/scheme/v2/client.js` dispatches `dsh.shell` inside the frame
  try/catch, truncates the combined result to 46 KiB before the 64 KiB TLV
  encode, and tracks/aborts shell children on kill/close. Shell errors return a
  structured `{ok:false,error}` rather than killing the VM.
- `native/chez/online-vm-c.scm` adds `(dsh shell (6))`; TLV tag 8 carries
  bytevectors across the C bridge.

## Review record

### Independent code/docs/security review — REQUEST CHANGES

- HIGH (H1): the shell branch ran outside the FFI frame try/catch, and an
  oversized result or executor rejection escaped to the bridge catch and killed
  the VM with `E-FFI-FRAME`. The documented 1 MiB output ceiling exceeded the
  64 KiB TLV frame.
- HIGH (H2): shell children were not tracked by the runtime; close/kill/restart
  could leave a tool running and writing a sync mount after the lock was
  released.
- MEDIUM (M1): stale-lock reclaim re-read then unlinked without an atomic
  guard; two reclaimers could delete a live replacement.
- MEDIUM (M2): shell target dispatch preceded per-subject FFI authorization.
  The chosen disposition is to document shell as project-wide; the config file,
  not per-rule `ffi` declarations, is the authorization unit.
- Documentation findings: disabled-shell behavior, `exitCode`, error-code table,
  0.27 reproducibility, soak wording, and Windows/POSIX termination notes.

### Fixes applied

- H1: shell handling is inside `handleShellFrame`'s try/catch; `clampShellResult`
  truncates to 46 KiB and sets `truncated`; `maxOutputBytes` is capped at 48 KiB.
  Added 60 KiB-output and spawn-failure tests.
- H2: `CvmClient` tracks shell children and `AbortController`s; `kill()` and
  `close()` terminate them, and `close()` waits up to 2 s. The supervisor sends
  a graceful close before SIGKILL and waits on restart. Added a
  close-during-tool test.
- M1: `reclaimStale` uses a `.reclaim` guard and rechecks stale state inside it.
- M2: `docs/SHELL-TOOLS.md` states that shell access is project-wide and is not
  gated by per-rule `ffi` declarations.
- Docs: disabled shell surfaces as `E-RULE-ERROR`; `exitCode` is `-1` on kill;
  output and timeout limits are aligned; 0.27 is recorded as never shipped.

## Verification

- `test/scheme-v2-shell.test.js`: 5/5.
- `test/scheme-v2-shell-executor.test.js`: 4/4.
- `test/scheme-v2-project-config.test.js`: 9/9.
- `test/scheme-v2-sync-lock.test.js`: 4/4.
- Standard full suite: 463 tests, 462 pass, 1 skip, 0 fail.
- `node scripts/selfcheck.mjs`: OK, 148 files.
- Shared 0.27+0.28 1-hour soak (`experiments/scheme-v2-028-unified-1h-2026-11-28*`):
  59 samples, 2,228,068 calls, 89,123 mount calls, 178 flushes, 0 errors,
  0 restarts; analyzer PASS (mount liveBytes delta +5,856 bytes, slope upper
  0.398 KiB/min; all five runtimes PASS).
- 5-minute 4 MiB large-file smoke
  (`experiments/scheme-v2-028-unified-large-5m-2026-11-29*`): 29 samples,
  191,337 calls, 192 mount calls, 0 errors; 8,388,608-byte host output;
  short analyzer PASS.

## Residual limits

- Shell tools are project-wide, not per-subject; a verified rule can invoke any
  configured tool. The config and rule authors are trusted.
- The shell is not an OS sandbox and does not restrict network, filesystem, or
  credentials beyond the configured cwd/env/argv.
- Advisory locks cover cooperating runtime/tenant writers; external local
  writers are outside the 0.27/0.28 threat model.
- Mount sync remains best-effort, non-transactional, and lacks `fsync`.
