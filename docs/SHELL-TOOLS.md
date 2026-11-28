# Fixed-argv shell tools (0.28.0)

`SchemeV2Runtime` can expose a small, explicitly configured set of host
programs to Scheme through `(dsh shell (6))`. This is not a general shell and
does not expose Chez `system`, `process`, or a JavaScript provider.

## Configure

Shell tools live in the project file described in
[`MEMFS-MOUNTS.md`](./MEMFS-MOUNTS.md):

```json
{
  "version": 1,
  "shell": {
    "enabled": true,
    "tools": [
      {
        "id": "upper",
        "executable": "tools/upper.js",
        "args": ["--quiet"],
        "cwd": "/mnt/input",
        "timeoutMs": 5000,
        "maxOutputBytes": 49152,
        "env": { "LANG": "C" }
      }
    ]
  }
}
```

- `id` is the only selector visible to Scheme; duplicate ids are rejected.
- `executable` is resolved from `projectRoot` (or may be absolute) and must
  exist when the runtime opens.
- `args` is fixed. The rule cannot add or replace arguments.
- `cwd` must be a guest path under an executable mount (`mode` includes `x`).
- `timeoutMs` is 1–60000; `maxOutputBytes` is 1–48 KiB. The 48 KiB ceiling is
  the FFI transport limit, not an OS limit; the executor truncates and sets
  `truncated` before replying.
- `env` is an explicit allowlist. The executor starts from `SystemRoot`
  (needed by Windows), then adds this map; it does not inherit the full host
  environment.
- `shell.enabled` defaults to `false`. With `false`, the guest shell library
  has no bridge and calls surface as the generic `E-RULE-ERROR`; the host does
  not start any tool. This is an honest limitation of the current protocol.

The configuration is read once per `SchemeV2Runtime.open`. Editing the file
after open does not affect the running VM; reopen to pick it up.

## Scheme interface

```scheme
(import (dsh shell (6)))

(shell-tools)                         ; => list of configured ids
(shell-run "upper" (string->utf8 "abc"))
```

`shell-run` returns the host result decoded into Scheme data (the JavaScript
runtime exposes it as an object) with:

| Key | Value |
| --- | --- |
| `exitCode` | integer; `-1` if killed before exit |
| `stdout` | bytevector |
| `stderr` | bytevector |
| `timedOut` | boolean |
| `truncated` | boolean |

The host runs the program with `spawn(executable, args, { shell: false })`,
writes the supplied bytes to stdin, and closes stdin. The combined
`stdout`+`stderr` budget is `maxOutputBytes` (up to 48 KiB); exceeding it kills
the process tree and sets `truncated`. Timeout also kills the process tree and
sets `timedOut`. The runtime call timeout is 5 s by default; configure tool
timeouts accordingly, because a longer tool is stopped when the call ends.

## Security boundary

This is a capability reduction, not an OS sandbox:

- A configured tool executes with the **host user's** filesystem, network, and
  credential access. The allowlist limits *which* programs and arguments a
  rule can invoke; it does not confine what those programs do.
- `cwd` is checked against an executable mount, but the program itself can
  navigate elsewhere using absolute paths.
- Rules, configuration, and configured programs are trusted project inputs.
  A malicious rule author plus a broad tool entry is equivalent to granting
  that author the tool's host access. Shell access is project-wide: the pin's
  per-rule `ffi` declarations do not gate it; the host project configuration
  does.
- There is no interactive PTY, no shell expansion, no command substitution,
  and no arbitrary argv.
- Use OS-level containment (container, VM, restricted account) when executing
  untrusted tools or untrusted code.

## Errors

| Code | Meaning |
| --- | --- |
| `E-SHELL-TOOL` | unknown id (host-side; may surface as `E-RULE-ERROR`) |
| `E-CONFIG-SCHEMA` | wrong JSON field type or out-of-range integer |
| `E-CONFIG-LIMIT` | more than 32 tools |
| `E-CONFIG-SHELL` | duplicate id or invalid tool/env field |
| `E-SHELL-CONFIG` | invalid executable, cwd, or configured limit |
| `E-SHELL-SPAWN` | the host could not start the program (host frame error; a rule call may surface as `E-RULE-ERROR`) |
