import * as THREE from 'three';
import {
  FACTION_CHOICES,
  MAX_PLAYERS,
  PLAYER_COLOR_NAMES,
  PLAYER_COLORS,
  STARTING_MONEY_CHOICES,
  type FactionChoice,
  type MapInfo,
  type RoomState,
  type RoomSummary,
} from '@gw/protocol/index.ts';
import { decodeMap, type MapJson } from '@gw/sim/map.ts';
import { Connection, type NetMessage } from './net.ts';
import { runGame, type EarlyMessages } from './game-client.ts';
import { assetSourceInfo, fetchJson, setAssetOverride, type AssetSourceInfo } from './data.ts';
import { renderMapPreview } from './minimap.ts';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

const FACTION_INFO: Record<FactionChoice, { name: string; color: string }> = {
  Random: { name: 'Random', color: '#b8a878' },
  FactionAmerica: { name: 'USA', color: '#3b7bff' },
  FactionChina: { name: 'China', color: '#e0403a' },
  FactionGLA: { name: 'GLA', color: '#4fbf4a' },
};

const hud = document.getElementById('hud')!;
const lobby = document.createElement('div');
lobby.className = 'lobby';
hud.appendChild(lobby);

/**
 * Dev conveniences: `?autoready&faction=FactionGLA[&map=slug]` joins the first open game (or
 * hosts one), picks the faction, readies up, and the host starts once everyone is ready.
 */
const params = new URLSearchParams(location.search);
const autoReady = params.has('autoready');
const wantedFaction = params.get('faction') as FactionChoice | null;
const wantedMap = params.get('map');
let autoJoined = false;
let autoSeated = false;

let maps: MapInfo[] = [];
let rooms: RoomSummary[] = [];
let room: RoomState | null = null;
let mySlot = -1;
let creating = false;
let errorText = '';
let errorTimer: ReturnType<typeof setTimeout> | undefined;

const REJOIN_KEY = 'gw.rejoin';
/** WebSocket path of the game worker running our match (absent when the lobby process runs it). */
const REJOIN_WS_KEY = 'gw.rejoin.ws';

function rejoinToken(): { token: string; ws: string | null } | null {
  try {
    const token = sessionStorage.getItem(REJOIN_KEY);
    return token ? { token, ws: sessionStorage.getItem(REJOIN_WS_KEY) } : null;
  } catch {
    return null;
  }
}

function setRejoinToken(token: string | null, ws?: string): void {
  try {
    if (token) sessionStorage.setItem(REJOIN_KEY, token);
    else sessionStorage.removeItem(REJOIN_KEY);
    if (token && ws) sessionStorage.setItem(REJOIN_WS_KEY, ws);
    else sessionStorage.removeItem(REJOIN_WS_KEY);
  } catch {
    // Rejoin after reload is a convenience.
  }
}

/** Only game worker paths the server could have handed out. */
const isWorkerPath = (ws: string | null | undefined): ws is string => typeof ws === 'string' && /^\/ws\/\d+$/.test(ws);

function storedName(): string {
  try {
    return localStorage.getItem('gw.name') ?? '';
  } catch {
    return '';
  }
}

function storeName(name: string): void {
  try {
    localStorage.setItem('gw.name', name);
  } catch {
    // The stored name is only a convenience.
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const mapName = (slug: string): string => maps.find((m) => m.slug === slug)?.name ?? slug.replace(/-/g, ' ');
const hex = (c: number): string => `#${c.toString(16).padStart(6, '0')}`;

function showError(text: string): void {
  errorText = text;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    errorText = '';
    const el = lobby.querySelector('.lobby-error');
    if (el) el.textContent = '';
  }, 4000);
}

// ---------------------------------------------------------------------------------------
// Map previews (the map.json is the same file the game loads, so it is cached for later)
// ---------------------------------------------------------------------------------------

const previews = new Map<string, Promise<HTMLCanvasElement>>();

function mapPreview(slug: string): Promise<HTMLCanvasElement> {
  let p = previews.get(slug);
  if (!p) {
    p = fetchJson<MapJson>(`/build/maps/${slug}/map.json`).then((json) => renderMapPreview(decodeMap(json), 220));
    previews.set(slug, p);
  }
  return p;
}

function mountPreview(slug: string): void {
  const holder = lobby.querySelector<HTMLElement>('.map-preview');
  if (!holder) return;
  holder.dataset['map'] = slug;
  void mapPreview(slug).then(
    (canvas) => {
      // Still the map on screen?
      if (holder.isConnected && holder.dataset['map'] === slug) holder.replaceChildren(canvas);
    },
    () => undefined,
  );
}

// ---------------------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------------------

function render(net: Connection): void {
  if (room) renderRoom(net, room);
  else renderBrowser(net);
}

let assetInfo: AssetSourceInfo | undefined;
let assetInfoRequested = false;
let editingAssets = false;

/** Lobby row naming where the game data comes from, with a way to use another CDN in this browser. */
function assetSourceHtml(draft: string | undefined): string {
  const host = (url: string): string => (url ? url.replace(/^https?:\/\//, '') : `${location.host} (this server)`);
  if (!assetInfo) return '<div class="asset-source"><span class="asset-label">Game Data</span><span class="asset-host">Checking…</span></div>';
  const { assetBase, serverDefault, custom, status } = assetInfo;
  const state =
    status === 'unreachable'
      ? '<span class="asset-status bad">Unreachable</span>'
      : `<span class="asset-status ok">${status === 'mirror' ? 'Online (plain mirror)' : 'Online'}</span>`;
  if (editingAssets) {
    return `<div class="asset-source editing">
      <span class="asset-label">Game Data</span>
      <input class="lobby-name asset-input" placeholder="https://cdn.example.com" value="${escapeHtml(draft ?? assetBase)}" />
      <button class="asset-use">Use</button>
      <button class="asset-default secondary" title="${escapeHtml(host(serverDefault))}">Default</button>
      <button class="asset-cancel secondary">Cancel</button>
    </div>`;
  }
  return `<div class="asset-source">
    <span class="asset-label">Game Data</span>
    <a class="asset-host" href="${escapeHtml(assetBase ? `${assetBase}/` : '/')}" target="_blank" rel="noopener">${escapeHtml(host(assetBase))}</a>
    ${custom ? '<span class="asset-tag">Custom</span>' : '<span class="asset-tag">Default</span>'}
    ${state}
    <button class="asset-change secondary">Change</button>
  </div>`;
}

function wireAssetSource(net: Connection): void {
  if (!assetInfoRequested) {
    assetInfoRequested = true;
    void assetSourceInfo().then((info) => {
      assetInfo = info;
      if (!room) render(net);
    });
  }
  lobby.querySelector('.asset-change')?.addEventListener('click', () => {
    editingAssets = true;
    render(net);
    lobby.querySelector<HTMLInputElement>('.asset-input')?.select();
  });
  lobby.querySelector('.asset-cancel')?.addEventListener('click', () => {
    editingAssets = false;
    render(net);
  });
  lobby.querySelector('.asset-default')?.addEventListener('click', () => setAssetOverride(null));
  const input = lobby.querySelector<HTMLInputElement>('.asset-input');
  const use = (): void => {
    const url = input?.value.trim() ?? '';
    if (!url) return setAssetOverride(null);
    if (!/^https?:\/\/[^\s/]+/.test(url)) {
      showError('Enter the CDN address, starting with https://');
      return;
    }
    setAssetOverride(url);
  };
  lobby.querySelector('.asset-use')?.addEventListener('click', use);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') use();
    if (e.key === 'Escape') {
      editingAssets = false;
      render(net);
    }
  });
}

/** Game browser: open games, commander name, create a game. */
function renderBrowser(net: Connection): void {
  // Room-list updates can arrive while the user is typing. Preserve drafts and caret.
  const commander = lobby.querySelector<HTMLInputElement>('input.lobby-name:not(.create-name)');
  const gameName = lobby.querySelector<HTMLInputElement>('.create-name');
  const selectedMap = lobby.querySelector<HTMLSelectElement>('.create-map')?.value;
  const active = document.activeElement;
  const focusSelector = active === commander && commander ? 'input.lobby-name:not(.create-name)' : active === gameName && gameName ? '.create-name' : undefined;
  const focusedInput = focusSelector ? active as HTMLInputElement : undefined;
  const selection = focusedInput ? [focusedInput.selectionStart, focusedInput.selectionEnd] as const : undefined;
  const commanderDraft = commander?.value ?? storedName();
  const gameDraft = gameName?.value ?? `${commanderDraft || 'Commander'}'s Game`;
  const assetDraft = lobby.querySelector<HTMLInputElement>('.asset-input')?.value;
  const open = rooms.filter((r) => !r.started);
  const running = rooms.filter((r) => r.started);
  lobby.innerHTML = `
    <div class="lobby-card wide">
      <h1>Generals <span>Web</span></h1>
      <div class="lobby-sub">Multiplayer</div>
      <label class="lobby-label">Commander Name<input class="lobby-name" maxlength="24" value="${escapeHtml(commanderDraft)}" /></label>
      <div class="lobby-label">Games</div>
      <div class="game-list">
        ${
          open.length || running.length
            ? [...open, ...running]
                .map(
                  (r) => `<div class="game-row${r.started ? ' started' : ''}" data-room="${r.id}">
                    <span class="game-name">${escapeHtml(r.name)}</span>
                    <span class="game-map">${escapeHtml(mapName(r.map))}</span>
                    <span class="game-count">${r.players}/${r.max}</span>
                    ${r.started ? '<span class="game-state">In Progress</span>' : `<button class="join" data-room="${r.id}" ${r.players >= r.max ? 'disabled' : ''}>Join</button>`}
                  </div>`,
                )
                .join('')
            : '<div class="game-empty">No games yet. Create one and send the link to a friend.</div>'
        }
      </div>
      ${
        creating
          ? `<div class="create-panel">
              <label class="lobby-label">Game Name<input class="lobby-name create-name" maxlength="32" value="${escapeHtml(gameDraft)}" /></label>
              <label class="lobby-label">Map<select class="lobby-select create-map">${maps
                .map((m) => `<option value="${m.slug}"${m.slug === 'tournament-desert' ? ' selected' : ''}>${escapeHtml(m.name)} (${m.players})</option>`)
                .join('')}</select></label>
              <div class="map-preview"></div>
              <div class="row-buttons"><button class="create-go">Create Game</button><button class="create-cancel secondary">Cancel</button></div>
            </div>`
          : '<button class="create">Create Game</button>'
      }
      <div class="lobby-error">${escapeHtml(errorText)}</div>
      ${assetSourceHtml(assetDraft)}
    </div>`;
  wireAssetSource(net);
  lobby.querySelector<HTMLInputElement>('.lobby-name')!.addEventListener('input', (e) => storeName((e.target as HTMLInputElement).value));
  lobby.querySelector<HTMLInputElement>('.lobby-name')!.addEventListener('change', (e) => {
    const name = (e.target as HTMLInputElement).value.trim();
    storeName(name);
    net.send({ t: 'hello', name });
  });
  for (const b of lobby.querySelectorAll<HTMLButtonElement>('.join')) {
    b.addEventListener('click', () => {
      if (storedName().trim()) net.send({ t: 'hello', name: storedName().trim() });
      net.send({ t: 'joinRoom', id: b.dataset['room']! });
    });
  }
  lobby.querySelector('.create')?.addEventListener('click', () => {
    creating = true;
    render(net);
  });
  lobby.querySelector('.create-cancel')?.addEventListener('click', () => {
    creating = false;
    render(net);
  });
  const select = lobby.querySelector<HTMLSelectElement>('.create-map');
  if (select) {
    if (selectedMap && maps.some((m) => m.slug === selectedMap)) select.value = selectedMap;
    mountPreview(select.value);
    select.addEventListener('change', () => mountPreview(select.value));
  }
  lobby.querySelector('.create-go')?.addEventListener('click', () => {
    creating = false;
    if (storedName().trim()) net.send({ t: 'hello', name: storedName().trim() });
    net.send({ t: 'create', name: lobby.querySelector<HTMLInputElement>('.create-name')!.value, map: select!.value });
  });
  if (focusSelector) {
    const input = lobby.querySelector<HTMLInputElement>(focusSelector);
    input?.focus();
    if (selection && selection[0] !== null && selection[1] !== null) input?.setSelectionRange(selection[0], selection[1]);
  }
}

/** A room: settings (host), player slots with faction/colour/team, ready and start. */
function renderRoom(net: Connection, r: RoomState): void {
  const isHost = r.host === mySlot;
  const me = r.seats.find((s) => s.slot === mySlot);
  const takenColors = new Set(r.seats.filter((s) => s.slot !== mySlot).map((s) => s.color));
  const everyoneReady = r.seats.length >= 2 && r.seats.every((s) => s.ready);
  const slots = Array.from({ length: r.max }, (_, slot) => r.seats.find((s) => s.slot === slot));
  lobby.innerHTML = `
    <div class="lobby-card wide">
      <h1>${escapeHtml(r.name)}</h1>
      <div class="room-top">
        <div class="map-side">
          <div class="map-preview"></div>
          ${
            isHost
              ? `<label class="lobby-label">Map<select class="lobby-select room-map">${maps
                  .map((m) => `<option value="${m.slug}"${m.slug === r.map ? ' selected' : ''}${m.players < r.seats.length ? ' disabled' : ''}>${escapeHtml(m.name)} (${m.players})</option>`)
                  .join('')}</select></label>
                 <label class="lobby-label">Starting Cash<select class="lobby-select room-money">${STARTING_MONEY_CHOICES.map(
                   (v) => `<option value="${v}"${v === r.money ? ' selected' : ''}>$${v.toLocaleString('en-US')}</option>`,
                 ).join('')}</select></label>`
              : `<div class="lobby-label">Map<span class="setting">${escapeHtml(mapName(r.map))}</span></div>
                 <div class="lobby-label">Starting Cash<span class="setting">$${r.money.toLocaleString('en-US')}</span></div>`
          }
        </div>
        <div class="slots">
          <div class="slot-head"><span>Player</span><span>Faction</span><span>Color</span><span>Team</span><span></span></div>
          ${slots
            .map((s, slot) => {
              if (!s) return `<div class="slot open"><span class="slot-name">Open</span></div>`;
              const mine = s.slot === mySlot;
              const color = s.color >= 0 ? hex(PLAYER_COLORS[s.color]!) : 'transparent';
              return `<div class="slot${mine ? ' mine' : ''}">
                <span class="slot-name">${r.host === slot ? '<span class="host-mark">★</span> ' : ''}${escapeHtml(s.name)}<span class="ping ${s.ping > 250 ? 'bad' : s.ping > 120 ? 'mid' : 'good'}">${s.ping ? `${s.ping} ms` : ''}</span></span>
                ${
                  mine
                    ? `<select class="lobby-select seat-faction">${FACTION_CHOICES.map((f) => `<option value="${f}"${f === s.faction ? ' selected' : ''}>${FACTION_INFO[f].name}</option>`).join('')}</select>
                       <div class="swatches">${[-1, ...PLAYER_COLORS.map((_, i) => i)]
                         .map(
                           (i) =>
                             `<button class="swatch${i === s.color ? ' chosen' : ''}${i < 0 ? ' random' : ''}" data-color="${i}" ${i >= 0 && takenColors.has(i) ? 'disabled' : ''} aria-label="${i < 0 ? 'Random' : PLAYER_COLOR_NAMES[i]}" style="--sw:${i < 0 ? 'transparent' : hex(PLAYER_COLORS[i]!)}">${i < 0 ? '?' : ''}</button>`,
                         )
                         .join('')}</div>
                       <select class="lobby-select seat-team">${[0, 1, 2, 3, 4].map((t) => `<option value="${t}"${t === s.team ? ' selected' : ''}>${t ? `Team ${t}` : 'None'}</option>`).join('')}</select>`
                    : `<span class="slot-faction" style="color:${FACTION_INFO[s.faction].color}">${FACTION_INFO[s.faction].name}</span>
                       <span class="slot-color"><span class="dot${s.color < 0 ? ' random' : ''}" style="background:${color}">${s.color < 0 ? '?' : ''}</span></span>
                       <span class="slot-team">${s.team ? `Team ${s.team}` : '—'}</span>`
                }
                <span class="slot-ready${s.ready ? ' yes' : ''}">${s.ready ? 'Ready' : 'Not Ready'}</span>
              </div>`;
            })
            .join('')}
        </div>
      </div>
      <div class="row-buttons">
        <button class="ready${me?.ready ? ' on' : ''}">${me?.ready ? 'Cancel Ready' : 'Ready'}</button>
        ${isHost ? `<button class="start" ${everyoneReady ? '' : 'disabled'}>Start Game</button>` : ''}
        <button class="leave secondary">Leave</button>
      </div>
      <div class="lobby-hint">${isHost ? 'Start once everyone is ready. ' : 'The host starts the game. '}Up to ${Math.min(r.max, MAX_PLAYERS)} players on this map.</div>
      <div class="lobby-error">${escapeHtml(errorText)}</div>
    </div>`;
  mountPreview(r.map);
  lobby.querySelector<HTMLSelectElement>('.room-map')?.addEventListener('change', (e) => net.send({ t: 'settings', map: (e.target as HTMLSelectElement).value }));
  lobby.querySelector<HTMLSelectElement>('.room-money')?.addEventListener('change', (e) => net.send({ t: 'settings', money: Number((e.target as HTMLSelectElement).value) }));
  lobby.querySelector<HTMLSelectElement>('.seat-faction')?.addEventListener('change', (e) => net.send({ t: 'seat', faction: (e.target as HTMLSelectElement).value as FactionChoice }));
  lobby.querySelector<HTMLSelectElement>('.seat-team')?.addEventListener('change', (e) => net.send({ t: 'seat', team: Number((e.target as HTMLSelectElement).value) }));
  for (const b of lobby.querySelectorAll<HTMLButtonElement>('.swatch')) {
    b.addEventListener('click', () => net.send({ t: 'seat', color: Number(b.dataset['color']) }));
  }
  lobby.querySelector('.ready')!.addEventListener('click', () => net.send({ t: 'ready', ready: !me?.ready }));
  lobby.querySelector('.start')?.addEventListener('click', () => net.send({ t: 'start' }));
  lobby.querySelector('.leave')!.addEventListener('click', () => net.send({ t: 'leaveRoom' }));
}

function showLoading(text: string): void {
  let el = document.querySelector<HTMLElement>('.loading');
  if (!text) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.className = 'loading';
    document.body.appendChild(el);
  }
  el.textContent = text;
}

function fatal(message: string): void {
  lobby.innerHTML = `<div class="lobby-card"><h1>Generals <span>Web</span></h1><div class="lobby-sub">${escapeHtml(message)}</div></div>`;
}

/** Dev `?autoready`: join or host, pick the faction, ready, and (host) start when all are ready. */
function autoPlay(net: Connection): void {
  if (!autoReady) return;
  if (!room && !autoJoined && maps.length) {
    autoJoined = true;
    const open = rooms.find((r) => !r.started && r.players < r.max);
    if (open) net.send({ t: 'joinRoom', id: open.id });
    else net.send({ t: 'create', name: 'Auto Game', map: wantedMap ?? 'tournament-desert' });
    return;
  }
  if (!room) return;
  const me = room.seats.find((s) => s.slot === mySlot);
  if (me && !autoSeated) {
    autoSeated = true;
    if (wantedFaction && FACTION_CHOICES.includes(wantedFaction)) net.send({ t: 'seat', faction: wantedFaction });
    net.send({ t: 'ready', ready: true });
    return;
  }
  if (me && !me.ready && autoSeated) net.send({ t: 'ready', ready: true });
  if (room.host === mySlot && room.seats.length >= 2 && room.seats.every((s) => s.ready)) net.send({ t: 'start' });
}

/** Buffers the messages that arrive between `start` and the game being ready to consume them. */
function recordEarly(net: Connection, early: EarlyMessages): void {
  net.on((msg) => {
    if (early.recording && (msg.t === 'history' || msg.t === 'turn' || msg.t === 'go')) {
      early.messages.push(msg);
    }
  });
}

/**
 * The match runs in a game worker: connect to it, take our seat, and play over that socket. The
 * lobby socket is closed (the lobby already released us).
 */
async function joinWorker(lobbyNet: Connection, ws: string, token: string, early: EarlyMessages): Promise<Connection> {
  const gameNet = new Connection(ws);
  recordEarly(gameNet, early);
  await gameNet.opened;
  gameNet.send({ t: 'attach', token });
  lobbyNet.close();
  return gameNet;
}

async function main(): Promise<void> {
  const saved = rejoinToken();
  // After a reload mid-match, reconnect straight to the worker running it.
  const net = new Connection(saved && isWorkerPath(saved.ws) ? saved.ws : '/ws');
  try {
    await net.opened;
  } catch (error) {
    if (saved?.ws) {
      // The worker is gone (restart or crash): back to the lobby.
      setRejoinToken(null);
      location.reload();
      return;
    }
    fatal((error as Error).message);
    return;
  }
  const early: EarlyMessages = { messages: [], recording: false };
  recordEarly(net, early);
  const hello = (): void => net.send({ t: 'hello', name: storedName() || `Commander ${Math.floor(Math.random() * 900 + 100)}` });
  const off = net.on((msg: NetMessage) => {
    switch (msg.t) {
      case 'norejoin':
        setRejoinToken(null);
        // A worker socket has no lobby: reload into the lobby.
        if (saved?.ws) location.reload();
        else hello();
        break;
      case 'maps':
        maps = msg.maps;
        render(net);
        break;
      case 'rooms':
        rooms = msg.rooms;
        if (!room) render(net);
        autoPlay(net);
        break;
      case 'room': {
        const changedRoom = room?.id !== msg.room?.id;
        room = msg.room;
        mySlot = msg.you;
        // Don't rebuild the screen under an open dropdown on routine ping refreshes.
        const active = document.activeElement;
        if (changedRoom || !(active instanceof HTMLSelectElement) || !lobby.contains(active)) render(net);
        autoPlay(net);
        break;
      }
      case 'error':
        showError(msg.message);
        render(net);
        break;
      case 'start': {
        off();
        lobby.remove();
        // On a worker socket (rejoin), keep the worker path we connected with.
        const ws = isWorkerPath(msg.ws) ? msg.ws : saved?.ws && isWorkerPath(saved.ws) ? saved.ws : undefined;
        setRejoinToken(msg.token, ws);
        early.recording = true;
        showLoading('Loading…');
        const gameNet = isWorkerPath(msg.ws) ? joinWorker(net, msg.ws, msg.token, early) : Promise.resolve(net);
        gameNet
          .then((n) => runGame(n, msg, showLoading, early, () => setRejoinToken(null)))
          .catch((error: unknown) => {
            console.error(error);
            showLoading(`Failed to start: ${(error as Error).message}`);
            if (isWorkerPath(msg.ws)) {
              // The game worker was unreachable (restarting): this match is lost, back to the lobby.
              setRejoinToken(null);
              setTimeout(() => location.reload(), 2500);
            }
          });
        break;
      }
    }
  });
  if (saved) {
    net.send({ t: 'rejoin', token: saved.token });
  } else {
    hello();
  }
}

void main();

// A running match holds sockets, timers and GPU resources; never hot-swap modules into it.
if (import.meta.hot) {
  import.meta.hot.accept(() => location.reload());
}
