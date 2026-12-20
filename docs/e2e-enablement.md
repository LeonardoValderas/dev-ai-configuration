# Enabling the browser E2E backend on another machine

> Español: [e2e-enablement.es.md](e2e-enablement.es.md). Both versions state the same authorized
> identity, and a test fails if either one drifts from the code.

How to put a machine in a position to run independent browser validation (`dac-e2e`), and what to expect
when something fails.

It is written around the case that motivated the backend: Clawcito orchestrates from the VPS and
**delegates to Claude Code on Mac Mini Dev**, where Codex, the DAC CLI, the projects and the runs live.
Clawcito has no access to the machine where the image was built and verified, and the VPS stays
orchestration-only: it must not run development code. The same steps apply to any other machine.

Step 0 exists because the first preflight on Mac Mini Dev (2026-12-17) reported the right architecture and
OS but no Podman installed, and stopped without touching DAC, the image or any repository. That is the
expected behaviour: when a precondition is missing, stop and report.

---

## What changed in DAC

`main` is at `7990648`, with two merged PRs:

- **#20** — a browser E2E isolation backend for independent validation.
- **#21** — the authorized image identity became the **digest published in the registry**.

This adds a backend that runs browser journeys (W3C WebDriver, headless Chromium) **inside the gate**, under
its own runner identity (`dac-browser-e2e-validation`), separate from the implementer, the reviewer, the
validator and the npm provisioner.

**Nothing Clawcito already runs changes.** The schema section enters the prompt only when a task has a
`dac-e2e` command; for every other task the prompt is byte-identical. A test asserts this.

---

## Preconditions on the target machine — check BEFORE anything else

1. **Apple Silicon.** The published image is `arm64/linux` only. It does not run on an Intel Mac. If the
   machine is Intel, **stop and report**: a multi-architecture image has to be published, not improvised
   there.
2. **macOS.** The backend is only enabled on `darwin`. On any other platform it returns `E2E_PLATFORM` and
   validation is BLOCKED — it never runs without isolation.
3. **Podman installed**, with a machine running (`podman machine list` must show `Running: true`). The one
   on the build machine is `applehv`; the name does not matter.

Verification commands:

```
uname -m                      # must say arm64
sw_vers -productName          # macOS
podman --version
podman machine list
```

---

## Step 0 — install Podman

### Precondition: the path matters

The backend looks for the binary at **`/opt/homebrew/bin/podman`**, which is where Homebrew puts it on
Apple Silicon. Installed another way, the gate returns `E2E_PODMAN` and BLOCKS validation. If Podman ends
up at a different path, **stop and report** instead of improvising symlinks — a symlink would make the gate
run a binary nobody authorized.

Check that Homebrew exists first:

```
brew --version
```

If it is not installed, **stop and report**. Installing Homebrew is the machine owner's decision, not a step
of this task.

### Install

```
brew install podman
```

### Create and start the machine

These values are not the defaults: they are those of the VM verified on the build machine. Podman's default
memory is 2048 MiB and headless Chromium is tight with that, so match what was tested.

```
podman machine init --cpus 2 --memory 3072 --disk-size 20 dac-builder
```

```
podman machine start dac-builder
```

`podman machine init` downloads the VM base image: it uses the network, and it is provisioning, not
validation. Validation always runs with `--network none`.

### Verify

```
podman machine list
podman info --format '{{.Host.Arch}} {{.Version.Version}}'
which podman
```

Expected: the machine `Running: true`, architecture `arm64`, and `which podman` returning
`/opt/homebrew/bin/podman`.

### Podman's version

The image was built and published with **podman 5.2.0** on an `applehv` VM with 2 CPUs / 3072 MiB / 10 GiB.
Mac Mini Dev provisioned it with **podman 6.2.1** — a major version apart — and got the expected image id,
so pulling and verifying the identity does not depend on Podman's version. That is consistent with the
design: the gate checks the image identity, not the toolchain that fetched it.

What a newer Podman has not been shown to do yet is RUN the gate. If a journey fails there while the
identity matched, Podman's version is a reasonable suspect and should be reported.

Only then continue with the steps below.

---

## Steps

### 1. Update DAC

`git pull` `main` in the DAC checkout the machine uses. Confirm it is at `7990648` or later.

### 2. Pull the authorized image

The package is **public**: no `podman login` and no credentials are needed.

```
podman pull ghcr.io/leonardovalderas/dac-e2e-runner@sha256:aa9000b02734a1459dca21100a8dc87317e3bdc3fc41a8fccfcb27bc50c684c5
```

### 3. Verify the identity

```
podman image inspect ghcr.io/leonardovalderas/dac-e2e-runner@sha256:aa9000b02734a1459dca21100a8dc87317e3bdc3fc41a8fccfcb27bc50c684c5 --format '{{.Id}}'
```

It must print **exactly**:

```
51bc858ee141bb570b3872d7f359246cffc7be2135012482ce57dfae5cd65e05
```

If it does not match, **stop**. Do not rebuild the image to "fix" it: rebuilding does not reproduce this
identity (measured: a `--no-cache` rebuild yields a different id). Report and wait.

---

## How a task uses it

A task that wants browser evidence needs two things in its contract, **through the authorized path**
(`dac sdd apply`, with its envelope and receipt), never by editing the JSON by hand:

1. The journeys file declared in `scope.allowed_paths` and in the task's `paths`.
2. A command in `validation_commands` of exactly this shape:

```
dac-e2e --app <build-directory> --spec <spec-path>
```

Both paths are **workspace-relative**. The backend accepts no absolute paths, no `..` and no other flags:
argv is rebuilt from validated parts and is never passed through to podman as-is.

If the app needs a build, the build command goes **earlier** in the list (`npm run build`, for example), so
that `dist` exists when the browser runs.

The journeys schema travels in the implementer's prompt whenever that command exists, so the implementer
knows the shape it must produce. The available operations are: `navigate`, `tap`, `keys`, `resize`,
`expect_display`, `expect_no_hscroll`, `expect_buttons`, `expect_focused`.

---

## Expected failure behaviour (everything fails closed)

| situation | result |
|---|---|
| image absent or different id | `E2E_IMAGE`, validation BLOCKED, names what to pull |
| unsupported platform | `E2E_PLATFORM`, BLOCKED |
| podman missing | `E2E_PODMAN`, BLOCKED |
| browser command with no backend | `NO_BROWSER_BACKEND`, BLOCKED — never skipped |
| invalid spec | the runner returns a structured error with each problem and its location |

In no case is the command run outside the isolation.

---

## Limits — what this backend does NOT evidence

A headless browser proves none of this, and the gate declares it on every criterion
(`browser_journeys_not_evidenced`):

physical devices · real assistive technology · real browser zoom · physical keyboards · HTTPS publication ·
hosting provider logs · legal review · rollback rehearsal · maintenance

Those criteria stay **UNVERIFIED** even when every journey passes. They must not be closed with automated
evidence.

---

## Prohibited

- Adding `--no-sandbox` to Chromium for any reason. If something fails, it fails closed.
- Adding `--cap-drop ALL` to the container: it breaks Chromium's own sandbox (measured:
  `Check failed: sys_chroot(...) == 0`). The container already runs with `CapEff 0`, `CapPrm 0`,
  `NoNewPrivs 1` and an active seccomp filter.
- Rebuilding the image to resolve an identity mismatch.
- Deleting the authorized version from the registry: the gate would block on every machine.
- Modifying or cleaning audited worktrees and runs.
- Declaring a task complete because the journeys passed, without independent review.

---

## What to report back

1. The machine's architecture and macOS version.
2. The id returned by `podman image inspect` (matching or not).
3. If a `dac review` was run on a task with a `dac-e2e` command: the review id, the `validation_result`, and
   the `backends` block of the validation record.

---

## What is verified and what is not

On the machine that built and published the image: with every local copy deleted the gate BLOCKS and names
what to pull; after `podman pull` by digest the image id is identical; and 25 of 25 reference journeys pass
**against the pulled image**, not the built one. Anonymous registry access is confirmed.

On a second machine (Mac Mini Dev, arm64, macOS 27.3, podman 6.2.1, 2026-12-20): with Podman freshly
installed and no image built there, `podman pull` by digest returned the expected id. **Provisioning on a
second machine is verified.**

Not verified: running the gate on that second machine. No `dac review` with a `dac-e2e` command has been
executed there, so no validation record from it exists. Provisioning proves the artifact arrives intact; it
does not prove headless Chromium runs under that VM's resources, or that the binary sits where the backend
looks for it.
