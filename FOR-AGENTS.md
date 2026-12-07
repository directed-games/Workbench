# Setting up the engines for Build in Forma

These are instructions for a coding agent. A user pasted them to you, or the NFGames Workbench started you with them
(**Set up with my agent** in New model, step ③). Follow them in order, on Windows, macOS or Linux, and report at the end.

Build in Forma needs four engines, built from source with Rust, and Python 3 with numpy and Pillow. The workbench looks
for the engines **beside its own folder**: the workbench folder is the one that holds this file, and the engines go in
the folder that holds the workbench folder (the *model-workflow folder*). When it is done, it looks like this:

```
<model-workflow folder>/
  <the workbench folder>/   (this file is in it)
  forma-directed/           Forma, forma-ref and the workflow scripts
  jolteon/                  the renderer
  bonedry/                  rigging and motion
  hullyeah/                 the mesh finisher
```

## Rules

- Work only in the model-workflow folder. Leave the workbench folder, and every other folder already there, as it is.
- **Never delete a folder or a file you did not make**, and never clone over one. A folder that is already there is
  reused (step 3).
- **Install nothing system-wide without asking the user first**: not Rust, not Python, not a driver. Run nothing as
  administrator or with `sudo`.
- Commit nothing and push nothing.
- When a step fails, **stop**. Say what failed, with the last lines of its output, and what the user should do. Never
  guess around a failure (another branch, a skipped check, a changed file in an engine).
- Builds take minutes. Give every `cargo` command a long timeout (10 minutes); if one is cut off, run it again: cargo
  carries on where it stopped.

## Commands on each system

Most commands below are the same everywhere. These are not:

| | Windows (PowerShell, or Git Bash) | macOS and Linux |
|---|---|---|
| Python | `python` | `python3` |
| A program built in `target/release` | `forma-directed\target\release\forma.exe` (Git Bash: `./forma-directed/target/release/forma.exe`) | `./forma-directed/target/release/forma` |
| A new temporary folder | PowerShell: `$t = Join-Path $env:TEMP "forma-setup-$(Get-Random)"; New-Item -ItemType Directory $t` · Git Bash: `t=$(mktemp -d)` | `t=$(mktemp -d)` |

**Python.** If you were told which Python to use (the workbench passes on its **python** setting when it starts you),
use that program everywhere this file says `python`. Otherwise use `python` on Windows and `python3` elsewhere.

Start in the model-workflow folder: `cd` to the folder that holds the workbench folder.

## 1. Check the tools

1. **git**: `git --version`. If it is missing, stop and ask the user to install Git (git-scm.com).
2. **Rust**: `cargo --version`. If it is missing, stop and tell the user to install Rust with rustup; do not install it
   yourself unless the user says so.
   - Windows: run `rustup-init.exe` from https://rustup.rs. It asks for the Visual Studio C++ Build Tools: install
     those when it asks.
   - macOS and Linux: `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`. macOS also needs the Xcode
     command line tools (`xcode-select --install`); Linux needs a C compiler (`build-essential` or the like).
3. **Python 3**: `python --version` (Windows) or `python3 --version` must print `Python 3.`. If not, stop and ask the
   user to install Python 3 (python.org). On Windows, a `python` that opens the Microsoft Store is not Python.
   Then check numpy and Pillow: `python -c "import numpy, PIL"`. If that fails, install them for this user:
   `python -m pip install --user numpy pillow`, and check again. If pip refuses (a Linux Python "externally managed"
   by the system), stop and tell the user: install the system packages (`python3-numpy python3-pil`) or make a virtual
   environment and set it as the workbench's python setting. Never pass `--break-system-packages`.
4. **A GPU for the renderer** (optional, but renders are many times faster with one):
   - Windows and Linux: `vulkaninfo --summary` lists a GPU with Vulkan 1.2 or later. No `vulkaninfo`, or no device:
     no GPU build.
   - macOS: Apple silicon, or `system_profiler SPDisplaysDataType` saying `Metal`: a GPU build.
   
   Without a GPU everything still works: the renderer runs on the CPU, more slowly. Note which it is for step 4.

## 2. Make sure you are in the right folder

`ls` (or `dir`) in the model-workflow folder must show the workbench folder (the one with `FOR-AGENTS.md`). If you are
not sure which folder that is, stop and ask.

## 3. Get the four repositories

| Folder | Clone from |
|---|---|
| `forma-directed` | https://github.com/directed-games/forma-directed |
| `hullyeah` | https://github.com/wrong-nebula/hullyeah |
| `bonedry` | https://github.com/wrong-nebula/bonedry |
| `jolteon` | https://github.com/wrong-nebula/jolteon |

For each, in the model-workflow folder:

- **Not there yet**: `git clone <url> <folder>`, for example `git clone https://github.com/wrong-nebula/jolteon jolteon`.
- **Already there**: reuse it, never delete it or clone over it.
  - `git -C <folder> status --short` prints nothing (no local changes): `git -C <folder> pull --ff-only`.
  - It has local changes, or the pull fails (no upstream branch, not a fast-forward): `git -C <folder> fetch` only,
    and use it as it is. Say so in the report.
  - It is not a git checkout (`git -C <folder> status` fails): stop and ask the user what it is.

Then BoneDry gets the quadruped gait fix, a patch that ships in forma-directed:

1. Already in? `git -C bonedry apply --check --reverse ../forma-directed/workflow/patches/bonedry-quadruped-gait.patch`
   succeeds when it is (applied before, or committed on a branch). Then go on to step 4.
2. Otherwise: `git -C bonedry apply ../forma-directed/workflow/patches/bonedry-quadruped-gait.patch`.
3. If that fails, stop and report its output. Do not edit BoneDry by hand.

## 4. Build

Each in its own folder (`cd <folder>`, the command, then `cd ..`):

| Folder | Command | Makes, in `target/release/` |
|---|---|---|
| `forma-directed` | `cargo build --release` | `forma`, `forma-mcp` |
| `forma-directed` | `cargo build --release -p forma-build` | `forma-build`, `forma-ref` |
| `jolteon` | `cargo build --release` | `jolteon`, `jolteon-mcp` |
| `bonedry` | `cargo build --release` | `bonedry` |
| `hullyeah` | `cargo build --release` | `hullyeah`, `hullyeah-mcp` |

On Windows each program ends in `.exe`.

**Jolteon for the GPU**, only when step 1 found one: in `jolteon`,
`cargo build --release --features gpu --bin jolteon --target-dir target-gpu`. Then check that it renders on the GPU:

```
jolteon/target-gpu/release/jolteon eval jolteon/examples/studio_showcase.jolt --backend gpu --out <temporary folder>/gpu.png
```

(`.exe` and `\` on Windows in PowerShell.) It must exit with 0 and write `gpu.png`. The workbench uses
`jolteon/target-gpu/release/jolteon` whenever it is there, so if this check fails, say so in the report and tell the
user to fix the GPU driver, or to remove the `jolteon/target-gpu` folder so the CPU build is used. Do not remove it
yourself.

## 5. Check the result

These are the checks the workbench makes (**What this step needs**, in New model step ③). Each must hold:

| Check | How |
|---|---|
| Forma is built | `forma-directed/target/release/forma` exists |
| forma-ref is built | `forma-directed/target/release/forma-ref` exists |
| Jolteon is built | `jolteon/target/release/jolteon` exists (or `jolteon/target-gpu/release/jolteon`) |
| BoneDry is built | `bonedry/target/release/bonedry` exists |
| hullyeah is built | `hullyeah/target/release/hullyeah` exists |
| The workflow scripts are there | `lit_review.py`, `glb_components.py`, `glb_yaw.py` and `gltf_motion.py` in `forma-directed/workflow/` |
| Python has numpy and Pillow | `python -c "import numpy, PIL"` exits with 0 |
| (for the agent, optional) | `forma-mcp`, `jolteon-mcp` and `hullyeah-mcp` exist beside their programs |

Then run the workflow's own examples, which build, rig and animate a character, a creature and a vehicle with the
engines you built. Make a new temporary folder (see the table above), and in the model-workflow folder:

```
python forma-directed/workflow/examples/run_examples.py <the temporary folder>
```

Expect **7 lines starting with `PASS`** and exit code 0. A `FAIL` line, or `failed: …`, is a failure: stop and report
it. (The creature needs the BoneDry patch of step 3; without it, `creature trot lints clean` fails.)

## 6. Report

Say, in a few lines:

- what was cloned, what was reused (pulled or only fetched), and whether the BoneDry patch was applied or already in;
- what was built, and whether Jolteon has a GPU build that renders;
- the checks of step 5, and the `run_examples` result (how many `PASS`);
- what failed, if anything, and exactly what the user should do about it.

Then the user presses **Check again** under **What this step needs** in the workbench.
