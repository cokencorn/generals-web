import { defineConfig, type Plugin } from 'vite';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { homedir } from 'node:os';
import { DEFAULT_ASSET_BASE } from '../protocol/src/index.ts';

const ASSETS = process.env.GW_ASSETS ?? join(homedir(), 'Documents/generals-assets');
/** Same rule as the Node server: GW_ASSET_BASE, else local data when present, else the project's asset host. */
const ASSET_BASE = (process.env.GW_ASSET_BASE ?? (existsSync(ASSETS) ? '' : DEFAULT_ASSET_BASE)).replace(/\/+$/, '');

/**
 * Dev-only static serving of extracted game data:
 *   /vfs/<path>   → generals-assets/vfs (lowercase engine paths)
 *   /build/<path> → generals-assets/build (pipeline output: rules, maps)
 * In production the Node server / CDN serves the same URLs.
 */
function gameAssets(): Plugin {
  return {
    name: 'game-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = decodeURIComponent((req.url ?? '').split('?')[0] ?? '');
        if (url === '/config.json') {
          // Same contract as the Node server: GW_ASSET_BASE points the client at a CDN or another asset host.
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-cache');
          return res.end(JSON.stringify({ assetBase: ASSET_BASE }));
        }
        const match = /^\/(vfs|build)\/(.+)$/.exec(url);
        if (!match) {
          return next();
        }
        const root = join(ASSETS, match[1]!);
        const file = normalize(join(root, match[2]!.toLowerCase()));
        if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404;
          return res.end();
        }
        res.setHeader('Cache-Control', 'no-cache');
        createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [gameAssets()],
  server: { port: 5173, proxy: { '/ws': { target: 'ws://localhost:8080', ws: true } } },
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: {
        main: join(import.meta.dirname, 'index.html'),
      },
    },
  },
});
