# Asset Forge

Asset Forge is a local PNG artwork pipeline for game projects:

```text
Name + optional guidance + output folder + style + Flux model
  → Gemma writes the image prompt
  → Flux creates a PNG
```

It runs entirely on your Mac or PC. Prompts and generated PNGs do not leave
the machine.

Forge generates against a reserved hot-magenta (`#FF00FF`) canvas, then removes
that canvas and its anti-aliased edge pixels. The prompt forbids pink/magenta
in the subject, so white highlights, teeth, and metal details stay intact. The
saved PNG is ready for Unity sprite import without a white fringe.

To update previously generated Forge artwork, run this from the target game
root:

```bash
node ./tools/svg-generator/scripts/make-recorded-pngs-transparent.mjs
```

It changes only older white-background PNGs listed in that project’s Asset Forge history.
Each recorded PNG is processed once per transparency-rule version, so rerunning
the command does not repeatedly erode an already cleaned sprite.

## What the browser tool does

Open the local Forge page, enter an artwork name such as **Minotaur**, choose
the project output folder, a style, and a Flux model, then select **Generate
PNG**. Flux Klein 9B is the default quality model; Flux Klein 4B is available
when faster iteration matters more than fine detail. The file name is made
safely from the name (`minotaur.png`).

To create several assets, enter a comma-separated list—for example
`Minotaur, Phoenix, Leviathan`. Forge validates the complete list, then queues
one PNG job per name in that order (up to 20 at once).

Add optional prompt guidance in brackets. Commas inside the brackets stay with
that artwork rather than splitting the queue:

```text
Mika (blue clothing, child, red hair, shield and sword), Jude (flower girl, teenager, curly ginger hair, dragon tattoo)
```

This creates `mika.png` and `jude.png`. The bracketed text is included in the
prompt but not the filename. Forge displays the saved guidance, asset type,
and model in both the queue and the gallery/history.

Jobs are queued: Gemma, Flux or Qwen, and saving run one at a time. The queue
shows the current stage, asset type, model, prompt guidance, final output
location, failures, and a hover preview of completed PNGs. Failed jobs have a
**Rerun** button that repeats the exact original job. **Clear completed &
failed** removes only finished queue records; it never deletes PNGs or active
jobs.

The current queue and job statuses are saved in `.asset-forge-queue.json` in
the target project. Refreshing the browser is safe. After restarting Forge,
queued jobs resume in their original order; a job that had already saved its
PNG is recovered as complete rather than generated twice.

Each gallery card has **Regenerate PNG**. It queues a fresh attempt with the
same name, description, output folder, style, and Flux model, while retaining
the existing PNG until the replacement has been saved.

Original artwork in the **Summons** folder also has **Create 3 Qwen poses**.
It queues `charge`, `attack`, and `exit` PNGs using Qwen Image Edit with the
original PNG as the image reference. This preserves a summon’s identity much
better than Flux-only generation, but runs one pose at a time and typically
takes 10–15 minutes per pose on this Mac. Poses are saved beside the
original—for example,
`minotaur-charge.png`, `minotaur-attack.png`, and `minotaur-exit.png`.

Every request includes a square-canvas composition rule: the complete subject
is centred, its longest dimension targets 88% of the canvas, and a 6% margin
is reserved at every edge. This keeps generated assets consistently large
without clipping them.

## Requirements

- Node.js 20 or newer
- Install Forge's local dependencies once after cloning or updating the
  submodule:

  ```bash
  cd tools/svg-generator
  npm install
  cd ../..
  ```
- [Ollama](https://ollama.com/), running locally
- A Flux image model and Gemma prompt model:

  ```bash
  ollama pull gemma4:12b
  ollama pull x/flux2-klein:9b
  ollama pull x/flux2-klein:4b
  ```
- Qwen pose generation is optional. It uses a locally installed Python Qwen
  Image Edit runtime in `.venv-qwen-image-edit/`; it is not an Ollama model.
  The first model download is approximately 54 GB.

## Use it as a Git submodule

From a game project:

```bash
git submodule add git@github.com:jakowicz/svg-generator.git tools/svg-generator
```

Add this script to that game's `package.json`:

```json
{
  "scripts": {
    "asset:forge": "node ./tools/svg-generator/scripts/asset-forge.mjs"
  }
}
```

Then run:

```bash
npm run asset:forge
```

Open the local address printed in the terminal, normally
`http://127.0.0.1:4177`.

The server intentionally binds to loopback only. It is not exposed to your
local network.

## Run with Docker Compose

Asset Forge includes its own long-running `compose.yml`. It runs Forge in
Docker while leaving Ollama on the host, so Ollama continues to use its
existing local model store and GPU configuration.

From this tool's directory:

```bash
cd tools/svg-generator
docker compose up -d --build asset-forge
```

Open `http://localhost:4177`. The service restarts automatically after Docker
starts. Check its status and logs with:

```bash
docker compose ps asset-forge
docker compose logs -f asset-forge
```

If the previous macOS LaunchAgent is still serving Forge on port 4177, retire
it once before starting the Compose service:

```bash
launchctl bootout gui/$(id -u)/com.jakowicz.imggen
```

The parent game-project root is mounted at `/workspace`, preserving Forge's
queue and history files. By default its `public/assets/svg` directory is also
mounted as the artwork root, allowing the gallery to read existing artwork and
write new PNGs. If artwork lives elsewhere, create a `.env` file beside this
Compose file with its absolute host path before starting Compose:

```dotenv
ASSET_FORGE_ARTWORK_DIR=/absolute/path/to/artwork
```

That directory is mounted at `/workspace/public/assets/svg`, so the existing
`asset-forge.config.json` output-folder paths continue to work unchanged. On
Docker Desktop for macOS, `host.docker.internal` reaches the local Ollama API.
For a different Ollama endpoint, set `OLLAMA_API_URL` in the same `.env` file.

## Persistent macOS service

For Emberhold, Asset Forge can run as a macOS user LaunchAgent. It starts when
you log in and restarts if the server exits. The installed service is named
`com.jakowicz.imggen` and is available at:

```text
http://imggen.local:4177/
```

Its `imggen.local` hostname requires this one-time administrator command:

```bash
sudo /bin/zsh -lc "grep -qE '(^|[[:space:]])imggen\.local([[:space:]]|$)' /etc/hosts || printf '\n127.0.0.1 imggen.local\n' >> /etc/hosts"
```

Useful service commands:

```bash
# Inspect it
launchctl print gui/$(id -u)/com.jakowicz.imggen

# Stop it for the current login session
launchctl bootout gui/$(id -u)/com.jakowicz.imggen

# Start it again
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.jakowicz.imggen.plist
launchctl kickstart -k gui/$(id -u)/com.jakowicz.imggen

# Follow logs
tail -f ~/Library/Logs/ImgGen/asset-forge.log
tail -f ~/Library/Logs/ImgGen/asset-forge-error.log
```

The checked-in LaunchAgent definition is
`macos/com.jakowicz.imggen.plist`. Its workspace and Node paths are specific to
this Emberhold Mac installation; adapt them before installing it in another
project.

## Output folders and styles

The generator discovers immediate subfolders in the first existing standard
asset root:

- `public/assets/svg`
- `assets/svg`
- `public/assets`
- `assets`
- `src/assets`

Those folders become the Output folder options. Without configuration it uses
the generic **Default game artwork** style.

For controlled labels, prompt categories, and project-specific styles, add
`asset-forge.config.json` at the game project root:

```json
{
  "outputFolders": [
    {
      "id": "summons",
      "label": "Summons",
      "path": "public/assets/svg/summons",
      "category": "a summon creature"
    }
  ],
  "styles": [
    {
      "id": "my-game",
      "label": "My game",
      "prompt": "clean hand-painted fantasy artwork, strong silhouettes, rich restrained colours and bold dark outlines"
    }
  ]
}
```

`path` must be relative to the game project root. Forge only writes to a
configured or discovered project folder; it does not accept arbitrary output
paths from the browser.

The selected style’s exact instruction is visible below the Style selector and
is included when Gemma creates the Flux prompt.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `ollama` cannot be started | Install Ollama, start it, then run the `ollama pull` commands above. |
| Gemma or Flux model is missing | Pull the exact model shown above, or update the tool’s configured defaults. |
| Qwen pose generation says it is unavailable | Install the local Qwen Image Edit Python runtime; it is separate from Ollama and needs its model cache. |
| No output folders appear | Create one of the standard asset roots with a subfolder, or add `asset-forge.config.json`. |
| An artwork name already exists | Choose a different name; Forge protects existing PNG files from accidental replacement. |
| The page does not update after a change | Stop the process with `Ctrl+C`, run `npm run asset:forge` again, then reload the browser page. |

## Repository layout

```text
scripts/asset-forge.mjs            Local queue server and Ollama PNG pipeline
scripts/qwen-image-edit.py          Local Qwen Image Edit bridge for summon poses
tools/asset-forge/index.html       Local browser interface
tools/asset-forge/README.md        Project configuration reference
macos/com.jakowicz.imggen.plist     Emberhold macOS LaunchAgent definition
```
