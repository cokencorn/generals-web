import { HASH_EVERY_TURNS, TURN_FRAMES, type Command, type PlayerSetup } from '@gw/protocol/index.ts';
import { Game, type SimEvent } from '@gw/sim/game.ts';
import type { GameMap } from '@gw/sim/map.ts';
import { SIM_HZ, type TemplateStore } from '@gw/sim/templates.ts';
import type { Connection, NetMessage } from './net.ts';

/**
 * Drives the local copy of the lockstep simulation from server turns.
 * Frames only advance when the turn containing them has arrived; the client paces them at
 * SIM_HZ and speeds up briefly when it falls behind (e.g. after a tab was in background).
 */
export class Session {
  readonly game: Game;
  readonly you: number;
  private readonly net: Connection;
  private readonly turns = new Map<number, Array<{ slot: number; cmd: Command }>>();
  private nextTurn = 0;
  /** Frames we are allowed to simulate (through the last received turn). */
  private availableFrames = 0;
  private accumulator = 0;
  desyncFrame: number | undefined;
  /** Interpolation factor between the previous and the current sim frame, 0..1. */
  alpha = 0;
  onEvents: (events: SimEvent[]) => void = () => {};
  /** Called before each sim frame so views can snapshot positions for interpolation. */
  onBeforeFrame: () => void = () => {};

  /** True while replaying a backlog (rejoin, hidden tab); presentation effects are skipped. */
  catchingUp = false;

  constructor(net: Connection, map: GameMap, templates: TemplateStore, players: PlayerSetup[], seed: number, you: number, early: NetMessage[] = []) {
    this.net = net;
    this.you = you;
    this.game = new Game(map, templates, players, seed);
    for (const msg of early) {
      this.onMessage(msg);
    }
    net.on((msg) => this.onMessage(msg));
  }

  /** Frames received but not yet simulated. */
  get backlog(): number {
    return this.availableFrames - this.game.frame;
  }

  private onMessage(msg: NetMessage): void {
    if (msg.t === 'history') {
      for (const t of msg.turns) {
        this.turns.set(t.n, t.cmds);
      }
      for (let n = this.nextTurn; n < msg.upTo; n++) {
        if (!this.turns.has(n)) {
          this.turns.set(n, []);
        }
      }
      while (this.turns.has(this.nextTurn)) {
        this.nextTurn++;
        this.availableFrames += TURN_FRAMES;
      }
      return;
    }
    if (msg.t === 'turn') {
      this.turns.set(msg.n, msg.cmds);
      while (this.turns.has(this.nextTurn)) {
        this.nextTurn++;
        this.availableFrames += TURN_FRAMES;
      }
      // Hidden tabs get no animation frames and heavily throttled timers, but socket
      // messages still arrive: simulate right here so this player never lags the match.
      if (typeof document !== 'undefined' && document.hidden) {
        this.catchingUp = true;
        while (this.game.frame < this.availableFrames) {
          this.runFrame();
        }
        this.catchingUp = false;
        this.accumulator = 0;
      }
    } else if (msg.t === 'desync') {
      this.desyncFrame = msg.frame;
    }
  }

  issue(cmd: Command): void {
    this.net.sendCommand(cmd);
  }

  /**
   * Advances the simulation by real elapsed seconds. When more than a few turns behind
   * (tab was hidden, network hiccup) it catches up to the live edge immediately.
   */
  update(dt: number): void {
    const frameTime = 1 / SIM_HZ;
    const backlog = this.availableFrames - this.game.frame;
    if (backlog > TURN_FRAMES * 3) {
      const target = this.availableFrames - TURN_FRAMES;
      this.catchingUp = true;
      for (let i = 0; i < 900 && this.game.frame < target; i++) {
        this.runFrame();
      }
      this.catchingUp = false;
      this.accumulator = 0;
    }
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= frameTime && this.game.frame < this.availableFrames && steps < 4) {
      this.runFrame();
      this.accumulator -= frameTime;
      steps++;
    }
    if (this.game.frame >= this.availableFrames) {
      // Starved: hold on the last frame instead of extrapolating.
      this.accumulator = Math.min(this.accumulator, frameTime);
    }
    this.alpha = Math.min(1, this.accumulator / frameTime);
  }

  private runFrame(): void {
    const frame = this.game.frame;
    const turn = Math.floor(frame / TURN_FRAMES);
    const cmds = frame % TURN_FRAMES === 0 ? (this.turns.get(turn) ?? []) : [];
    if (frame % TURN_FRAMES === TURN_FRAMES - 1) {
      this.turns.delete(turn);
    }
    this.onBeforeFrame();
    this.game.step(cmds);
    this.onEvents(this.game.events);
    if (!this.catchingUp && this.game.frame % (TURN_FRAMES * HASH_EVERY_TURNS) === 0) {
      this.net.sendHash(this.game.frame, this.game.hash());
    }
  }
}
