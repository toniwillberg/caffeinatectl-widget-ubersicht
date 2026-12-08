# CaffeinateCTLW

An [Übersicht](https://github.com/felixhageloh/uebersicht) widget that keeps the Mac awake with `caffeinate`, with timed sessions.

![Screenshot](screenshot.png)

## What it does

- One **Start/Stop** button for the keep-awake session.
- Duration chips: **1h · 4h · 8h · ∞** — clicking one starts (or restarts) the session with that timeout.
- A live countdown in the header; timed sessions end themselves through `caffeinate -t`.
- Clicking a duration while a session runs restarts it with the new timeout.

The widget does not keep any state of its own: every refresh it reads the process table (`pgrep`/`ps`), so the card always reflects reality and survives reloads — a running session reappears after Übersicht restarts, with its remaining time reconstructed from the process start time and its `-t` argument.

## Requirements

- macOS with Übersicht.
- `/usr/bin/caffeinate` (bundled with macOS).

## Install

Copy the `caffeinatectlw-workdir.widget` folder into your Übersicht widgets folder:

```
~/Library/Application Support/Übersicht/widgets/
```

(or use the packaged `CaffeinateCTLW.widget.zip` from `make package`).

## Usage

Click **Start** to keep the Mac awake; click **Stop** to allow sleep again. Duration chips choose how long the session lasts (∞ runs until stopped).

> **Interaction:** Übersicht widgets only receive clicks and hovers while you hold its interaction shortcut. Set it in Übersicht's settings and grant Übersicht Accessibility permission (System Settings → Privacy & Security → Accessibility) — without both, the buttons will not respond.

### Process semantics

The widget owns the keep-awake state of the machine:

- **Start** kills every running `caffeinate` first, then starts its own with the chosen timeout. The card never coexists with another caffeinate process.
- **Stop** kills every `caffeinate` process — including ones started from a terminal or by other tools. This is intentional: it is a single-user machine, and one Stop always means "allow sleep now".
- If several caffeinates are running, the countdown shows when the last one ends (the moment the Mac can sleep again); any session without `-t` shows ∞.

The widget refuses to run as root: as root it would spawn root-owned processes and `pkill` would sweep every user's caffeinate.

## Configuration

`config.json`:

| Key | Default | Meaning |
|---|---|---|
| `top` | `440` | Distance from the top of the screen (px). |
| `left` | `20` | Distance from the left of the screen (px). |
| `width` | `290` | Card width (px, minimum 240). |
| `refreshInterval` | `5000` | Poll interval (ms, minimum 2000). |
| `binary` | `""` | Override for `/usr/bin/caffeinate` (absolute path). |
| `label` | `"CaffeinateCTLW"` | Caption shown in the header. |
| `blur` | `false` | Backdrop blur (opt-in; intermittently broken in Übersicht). |
| `colors.light` / `colors.dark` | white/black | `background`, `foreground`, `backgroundOpacity` per appearance. |
| `colors.accents` | green/amber/red | `running`, `busy`, `broken` accent colors. |
| `fontFamily` | `["system-ui"]` | Font stack; generic families stay unquoted. |
| `fontSize` | `12` | Base font size (8–25). |

## Building

```
make package    # → CaffeinateCTLW.widget.zip (+ sha256)
make verify     # list archive contents + sha256
make clean
```

The archive is byte-identical for identical sources (fixed entry timestamps), so the published checksum stays valid across rebuilds.

## License

MIT — see [LICENSE](LICENSE).
