# Code runner

Runs the short Python and JavaScript programs that an agent writes (`code_execute`). It is off
until someone switches it on for a project, and even then an agent gets it only when it is added
to that agent, and asks a person before every run.

A program is treated as written by a stranger, because a model writes it and a model can be
talked into things by a page it reads. What matters is what the worst program can reach.

## What keeps a program in

From the inside out. Each wall is meant to hold when the one before it does not.

1. **Deno without permissions.** Python is Pyodide (WebAssembly), JavaScript runs in V8. Every
   permission is given back before the program starts: no network, files, settings, programs or
   libraries. Python can reach the JavaScript around it, so this wall, and not WebAssembly, is
   the one that counts for both languages.
2. **A user without rights.** Every place has a user of its own, with no capabilities, no way
   to get any, and a limit of zero bytes on files it writes.
3. **The container.** No network at all, a read-only system, no shared memory, and hard limits
   on memory, processor and processes. It holds no key and no data.
4. **A watcher for its memory.** A program that holds more than it may have is stopped at once,
   before the container is full, so it takes nothing down with it.
5. **One process per run.** It starts for one program and ends with it, so there is nothing
   left for the next one. Every project has a container of its own.

The only way in is a socket file in a volume that this container shares with the project's AI
service. No port is open, so the project's SQL, its functions and other projects can't reach it.

What it does not protect against: a fault in the Linux kernel, which all containers of a server
share. Somebody would need a fault in V8 first and one in the kernel after it. Keep Socket and the
server up to date, and leave this off on a server where that risk is too much.

## Limits

| | Default | Setting |
| --- | --- | --- |
| Time for a program (starting Python not counted) | 30 seconds | `SOCKET_CODE_SECONDS` |
| Memory for one run | 640 MB | `SOCKET_CODE_MEMORY_MB` |
| Programs at once, per project | 1, and 8 may wait | `SOCKET_CODE_AT_ONCE` |
| Programs an hour, per project | 200 | `SOCKET_CODE_PER_HOUR` |
| Processor | 1 core, for all programs of a project | |
| Text a program writes | 1 MB | |
| Files in, and files out | 20, and 20 MB together. Larger ones are left out and named | |

While it waits it uses about 35 MB of memory. The image is about 100 MB to download, and is
downloaded when the first project switches it on.

## What a program has

- Python 3.14 with `numpy`, `pandas`, `matplotlib`, `pillow`, `openpyxl` and `xlrd`. There is no
  network, so nothing else can be installed.
- Files it was given are in `/input`, which is also where it starts. What it writes to `/output`
  comes back, and so do new files that it writes without naming a folder.
- JavaScript has `readFile(name)`, `listFiles()` and `writeFile(name, data)` for the same.

## Tests

- `node --test code-runner/tests/parts.test.mjs`: the parts that need no container.
- `code-runner/tests/hostile.py`: programs that try to get out. `tests/stack/code.sh` runs them
  against a whole stack, on Intel/AMD and ARM, and then looks at the walls from inside the
  container as a program would that had already broken out of Deno.

- `code-runner/tests/memory.py`: programs that need too much memory, for a while, with good ones
  next to them that keep their answers.

`VERSION` is the tag of the image. Raise it with every change to this folder, together with
`CODE_RUNNER_IMAGE` in `frontend/apps/studio/provisioner/code-runner.mjs`.
