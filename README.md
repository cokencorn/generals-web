# Generals Web

**A faithful, browser-based multiplayer port of *Command & Conquer™: Generals – Zero Hour*. It is built from the source code Electronic Arts released under GPL v3, using the community-maintained [TheSuperHackers/GeneralsGameCode](https://github.com/TheSuperHackers/GeneralsGameCode) as its engine reference.**

> [!IMPORTANT]
> This is an unofficial community project. It is **not affiliated with, endorsed by, or supported by Electronic Arts Inc.**
> This repository holds code only. The game data (models, textures, maps, audio) is served separately from the project's asset host, **https://generals.mooo.com/cdn**. See [Game data](#1-get-the-game-data).

| | |
|---|---|
| **Play** | **https://generals.mooo.com** (any browser with WebGL2, nothing to install) |
| **Default asset CDN** | **https://generals.mooo.com/cdn** (used automatically by every checkout without local game data) |

The steps below are only for contributors working on the code.

---

## Our goal: the original game, in the browser

This project has one goal: **play the original Zero Hour (retail 1.04) in a web browser.** That means the same units, numbers, rules, maps, look and sound as the original. We are not making a remake, a "reimagining" or a balance mod.

The guiding rules:

1. **The original engine is the specification.** All gameplay behaviour is ported from the C++ engine (see [Engine reference](#engine-reference)) and driven by the game's own INI data. Where they disagree with "what feels right," the original wins.
2. **Retail behaviour is preserved, quirks included.** If Zero Hour 1.04 behaves a certain way, so should we. Changes that alter gameplay (bug fixes, balance, new features) go into an opt-in *mod layer*, never into the default game.
3. **The original assets are used as they are.** Models (W3D), textures, maps, audio and UI are loaded from the player's own installation and converted for the web. They are never redrawn or substituted.
4. **Mods come later, and stay separate.** Extended and modded versions are welcome in the future, but they build *on top of* a faithful base game and never replace it.

## What it is

| Package | What it does |
|---|---|
| [`packages/sim`](packages/sim) | Deterministic lockstep game simulation (TypeScript), ported from the original `GameLogic`: objects, weapons, locomotors, pathfinding, special powers, upgrades, projectiles. |
| [`packages/client`](packages/client) | [three.js](https://threejs.org/) client: W3D model and animation rendering, terrain, water, particle/FX systems, fog of war, HUD and control bar, audio, EVA. Also includes model, FX and audio viewers for development. |
| [`packages/server`](packages/server) | Node.js server (plain WebSockets via [`ws`](https://github.com/websockets/ws)): serves the client and game data, runs the lobby, and relays matches. The server never simulates. It stamps player commands into turns, and clients compare state hashes to detect desyncs. Started matches run in game worker processes, one per CPU core (see [Scaling](#scaling-across-cpu-cores)). |
| [`packages/protocol`](packages/protocol) | Binary wire protocol shared by client and server. |
| [`tools/asset-pipeline`](tools/asset-pipeline) | Reads the game's `.big` archives and converts maps, INI rules, UI, textures (KTX2) and audio into web-ready formats. |
| [`tools/deploy`](tools/deploy) | Builds a content-addressed asset set for CDN hosting. |

### Current status

Early but playable: up to 8 players in multiplayer skirmish as **USA, China or GLA** (generals' sub-factions not yet), on supported multiplayer maps.

Not yet started or incomplete: campaign, generals' challenge, sub-faction generals, AI opponents, replays, full shell/menu UI, and parts of the original module set.
See the [issue tracker](../../issues) for the up-to-date list. *(Maintainers: keep this section current.)*

## Requirements

- **Node.js 24+** (the repo runs TypeScript directly through Node's built-in type stripping)
- A browser with **WebGL2**
- **Game data**: loaded from the project's asset host automatically, or built yourself from a Generals + Zero Hour install (see below)

## Getting started

### 1. Get the game data

Game data never goes into this repository. Use whichever of these suits you:

| Option | How |
|---|---|
| **Project asset host (default)** | Nothing to do. When there is no local asset folder, the server and the Vite dev client load the data from the project's asset host, `https://generals.mooo.com/cdn` (`DEFAULT_ASSET_BASE` in `packages/protocol/src/index.ts`). |
| **Asset repository** | Clone the asset set into `./assets` (git-ignored). The server and the tests find it there: `GW_ASSETS=./assets npm start`. Ask a maintainer for access. |
| **Build it yourself** | Extract and convert the archives from a Generals + Zero Hour install, as described below. You need this to work on the asset pipeline or on maps not yet in the asset set. |

#### Building the data from a game install

Both the base game and Zero Hour archives are needed, because Zero Hour loads data from Generals. The tools read them from `~/Documents/generals-assets` by default:

```
~/Documents/generals-assets/
└── raw/
    ├── zh/<any-folder>/        ← Zero Hour .big files from your install
    └── generals/<any-folder>/  ← Generals .big files from your install
```

`GW_ASSETS` overrides that location for the server, the client dev server and the deploy tool. Some pipeline scripts still use the default path only, and making all of them honour `GW_ASSETS` is a good first contribution.

Then build:

```bash
npm install
npm run assets          # extract archives → vfs/, then build maps, rules, UI, audio, textures
```

The extract step follows the original engine's archive precedence: Zero Hour archives first, then Generals, and the first archive that has a file wins. That mirrors `Win32BIGFileSystem::init()`.

### 2. Run

```bash
npm install
npm run dev:server      # game server + relay on http://localhost:8080
npm run dev:client      # Vite dev client (hot reload), proxies /ws to the server
```

With no local data this uses the project's asset host. For local data, prefix it, e.g. `GW_ASSETS=./assets npm run dev:server`. Open the client, create a room, and open a second browser tab to join it.

Useful commands:

| Command | Purpose |
|---|---|
| `npm run typecheck` | Type-check the whole monorepo |
| `npm test` | Run the test suites (see [Tests](#tests)) |
| `npm run build` | Production client build |
| `npm start` | Run the server without file watching |

Server environment variables: `PORT`, `GW_ASSETS`, `GW_MAP` (default map for new rooms), `GW_MAPS` (maps offered in the lobby), `GW_ASSET_BASE` and `GW_CORS` (see below), `GW_WORKERS` (see below), `GW_SPEED`.

### Scaling across CPU cores

The server is one **lobby process** plus **game workers**:

```
browser ──/ws────▶ lobby process   HTTP, game data, game browser, rooms until they start
        ──/ws/2──▶ game worker 2   started matches: turn clock, command relay, desync checks
```

- When the host starts a match, the lobby hands it to the **least loaded worker**. The `start` message tells each browser the worker's socket path (`/ws/<n>`). The browser connects there, sends `attach` with its seat token, and plays over that socket.
- **Everything stays on one public port.** The lobby accepts the WebSocket upgrade and passes the raw connection to the worker, then is out of the data path. Caddy, nginx and the Vite dev proxy need no extra configuration.
- **Reloading mid-match** reconnects straight to the worker and replays the match, as before.
- **If a worker crashes**, the lobby restarts it and closes its matches. Those players land back in the lobby.
- `GW_WORKERS` sets the number of workers: the default is CPU cores − 1, at most 8. `GW_WORKERS=0` runs matches inside the lobby process, as in earlier versions.

On a 4-vCPU server that means 3 game workers, plus the lobby and the HTTPS proxy on the remaining core.

### Tests

`npm test` runs every `*.test.ts` with Node's built-in test runner. Extra options pass through, e.g. `npm test -- --test-name-pattern=guard`.

Some tests read game data: rules, maps and models. They look for it in `GW_ASSETS`, then in `./assets` (git-ignored), then in `~/Documents/generals-assets`. Without game data, those test files are skipped with a notice, and the rest still run. The rule-dependent tests expect the test asset set (Tournament Desert scope), so the most reliable setup is a clone of the asset set in `./assets`.

### Asset sources

Game data can come from your own disk, another machine, or a CDN. You switch with one setting:

| Where the assets are | How to run |
|---|---|
| **Project asset host** `https://generals.mooo.com/cdn` (default without local data) | `npm start`. Used when `GW_ASSETS` (default `~/Documents/generals-assets`) does not exist and `GW_ASSET_BASE` is not set. |
| **This machine** | `npm start` serves `GW_ASSETS` itself when that folder exists. `GW_ASSET_BASE=` (empty) forces local. |
| **Another machine or game server** | `GW_ASSET_BASE=http://192.168.1.20:8080 npm start`. Any game server can act as the asset host for others. |
| **Any static host** (S3, nginx, R2, …) holding a copy of the `generals-assets` folder | `GW_ASSET_BASE=https://assets.example.com npm start` |
| **CDN bundle** from `npm run publish:cdn` (content-hashed, brotli, immutable caching) | `GW_ASSET_BASE=https://dxxxx.cloudfront.net npm start` |

The client detects which kind of host it is: if `asset-manifest.json` exists there, it uses the hashed bundle; otherwise it treats the host as a plain mirror of the folder. The same `GW_ASSET_BASE` works with `npm run dev:client`.

Requirements for a remote asset host:

- **CORS.** The host must send `Access-Control-Allow-Origin` for the game's origin. Game servers already do (`GW_CORS`, default `*`; set it to an origin to restrict it, or to an empty string to turn it off).
- **A map index.** The lobby reads its map list from `build/maps/index.json`. `npm run assets:map` writes it, and `npm run assets:map-index` regenerates it for maps that are already built.
- **Lowercase paths.** A static host must store files with the lowercase names the pipeline writes.

### Publishing to object storage (Hetzner, AWS S3, any S3-compatible store)

`npm run publish:cdn` builds the optimised bundle and uploads it. It only uploads files not already in the bucket, and uploads the manifest last, so players never see a half-finished update.

```bash
export AWS_ACCESS_KEY_ID=…  AWS_SECRET_ACCESS_KEY=…      # Hetzner: Object Storage → S3 credentials
GW_ASSETS=/path/to/generals-cdn GW_MAPS=tournament-desert \
  npm run publish:cdn -- --upload --bucket <bucket> --hetzner fsn1 --cors https://<game-origin>
```

| Flag | Meaning |
|---|---|
| `--hetzner fsn1` | Hetzner location (`fsn1`, `nbg1`, `hel1`). Short for `--endpoint https://fsn1.your-objectstorage.com --region fsn1`. |
| `--region R` | AWS S3 region (when not using `--hetzner`). |
| `--endpoint URL` / `--path-style` | Any other S3-compatible store. |
| `--cors ORIGIN` | Also sets the bucket's CORS rule. Use the game server's origin, or `*`. |
| `--prefix P/` | Upload under a folder inside the bucket. |
| `--no-music` | Leave out the music tracks. |

When it finishes, it prints the `GW_ASSET_BASE` to give the game server.

### Self-hosting the asset CDN on a game server

The project's own host runs the game server and the asset CDN on one machine, with Caddy in front:

```bash
GW_ASSETS=/srv/generals-web/assets node tools/deploy/publish.ts --static --out /srv/generals-web/cdn
cp tools/deploy/Caddyfile /etc/caddy/Caddyfile && systemctl reload caddy    # /cdn/* → files, rest → game server
GW_ASSET_BASE=http://<host>/cdn npm start
```

To update the CDN after pushing to the asset repository, run `ssh -A root@<host> /srv/generals-web/app/tools/deploy/update-cdn.sh` from a machine whose SSH agent holds a GitHub key with access to it. The server pulls the repo and rebuilds only what changed, and players get the new set on their next page load.

`--static` writes the same content-hashed set as `publish:cdn`, but keeps each compressed file next to an uncompressed copy (`x.w3d` + `x.w3d.br`), so the web server can send brotli to browsers that accept it and plain files to the rest. Browsers only accept brotli over HTTPS. Set `GW_SITE` for the caddy service to a domain name (or `<ip-with-dashes>.sslip.io` without one) and Caddy turns on HTTPS by itself.

To deploy the code, run `tools/deploy/deploy.sh [root@host] [git-ref]` from a checkout. It uploads the ref (default `origin/main`), installs and builds it next to the running copy, then swaps it in, reloads Caddy and restarts the game server. Running matches end when the server restarts, so deploy between games. The previous copy stays in `app.old` for a rollback.

> [!NOTE]
> On Hetzner, make the bucket **public** so browsers can read the files. Public Hetzner buckets still deny listing, so the contents can't be browsed.

## Engine reference

We port from **[TheSuperHackers/GeneralsGameCode](https://github.com/TheSuperHackers/GeneralsGameCode)**, the actively maintained community fork of EA's release, and follow its **retail-compatible code paths**.

Why this fork rather than EA's archive:

- It builds and runs on modern compilers (VS2022, C++20, Linux through Docker). That means you can step through the real engine in a debugger and compare it with our port.
- Its default build stays **CRC-compatible with retail Zero Hour 1.04**: it can play retail multiplayer and replays without desyncing. Every change that would alter gameplay is guarded by macros such as `RETAIL_COMPATIBLE_CRC`, `RETAIL_COMPATIBLE_AIGROUP` and `RETAIL_COMPATIBLE_PATHFINDING`, all of which are on by default. CI replays recorded retail games against each build to prove it.
- Their crash and memory-safety fixes help us understand what the original code *meant*, without changing what it *does*.
- Every change they make is tagged in the code (`// TheSuperHackers @bugfix ...`), so original EA code and community changes are easy to tell apart.

How to use it:

| Situation | Rule |
|---|---|
| Code behind `RETAIL_COMPATIBLE_*` / `#if RETAIL_COMPATIBLE_CRC` | Port the **retail** branch, the one compiled in by default. |
| `@fix`, `@refactor`, `@performance`, `@build`, `@info` | Fine to follow. These change nothing a player can notice. |
| `@bugfix` that only prevents a crash, hang or undefined behaviour | Fine to follow. The player sees the game keep working, not a change in behaviour. |
| `@bugfix` that changes what the player sees or plays, or any `@tweak` / `@feature` | Do not port it into the base game. Keep the retail behaviour. It may become a mod-layer option later. |
| In doubt, or the fork and EA disagree | [electronicarts/CnC_Generals_Zero_Hour](https://github.com/electronicarts/CnC_Generals_Zero_Hour) (archived, read-only) is the final word on original behaviour. |

Game data always comes from the player's **retail** archives. Community data patches such as [GeneralsGamePatch](https://github.com/TheSuperHackers/GeneralsGamePatch) are not part of the base game.

## Contributing

Contributions are very welcome, especially from people who know the original engine or game data.

**Before you start**

- Pick an issue or open one describing what you want to port. That avoids two people doing the same work.
- Read the [Engine reference](#engine-reference) section above. Engine questions are best discussed with the C++ community on TheSuperHackers' [Discord](https://www.community-outpost.com/discord). Please keep web-port questions in this repo's issues.

**Fidelity rules (please read)**

- **Port, don't invent.** Each behaviour should trace back to the engine or INI data. Name the original class or function in a comment, e.g. `/** Damage::IsHealthDamagingDamage: ... */`, so reviewers can check it.
- **Data over code.** If the original reads a value from INI, read it from INI. Don't hard-code unit stats.
- **Determinism is sacred.** The sim runs in lockstep on every client. Inside `packages/sim`, use the deterministic helpers in `dmath.ts` and the seeded `Rng`. Never use `Math.random()`, `Date`, wall-clock time, or iteration order that can differ between machines.
- **No gameplay changes in the base game.** Balance tweaks, bug fixes that change gameplay, and new features belong behind a mod/option flag.
- **Compare against the real game.** For visual or gameplay work, include a side-by-side screenshot or clip against retail Zero Hour 1.04 in your PR.

**Pull requests**

- Keep PRs focused. Make sure `npm run typecheck` passes.
- **Never commit game assets**, extracted files or anything derived from them (models, textures, audio, maps, INI dumps). Assets are EA's copyrighted material and are not covered by the source-code license.
- By contributing, you agree that your contribution is licensed under this project's license (below).

## Legal

### License

This project is a derivative of the Command & Conquer Generals / Zero Hour source code that Electronic Arts released under the **GNU General Public License v3, with additional terms under GPL section 7**. It also draws on TheSuperHackers' GPL v3 fork of that code, which carries the same terms. This project is therefore distributed under the same license. See [LICENSE.md](LICENSE.md).

The additional terms in short (the full text is in LICENSE.md):

- **No trademark rights** are granted in "Command & Conquer" or any other EA trademark. This project may not use EA trademarks as its own branding or claim any affiliation with EA.
- **Modified versions must be marked as modified** and must not be presented as the original program.
- The copyright notice and these terms must go with every copy.

### Game assets

The GPL release covers **source code only**. All game assets (art, models, textures, audio, music, video, maps, text) remain the copyrighted property of Electronic Arts Inc. They are not part of this repository and are not covered by its license. The project's asset host serves them separately.

### Trademarks

Command & Conquer, Command & Conquer Generals, Zero Hour, and EA are trademarks of Electronic Arts Inc. in the U.S. and/or other countries. They are used here only to describe what this project is compatible with.

## Acknowledgements

- **Electronic Arts**, for releasing the Generals and Zero Hour source code to the community in February 2025.
- **The original Westwood Studios / EA Pacific team**, who made the game.
- **[TheSuperHackers](https://github.com/TheSuperHackers)** and the wider C&C community, for years of work keeping Generals alive.
- [three.js](https://threejs.org/) and the [Basis Universal](https://github.com/BinomialLLC/basis_universal) transcoder.
