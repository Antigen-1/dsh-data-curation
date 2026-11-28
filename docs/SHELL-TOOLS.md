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
        "maxOutputBytes": 65536,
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
- `timeoutMs` is 1–60000; `maxOutputBytes` is 1–8 MiB.
- `env` is an explicit allowlist. The executor starts from `SystemRoot`
  (needed by Windows), then adds this map; it does not inherit the full host
  environment.
- `shell.enabled` defaults to `false`. With `false`, `shell-tools` returns an
  empty list and `shell-run` fails with `E-SHELL-TOOL`.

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
| `exitCode` | integer; `null` if killed before exit |
| `stdout` | bytevector |
| `stderr` | bytevector |
| `timedOut` | boolean |
| `truncated` | boolean |

The host runs the program with `spawn(executable, args, { shell: false })`,
writes the supplied bytes to stdin, and closes stdin. `stdout` and `stderr`
are each capped by `maxOutputBytes`; exceeding the cap kills the process tree
and sets `truncated`. Timeout also kills the process tree and sets `timedOut`.

## Security boundary

This is a capability reduction, not an OS sandbox:

- A configured tool executes with the **host user's** filesystem, network, and
  credential access. The allowlist limits *which* programs and arguments a
  rule can invoke; it does not confine what those programs do.
- `cwd` is checked against an executable mount, but the program itself can
  navigate elsewhere using absolute paths.
- Rules, configuration, and configured programs are trusted project inputs.
  A malicious rule author plus a broad tool entry is equivalent to granting
  that author the tool's host access.
- There is no interactive PTY, no shell expansion, no command substitution,
  and no arbitrary argv.
- Use OS-level containment (container, VM, restricted account) when executing
  untrusted tools or untrusted code.

## Errors

| Code | Meaning |
| --- | --- |
| `E-SHELL-TOOL` | unknown id, shell disabled, or no tools configured |
| `E-CONFIG-SHELL` | duplicate id or bad shell schema |
| `E-SHELL-CONFIG` | invalid executable, cwd, or configured limit |
| `E-SHELL-SPAWN` | the host could not start the program |
