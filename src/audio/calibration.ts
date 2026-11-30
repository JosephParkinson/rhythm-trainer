import { findRoundTrip, median, msStats, onset, prepare, toneOnsets, type Recording } from './analysis';
import type { Engine } from './engine';
import { poll, withMicRecording } from './recorder';

/*
 * Mic-based input-latency calibration.
 *
 * Clicks play through the speakers and the user taps a key between them. The
 * mic hears both the click and the key's clack, so their true separation can be
 * read off the recording (the mic's own latency affects both equally).
 * Comparing that with the separation the app measured from the key event
 * gives the app's systematic error: input latency plus any error in the
 * browser's reported output latency.
 */

export const CAL_TAPS = 16;
const INTRO = 4;
const BPM = 90;
const BEAT = 60 / BPM;
const MIN_TAPS = 6;
const TAIL = 0.6;

export interface CalResult {
  /** ms to subtract from hits */
  latency: number;
  /** ms, standard deviation of the per-tap correction */
  jitter: number;
  used: number;
  trace: CalTrace;
}

/** Everything the calibration saw, for drawing it. All times are AudioContext seconds. */
export interface CalTrace {
  beat: number;
  /** clicks before tapping starts */
  intro: number;
  /** when each click was scheduled */
  clicks: number[];
  /** each click's onset in the mic recording, null if not found */
  micClicks: (number | null)[];
  /** the tap after each click (from the end of the intro) */
  taps: CalTap[];
  /** s, speaker → mic → recording delay, null if the clicks weren't heard */
  roundTrip: number | null;
}

export interface CalTap {
  /** click index */
  k: number;
  /** heard time the app registered */
  app: number;
  /** onset of the key's clack in the mic recording, null if not found */
  mic: number | null;
}

/** A failed calibration still carries what it saw. */
export class CalError extends Error {
  constructor(
    message: string,
    readonly trace: CalTrace,
  ) {
    super(message);
  }
}

export class Calibration {
  private readonly taps: number[] = [];
  private cancelled = false;

  constructor(private readonly eng: Engine) {}

  tap(perfMs: number) {
    this.taps.push(this.eng.heardTime(perfMs));
  }

  cancel() {
    this.cancelled = true;
  }

  async run(onTick: (listening: boolean, taps: number) => void): Promise<CalResult> {
    const ctx = this.eng.ctx;
    try {
      return await withMicRecording(ctx, async (rec) => {
        if (this.cancelled) throw new Error('CANCELLED');
        const t0 = ctx.currentTime + 0.5;
        const clicks = Array.from({ length: INTRO + CAL_TAPS }, (_, k) => t0 + k * BEAT);
        clicks.forEach((t) => this.eng.calClick(t));
        const end = clicks[clicks.length - 1] + BEAT + TAIL;
        while (ctx.currentTime < end) {
          const now = this.eng.heardTime(performance.now());
          onTick(now < t0 + (INTRO - 1) * BEAT, tapsByClick(this.taps, clicks).size);
          await poll(() => this.cancelled);
        }
        return analyseCalibration(rec.finish(), clicks, tapsByClick(this.taps, clicks));
      });
    } finally {
      this.eng.cancelScheduled();
    }
  }
}

/** First tap after each click (from the end of the intro), keyed by click index. */
export function tapsByClick(taps: number[], clicks: number[]) {
  const m = new Map<number, number>();
  for (const h of taps) {
    const k = Math.floor((h - clicks[0]) / BEAT);
    if (k >= INTRO && k < clicks.length && !m.has(k)) m.set(k, h);
  }
  return m;
}

/**
 * @param clicks AudioContext times the clicks were scheduled at
 * @param taps heard time of the tap after each click, keyed by click index
 */
export function analyseCalibration(rec: Recording, clicks: number[], taps: Map<number, number>): CalResult {
  const p = prepare(rec);
  const { sr, smp, hpEnv } = p;
  const trace: CalTrace = {
    beat: BEAT,
    intro: INTRO,
    clicks,
    micClicks: clicks.map(() => null),
    taps: [...taps].map(([k, app]) => ({ k, app, mic: null })),
    roundTrip: null,
  };
  let roundTrip: number;
  try {
    roundTrip = findRoundTrip(p, clicks);
  } catch (e) {
    throw new CalError(e instanceof Error ? e.message : String(e), trace);
  }
  const clickOn = toneOnsets(p, clicks, roundTrip);
  trace.micClicks = clickOn.map((i) => (i === null ? null : p.time(i)));
  const delays = trace.micClicks.flatMap((m, k) => (m === null ? [] : [m - clicks[k]]));
  trace.roundTrip = delays.length ? median(delays) : roundTrip / sr;

  const corr: number[] = [];
  for (const tap of trace.taps) {
    const c = clickOn[tap.k];
    if (c === null) continue;
    const app = tap.app - clicks[tap.k];
    // The true tap is earlier than the app saw it, by an unknown but sane amount.
    // Skip the click's own ring and stop short of the next click.
    const s = c + Math.max(smp(60), Math.round((app - 0.15) * sr));
    const e = c + Math.min(Math.round((app + 0.04) * sr), Math.round(BEAT * sr) - smp(30));
    if (e - s < smp(10) || e > p.len) continue;
    const on = onset(hpEnv, s, e, median(hpEnv.subarray(s, e)));
    if (on === null) continue;
    tap.mic = p.time(on);
    corr.push(app - (on - c) / sr);
  }
  if (corr.length < MIN_TAPS) throw new CalError(`ONLY ${corr.length} TAPS HEARD`, trace);

  const { median: latency, sd } = msStats(corr);
  return { latency, jitter: sd, used: corr.length, trace };
}
