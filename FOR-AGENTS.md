# Setting up the engines for Build in Forma

These are instructions for a coding agent. A user pasted them to you, or the NFGames Workbench started you with them
(**Set up with my agent** in New model, step ③). Follow them in order, on Windows, macOS or Linux, and report at the end.

**Needs forma-directed at or after commit d2466cb** (the one that adds `workflow/patches/`).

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
- **Install nothing system-wide yourself**: not Rust, not Python, not a driver, not build tools. Tell the user what to
  install and how (the link and the exact installer), wait for them to say it is done, then check again. Never run an
  interactive installer yourself. Run nothing as administrator or with `sudo`.
- Commit nothing and push nothing.
- When a step fails, **stop**. Say what failed, with the last lines of its output, and what the user should do. Never
  guess around a failure (another branch, a skipped check, a changed file in an engine). The one exception is BoneDry
  and hullyeah: they rig and finish a model and a build does not need them, so when only their steps fail (the BoneDry
  patch, or building either), skip them, carry on with Forma, forma-ref and Jolteon, and report what was not done.
- Builds take minutes, often longer than a shell tool waits. Do not rely on one long shell call: run each build in the
  background (or with the longest timeout your tool allows) and check on it until it has ended, or run it again when it
  was cut off: cargo carries on where it stopped, so every build command here can be repeated safely.

## Commands on each system

Most commands below are the same everywhere. These are not:

| | Windows (PowerShell, or Git Bash) | macOS and Linux |
|---|---|---|
| Python | `python` | `python3` |
| A program built in `target/release` | `forma-directed\target\release\forma.exe` (Git Bash: `./forma-directed/target/release/forma.exe`) | `./forma-directed/target/release/forma` |
| A new temporary folder (called `<temporary folder>` below) | PowerShell: `$t = Join-Path $env:TEMP "forma-setup-$(Get-Random)"; New-Item -ItemType Directory $t` · Git Bash: `t=$(mktemp -d)` | `t=$(mktemp -d)` |

**Python.** If you were told which Python to use (the workbench passes on its **python** setting when it starts you),
use that program everywhere this file says `python`. Otherwise use `python` on Windows and `python3` elsewhere.

## 1. Check the tools

1. **git**: `git --version`. If it is missing, stop and ask the user to install Git (git-scm.com).
2. **Rust**: `cargo --version`. If it is missing, stop and tell the user to install Rust, then wait for them to say it
   is done. Its installers ask questions, so the user runs them, not you:
   - Windows: `rustup-init.exe` from https://rustup.rs (the "rustup-init.exe (64-bit)" download). It needs the Visual
     Studio C++ Build Tools ("Desktop development with C++", from https://visualstudio.microsoft.com/visual-cpp-build-tools/);
     rustup-init offers to install them.
   - macOS and Linux: `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh` in their own terminal. macOS
     also needs the Xcode command line tools (`xcode-select --install`); Linux needs a C compiler (`build-essential`
     or the like).

   A shell that was open before the install does not see `cargo` yet. Open a new shell, or, in this one, run
   `source "$HOME/.cargo/env"` (macOS, Linux, Git Bash) or `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`
   (PowerShell). Then run `cargo --version` again.
3. **Python 3**: `python --version` (Windows) or `python3 --version` must print `Python 3.`. If not, stop and ask the
   user to install Python 3 (python.org). On Windows, a `python` that opens the Microsoft Store is not Python. On
   macOS, `python3` may be Apple's stand-in, which opens a dialog asking to install the command line tools instead of
   printing a version: if it does, stop and tell the user to install them (or Python from python.org), then check again.
   Then check numpy and Pillow: `python -c "import numpy, PIL"`. If that fails, install them for this user:
   `python -m pip install --user numpy pillow`, and check again. If pip refuses (a Linux Python "externally managed"
   by the system), stop and tell the user: install the system packages (`python3-numpy python3-pil`) or make a virtual
   environment and set it as the workbench's python setting. Never pass `--break-system-packages`.
4. **A GPU for the renderer** (optional, but renders are many times faster with one):
   - Windows and Linux: `vulkaninfo --summary` lists a GPU with Vulkan 1.2 or later: a GPU build. It lists none: no
     GPU build. No `vulkaninfo` at all: you cannot tell, so try the GPU build in step 4; its render check
     says whether it works, and the CPU build is the fallback.
   - macOS: Apple silicon, or `system_profiler SPDisplaysDataType` saying `Metal`: a GPU build.

   Without a GPU everything still works: the renderer runs on the CPU, more slowly. Note which it is for step 4.

## 2. Go to the model-workflow folder

`cd` to the folder that holds the workbench folder. `ls` (or `dir`) there must show the workbench folder (the one with
`FOR-AGENTS.md`). If you are not sure which folder that is, stop and ask. Every command below runs there.

## 3. Get the four repositories

| Folder | Clone from | A reused folder may also have, as a remote |
|---|---|---|
| `forma-directed` | https://github.com/directed-games/forma-directed | `github.com/wrong-nebula/forma` (upstream Forma), or a fork of either |
| `hullyeah` | https://github.com/wrong-nebula/hullyeah | a fork of it |
| `bonedry` | https://github.com/wrong-nebula/bonedry | a fork of it |
| `jolteon` | https://github.com/wrong-nebula/jolteon | a fork of it |

For each, in the model-workflow folder:

- **Not there yet**: `git clone <url> <folder>`, for example `git clone https://github.com/wrong-nebula/jolteon jolteon`.
- **Already there**: reuse it, never delete it or clone over it. First check that it is that repository:
  - `git -C <folder> rev-parse --show-toplevel` must print that folder itself (not the model-workflow folder or
    another one above it). If it fails or prints another folder, it is not a checkout of its own: stop and ask the
    user what it is.
  - `git -C <folder> remote -v` must name the repository of the table, by any remote name (`origin`, `directed`, …):
    its URL, upstream Forma for `forma-directed`, or a fork (the same repository name under another owner). If no
    remote does, stop and ask.

  Then bring it up to date:
  - `git -C <folder> status --short` prints nothing (no local changes): `git -C <folder> pull --ff-only`. If that
    moved the checkout (it printed more than `Already up to date.`), say so in the report.
  - It has local changes, or the pull fails (no upstream branch, not a fast-forward): `git -C <folder> fetch` only,
    and use it as it is. Say so in the report.

Then BoneDry gets the quadruped gait fix, a patch that ships in forma-directed:

1. Is the patch there? `forma-directed/workflow/patches/bonedry-quadruped-gait.patch` must exist. If it does not, the
   forma-directed checkout is too old (older than commit d2466cb): stop and tell the user so.
2. Already in? `git -C bonedry apply --check --reverse ../forma-directed/workflow/patches/bonedry-quadruped-gait.patch`
   succeeds when it is (applied before, or committed on a branch): go on to step 4. When it fails, that is expected
   and only means the patch is not in yet: go on to 3.
3. Apply it: `git -C bonedry apply ../forma-directed/workflow/patches/bonedry-quadruped-gait.patch`.
4. If that fails, do not edit BoneDry by hand and do not build BoneDry: note its output for the report (the patch step
   was not done) and carry on with the rest. Forma, forma-ref and Jolteon do not need it; a build runs without BoneDry.

## 4. Build

Each in its own folder (`cd <folder>`, the command, then `cd ..`):

| Folder | Command | Makes, in `target/release/` |
|---|---|---|
| `forma-directed` | `cargo build --release` | `forma`, `forma-mcp` |
| `forma-directed` | `cargo build --release -p forma-build` | `forma-build`, `forma-ref` |
| `jolteon` | `cargo build --release` | `jolteon`, `jolteon-mcp` |
| `bonedry` | `cargo build --release` (skip it when the patch step was not done) | `bonedry` |
| `hullyeah` | `cargo build --release` | `hullyeah`, `hullyeah-mcp` |

A failed BoneDry or hullyeah build is reported, not a reason to stop: build the others.

On Windows each program ends in `.exe`.

**Jolteon for the GPU**, when step 1 found one or could not tell: in `jolteon`,
`cargo build --release --features gpu --bin jolteon --target-dir target-gpu`. Then, back in the model-workflow folder,
check that it renders on the GPU, into a new `<temporary folder>` (see the table above):

```
# macOS, Linux, Git Bash
./jolteon/target-gpu/release/jolteon eval jolteon/examples/studio_showcase.jolt --backend gpu --out <temporary folder>/gpu.png
# Windows PowerShell
.\jolteon\target-gpu\release\jolteon.exe eval jolteon\examples\studio_showcase.jolt --backend gpu --out <temporary folder>\gpu.png
```

It must exit with 0 and write `gpu.png`. The workbench uses `jolteon/target-gpu/release/jolteon` whenever it is there,
so if this check fails, say so in the report and tell the user to fix the GPU driver, or to remove the
`jolteon/target-gpu` folder so the CPU build is used (the CPU build is the fallback). Do not remove it yourself.

## 5. Check the result

These are the checks the workbench makes (**What this step needs**, in New model step ③). Each must hold:

| Check | How |
|---|---|
| Forma is built | `forma-directed/target/release/forma` exists |
| forma-ref is built | `forma-directed/target/release/forma-ref` exists |
| Jolteon is built | `jolteon/target/release/jolteon` exists (or `jolteon/target-gpu/release/jolteon`) |
| BoneDry is built (for rig and finish, not for a build) | `bonedry/target/release/bonedry` exists |
| hullyeah is built (for rig and finish, not for a build) | `hullyeah/target/release/hullyeah` exists |
| The workflow scripts are there | `lit_review.py`, `glb_components.py`, `glb_yaw.py` and `gltf_motion.py` in `forma-directed/workflow/` |
| Python has numpy and Pillow | `python -c "import numpy, PIL"` exits with 0 |
| (for the agent, optional) | `forma-mcp`, `jolteon-mcp` and `hullyeah-mcp` exist beside their programs |

Then run the workflow's own examples, which build, rig and animate a character, a creature and a vehicle with the
engines you built. Make a new `<temporary folder>` (see the table above), and in the model-workflow folder:

```
python forma-directed/workflow/examples/run_examples.py <temporary folder>
```

Expect **7 lines starting with `PASS`** and exit code 0. A `FAIL` line, or `failed: …`, is a failure: stop and report
it. (The creature needs the BoneDry patch of step 3; without it, `creature trot lints clean` fails. When the patch step
or a BoneDry or hullyeah build was not done, the examples that rig or finish fail too: report them, and that Forma and
Jolteon are ready for a build.)

## 6. Report

Say, in a few lines:

- what was cloned, what was reused (pulled, and whether that moved it, or only fetched), and whether the BoneDry patch
  was applied, already in, or not done (with its output);
- what was built, and whether Jolteon has a GPU build that renders;
- the checks of step 5, and the `run_examples` result (how many `PASS`);
- what failed, if anything, and exactly what the user should do about it.

Then the user presses **Check again** under **What this step needs** in the workbench.
