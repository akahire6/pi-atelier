# Install Pi

Pi Atelier does not include an agent of its own. It starts the [Pi coding agent](https://pi.dev) in RPC mode
(`pi --mode rpc`) and shows everything Pi does. Install Pi **1.0.2 or newer** on the machine where your files
are. With Remote - SSH, WSL or a dev container, that is the remote side.

macOS and Linux:

```sh
curl -fsSL https://pi.dev/install.sh | sh
```

Windows (PowerShell):

```powershell
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

Or with npm (Node.js 22.19 or newer):

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Check it with `pi --version`.

Pi Atelier looks for `pi` on your `PATH`, in the usual install locations and through your login shell. If it
still cannot find Pi, set **Pi Atelier › Pi: Path** (`piAtelier.pi.path`). This step completes on its own once Pi
is found.

Pi Atelier uses Pi's own files in `~/.pi/agent` (models, settings, sessions, MCP servers), so the Pi CLI and the
chat see the same setup. It never changes those files without showing you a diff first.
