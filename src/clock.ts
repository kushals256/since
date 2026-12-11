// Time is a dependency, not a global. Tests, the seed script and the eval
// harness run the real agent at chosen instants ("last Tuesday at 14:03")
// so relative-date behaviour is reproducible.

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export function fixedClock(ms: number): Clock {
  return { now: () => ms };
}

/** A clock that starts at `ms` and then advances in real time. */
export function shiftedClock(ms: number): Clock {
  const delta = ms - Date.now();
  return { now: () => Date.now() + delta };
}

/** A clock whose instant can be moved, used by the seed and eval scripts. */
export class ManualClock implements Clock {
  constructor(private t: number) {}
  now(): number {
    return this.t;
  }
  set(ms: number): void {
    this.t = ms;
  }
}
