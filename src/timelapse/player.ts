// The time-lapse's clock. It lives outside React so the drawing can move every frame while the page around it renders
// only when the step changes.
import { useEffect, useState, useSyncExternalStore } from "react";
import { beatAt, type Playback } from "./playback.js";

export class Player {
  t: number;
  playing = false;
  private last = 0;
  private frame = 0;
  private readonly draws = new Set<() => void>();
  private readonly watchers = new Set<() => void>();
  private shown = "";

  constructor(
    readonly playback: Playback,
    previous?: Player,
  ) {
    this.t = playback.length;
    if (previous && !previous.atEnd()) {
      this.t = Math.min(previous.t, playback.length);
      // New steps can change how the run fits in 30 seconds. Keep the selected beat if it moved.
      const step = beatAt(previous.playback, previous.t)?.step;
      if (step !== undefined && beatAt(playback, this.t)?.step !== step)
        this.seekStep(step);
    }
    this.shown = this.key();
  }

  atEnd = () => this.t >= this.playback.length;

  /** Changes only with the step on screen or play and pause, for components that need no more than that. */
  key = () =>
    `${beatAt(this.playback, this.t)?.step ?? 0}:${this.playing}:${this.t >= this.playback.length}`;

  onDraw = (draw: () => void) => {
    this.draws.add(draw);
    return () => void this.draws.delete(draw);
  };
  watch = (changed: () => void) => {
    this.watchers.add(changed);
    return () => void this.watchers.delete(changed);
  };
  snapshot = () => this.shown;

  private show() {
    for (const draw of this.draws) draw();
    const next = this.key();
    if (next === this.shown) return;
    this.shown = next;
    for (const watcher of this.watchers) watcher();
  }

  seek = (t: number) => {
    this.t = Math.max(0, Math.min(this.playback.length, t));
    this.show();
  };
  seekStep = (step: number) => {
    const beat = this.playback.beats.find((item) => item.step === step);
    // Just before the step ends, so what it did has happened.
    if (beat) this.seek(Math.max(beat.from, beat.to - 0.001));
  };
  play = () => {
    if (this.playing) return;
    if (this.t >= this.playback.length) this.t = 0;
    this.playing = true;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
    this.show();
  };
  pause = () => {
    cancelAnimationFrame(this.frame);
    this.playing = false;
    this.show();
  };
  toggle = () => (this.playing ? this.pause() : this.play());
  stop = () => cancelAnimationFrame(this.frame);

  private tick = (now: number) => {
    // A tab left in the background picks up where it was instead of jumping ahead.
    this.t += Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (this.t >= this.playback.length) {
      this.t = this.playback.length;
      this.playing = false;
    } else this.frame = requestAnimationFrame(this.tick);
    this.show();
  };
}

export function usePlayer(playback: Playback): Player {
  const [player, setPlayer] = useState(() => new Player(playback));
  if (player.playback !== playback) setPlayer(new Player(playback, player));
  useEffect(() => player.stop, [player]);
  return player;
}
/** Renders again when the step on screen changes. */
export function usePlayerStep(player: Player) {
  useSyncExternalStore(player.watch, player.snapshot);
  return beatAt(player.playback, player.t)?.step ?? 0;
}
