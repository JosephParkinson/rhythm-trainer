import type { CalTap, CalTrace } from '../audio/calibration';
import { svg } from './chart';
import { el } from './dom';

/*
 * A logic-analyser view of a calibration run. The top strip is the whole run;
 * click or hover a beat to show it below, zoomed in, as four lanes measured
 * from that beat's scheduled click. Amber is what the app knows (when it
 * scheduled the click, when it registered the tap); green is what the mic
 * heard. Other beats are drawn faintly behind to show the spread.
 */

const W = 640;
const H = 182;
const L = 70;
const R = 12;
const RUN = { y: 4, h: 30 };
const LANE_Y = 46;
const LANE_H = 26;
const AXIS_Y = LANE_Y + 4 * LANE_H;

const LANES: [string, string][] = [
  ['CLICK', 'When the click was scheduled'],
  ['TAP', 'When the app registered the tap (output latency already removed). Ring: when it really happened, per the mic'],
  ['MIC CLICK', 'When the mic heard the click'],
  ['MIC TAP', 'When the mic heard the key'],
];

const HELP =
  'Click-to-tap gap as the app saw it (amber) minus the gap the mic heard (green) is the latency for that tap. ' +
  'The median over all taps is used. Hover the strip to pick a beat.';

/** One tap's events in ms after its own scheduled click. */
interface Beat {
  k: number;
  app: number;
  micClick: number | null;
  micTap: number | null;
  /** app gap minus mic gap, null if either mic event is missing */
  diff: number | null;
}

function beats(t: CalTrace): Beat[] {
  return t.taps.map((tap: CalTap) => {
    const c = t.clicks[tap.k];
    const mc = t.micClicks[tap.k];
    const ms = (x: number | null) => (x === null ? null : (x - c) * 1000);
    const app = (tap.app - c) * 1000;
    const micClick = ms(mc);
    const micTap = ms(tap.mic);
    const diff = micClick === null || micTap === null ? null : app - (micTap - micClick);
    return { k: tap.k, app, micClick, micTap, diff };
  });
}

export function calView(parent: HTMLElement, t: CalTrace) {
  const wrap = el('div', 'chart calview', parent);
  wrap.title = HELP;
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' }, wrap);
  const read = el('div', 'calread', wrap);

  const all = beats(t);
  const used = all.filter((b) => b.diff !== null);
  const sorted = used.map((b) => b.diff!).sort((a, b) => a - b);
  const median = sorted.length ? sorted[sorted.length >> 1] : null;
  // Start on the tap closest to the median: the typical case.
  let sel =
    median === null ? all[0] : used.reduce((a, b) => (Math.abs(b.diff! - median) < Math.abs(a.diff! - median) ? b : a));

  const draw = () => {
    root.replaceChildren();
    drawRun(root, t, all, sel, (b) => {
      if (b !== sel) (sel = b), draw();
    });
    drawBeat(root, t, all, sel);
    read.textContent = readout(t, sel, median, used.length);
  };
  draw();
  return wrap;
}

/** The whole run: two rows (app, mic), one selectable cell per tapped beat. */
function drawRun(root: SVGSVGElement, t: CalTrace, all: Beat[], sel: Beat | undefined, pick: (b: Beat) => void) {
  const rt = t.roundTrip ?? 0;
  const t0 = t.clicks[0] - 0.1;
  const t1 = t.clicks[t.clicks.length - 1] + t.beat + rt;
  const x = (s: number) => L + ((s - t0) / (t1 - t0)) * (W - L - R);
  const row = (mic: boolean) => RUN.y + (mic ? RUN.h / 2 + 1 : 0);
  const rh = RUN.h / 2 - 1;

  label(root, 'RUN', RUN.y + RUN.h / 2 + 3, 'The whole run. Amber: app, green: mic. Tall: clicks, short: taps');
  svg('line', { x1: L, x2: W - R, y1: RUN.y + RUN.h / 2, y2: RUN.y + RUN.h / 2, class: 'gridline' }, root);

  for (const b of all) {
    const c = t.clicks[b.k];
    const cls = ['cv-cell', b === sel ? 'sel' : '', b.diff === null ? 'miss' : ''].join(' ');
    const cell = svg('rect', { x: x(c), y: RUN.y - 2, width: x(c + t.beat) - x(c), height: RUN.h + 4, class: cls }, root);
    svg('title', {}, cell).textContent = b.diff === null ? `BEAT ${b.k + 1}: NOT HEARD` : `BEAT ${b.k + 1}: ${fmt(b.diff)}MS`;
    cell.addEventListener('pointerenter', () => pick(b));
    cell.addEventListener('click', () => pick(b));
  }

  const tick = (s: number, mic: boolean, tall: boolean, intro = false) => {
    const y = row(mic) + (tall ? 0 : rh / 2);
    const cls = `cv-tick ${mic ? 'mic' : 'app'}${intro ? ' ghost' : ''}`;
    svg('line', { x1: x(s), x2: x(s), y1: y, y2: row(mic) + rh, class: cls }, root);
  };
  t.clicks.forEach((c, k) => tick(c, false, true, k < t.intro));
  t.micClicks.forEach((m, k) => m !== null && tick(m, true, true, k < t.intro));
  for (const tap of t.taps) {
    tick(tap.app, false, false);
    if (tap.mic !== null) tick(tap.mic, true, false);
  }
}

/** One beat zoomed in: four lanes in ms after its scheduled click. */
function drawBeat(root: SVGSVGElement, t: CalTrace, all: Beat[], sel: Beat | undefined) {
  const beatMs = t.beat * 1000;
  const latest = Math.max(beatMs, ...all.flatMap((b) => [b.app, b.micTap ?? 0]));
  const lo = -30;
  const hi = Math.ceil((latest + 30) / 100) * 100;
  const x = (ms: number) => L + ((ms - lo) / (hi - lo)) * (W - L - R);
  const mid = (lane: number) => LANE_Y + lane * LANE_H + LANE_H / 2;

  LANES.forEach(([name, tip], i) => {
    label(root, name, mid(i) + 3, tip);
    if (i) svg('line', { x1: L, x2: W - R, y1: LANE_Y + i * LANE_H, y2: LANE_Y + i * LANE_H, class: 'gridline' }, root);
  });
  for (let ms = 0; ms <= hi; ms += 100) {
    svg('line', { x1: x(ms), x2: x(ms), y1: LANE_Y, y2: AXIS_Y, class: 'gridline' }, root);
    svg('text', { x: x(ms), y: AXIS_Y + 12, class: 'axis', 'text-anchor': 'middle' }, root).textContent = String(ms);
  }
  label(root, 'MS', AXIS_Y + 12);

  const tick = (ms: number | null, lane: number, mic: boolean, extra = '') => {
    if (ms === null) return;
    const y = mid(lane);
    svg('line', { x1: x(ms), x2: x(ms), y1: y - 8, y2: y + 8, class: `cv-tick ${mic ? 'mic' : 'app'} ${extra}` }, root);
  };

  // the next click, for scale
  tick(beatMs, 0, false, 'ghost');
  for (const b of all) {
    if (b === sel) continue;
    tick(b.app, 1, false, 'ghost');
    tick(b.micClick, 2, true, 'ghost');
    tick(b.micTap, 3, true, 'ghost');
  }
  if (!sel) return;

  // the two click-to-tap gaps being compared, leading up to each tap
  const span = (a: number, b: number, lane: number, mic: boolean) =>
    svg('line', { x1: x(a), x2: x(b), y1: mid(lane), y2: mid(lane), class: `cv-span ${mic ? 'mic' : 'app'}` }, root);
  span(0, sel.app, 1, false);
  if (sel.micClick !== null && sel.micTap !== null) span(sel.micClick, sel.micTap, 3, true);

  // speaker → mic delay, and the heard tap carried back to the click's own time
  if (sel.micClick !== null) {
    svg('line', { x1: x(0), y1: mid(0) + 8, x2: x(sel.micClick), y2: mid(2) - 8, class: 'cv-link' }, root);
    if (sel.micTap !== null) {
      const real = sel.micTap - sel.micClick;
      svg('line', { x1: x(sel.micTap), y1: mid(3) - 8, x2: x(real), y2: mid(1) + 5, class: 'cv-link' }, root);
      svg('circle', { cx: x(real), cy: mid(1), r: 4, class: 'cv-ring' }, root);
    }
  }

  tick(0, 0, false);
  tick(sel.app, 1, false);
  tick(sel.micClick, 2, true);
  tick(sel.micTap, 3, true);
}

function readout(t: CalTrace, b: Beat | undefined, median: number | null, used: number) {
  const parts: string[] = [];
  if (b) {
    parts.push(`BEAT ${b.k + 1}`, `APP ${fmt(b.app)}`);
    if (b.diff !== null) parts.push(`MIC ${fmt(b.micTap! - b.micClick!)}`, `= ${fmt(b.diff)}MS`);
    else parts.push('MIC --');
  }
  const rt = t.roundTrip === null ? '--' : fmt(t.roundTrip * 1000);
  parts.push(`│ ROUND TRIP ${rt}`, `MEDIAN ${median === null ? '--' : fmt(median)}MS (${used})`);
  return parts.join('  ');
}

function label(root: SVGSVGElement, text: string, y: number, tip?: string) {
  const e = svg('text', { x: 4, y, class: 'axis' }, root);
  e.textContent = text;
  if (tip) svg('title', {}, e).textContent = tip;
}

const fmt = (ms: number) => String(Math.round(ms));
