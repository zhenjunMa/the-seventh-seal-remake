// Fixed 60Hz battle simulation clock. Decouples charging, vertical motion,
// reaction/get-up recovery and skill checks from the display refresh rate.
export const BATTLE_FIXED_FPS = 60;
export const BATTLE_FIXED_STEP_MS = 1000 / BATTLE_FIXED_FPS;
export const BATTLE_MAX_FRAME_DELTA_MS = 100;
const STEP_EPSILON = 1e-6;

export class BattleFixedClock {
  constructor(origin = 0, {fps = BATTLE_FIXED_FPS, maxDeltaMs = BATTLE_MAX_FRAME_DELTA_MS} = {}) {
    this.fps = fps;
    this.stepMs = 1000 / fps;
    this.maxDeltaMs = maxDeltaMs;
    this.reset(origin);
  }
  reset(origin = 0) {
    this.origin = origin;
    this.steps = 0;
    this.remainder = 0;
    this.time = origin;
  }
  advance(deltaMs, {speed = 1, onStep, shouldStop = () => false} = {}) {
    const clamped = Math.min(this.maxDeltaMs, Math.max(0, Number.isFinite(deltaMs) ? deltaMs : 0));
    if (clamped > 0) this.remainder += clamped * Math.max(1, speed);
    let count = 0;
    while (this.remainder + STEP_EPSILON >= this.stepMs) {
      this.remainder = Math.max(0, this.remainder - this.stepMs);
      this.steps++;
      // Multiply before dividing so every 3 steps lands on an exact integer ms.
      this.time = this.origin + (this.steps * 1000) / this.fps;
      count++;
      onStep?.(this.time, this.stepMs);
      if (shouldStop()) break;
    }
    return count;
  }
}
