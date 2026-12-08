// SPDX-License-Identifier: MIT
// CaffeinateCTLW - Caffeinate Control Widget
// Widget API: https://github.com/felixhageloh/uebersicht
//
// Keeps the Mac awake with a widget-owned `caffeinate` session. The session
// record lives in the per-user temp directory ($TMPDIR), not in widget
// memory, so it survives Übersicht reloads — and not in a fixed install path,
// since the widget can be installed anywhere. Its lifetime matches the
// process: a timed session ends itself through `caffeinate -t`, and a reboot
// or logout ends both the process and the temp state.

import config from './config.json';
import { run } from 'uebersicht';

/* ------------------------------------------------------------------ *
 * configuration
 * ------------------------------------------------------------------ */

const finite = value => Number.isFinite(value);
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

function channels(value, fallback) {
  if (typeof value !== 'string' || !HEX.test(value)) return fallback;
  const body = value.length === 4
    ? value.slice(1).split('').map(char => char + char).join('')
    : value.slice(1);
  return [0, 2, 4].map(index => parseInt(body.slice(index, index + 2), 16)).join(', ');
}

// Glass tuning per appearance: tint opacity, top-left sheen, and the strength
// of the 1 px highlight on the card rim and on the controls.
function theme(mode, foreground, background, glass) {
  const colors = (config.colors && config.colors[mode]) || {};
  const alpha = finite(colors.backgroundOpacity) && colors.backgroundOpacity >= 0 && colors.backgroundOpacity <= 1
    ? colors.backgroundOpacity
    : glass.opacity;
  return `--fg: ${channels(colors.foreground, foreground)}; `
    + `--bg: ${channels(colors.background, background)}; --opacity: ${alpha}; `
    + `--sheen: ${glass.sheen}; --edge: ${glass.edge}; --edge-soft: ${glass.edgeSoft};`;
}

// CSS generic families must stay unquoted, or WebKit treats them as font names.
const GENERIC_FONTS = ['serif', 'sans-serif', 'monospace', 'system-ui', '-apple-system',
  'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded'];
const defaultFonts = ['system-ui'];
const requestedFonts = Array.isArray(config.fontFamily) ? config.fontFamily : [config.fontFamily];
const fonts = requestedFonts.filter(value =>
  typeof value === 'string' && /^[a-zA-Z0-9 _\-\u0080-\uFFFF]+$/.test(value) && value.trim());
const fontFamily = (fonts.length ? fonts : defaultFonts)
  .map(value => GENERIC_FONTS.includes(value) ? value : JSON.stringify(value))
  .join(', ');
const fontSize = finite(config.fontSize) && config.fontSize >= 8 && config.fontSize <= 25 ? config.fontSize : 12;
const textSize = size => `${size * fontSize / 12}px`;

const blur = config.blur === true;

const top = finite(config.top) ? config.top : 240;
const left = finite(config.left) ? config.left : 20;
const width = finite(config.width) ? Math.max(240, config.width) : 290;
// The card has a fixed height (set in the styles) so the layout never jumps.

const label = typeof config.label === 'string' && config.label.trim() ? config.label.trim() : 'CaffeinateCTLW';

export const refreshFrequency = finite(config.refreshInterval) ? Math.max(2000, config.refreshInterval) : 5000;

const defaultAccents = { running: '#2fbf71', busy: '#dca212', broken: '#f24b7d' };
const accents = Object.fromEntries(Object.entries(defaultAccents).map(([key, fallback]) => {
  const value = config.colors && config.colors.accents && config.colors.accents[key];
  return [key, typeof value === 'string' && HEX.test(value) ? value : fallback];
}));

/* ------------------------------------------------------------------ *
 * choices
 * ------------------------------------------------------------------ */

// Durations map to `caffeinate -t <seconds>`; "always" passes no -t.
const DURATIONS = [
  { id: '1h', name: '1h', seconds: 60 * 60 },
  { id: '4h', name: '4h', seconds: 4 * 60 * 60 },
  { id: '8h', name: '8h', seconds: 8 * 60 * 60 },
  { id: 'always', name: 'Always', seconds: null },
];

const durationOf = id => DURATIONS.find(duration => duration.id === id) || DURATIONS[0];

/* ------------------------------------------------------------------ *
 * caffeinate control
 * ------------------------------------------------------------------ */

// Appended after every snippet so its exit code can be read from stdout.
// Übersicht treats any stderr as a failed command and ignores exit codes,
// so stderr is discarded and the code arrives here instead.
const EXIT_MARK = '__caffeinatectlw_exit:';

// Command output could otherwise echo arbitrary bytes back into the DOM.
const clean = value => String(value == null ? '' : value)
  .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
  .replace(/[\u0000-\u001f\u007f]+/g, ' ')
  .slice(0, 160)
  .trim();

const message = error => clean((error && error.message) || error) || 'Unknown error';

function shq(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

// /usr/bin/caffeinate is fixed on macOS. config.binary only overrides it for
// special cases, and must remain a plain absolute path because it is
// interpolated into shell commands.
const SAFE_PATH = /^\/(?:[A-Za-z0-9._@+-]+\/)*[A-Za-z0-9._@+-]+$/;
const configuredBinary = typeof config.binary === 'string' && config.binary.trim()
  ? config.binary.trim() : '';
let binaryCache = null;

async function resolveBinary() {
  if (configuredBinary) {
    if (!SAFE_PATH.test(configuredBinary)) {
      throw new Error('config.binary contains unsafe characters');
    }
    return configuredBinary;
  }
  if (!binaryCache) binaryCache = '/usr/bin/caffeinate';
  return binaryCache;
}

// All shell actions execute strictly in order through this queue.
let actionQueue = Promise.resolve();

function enqueue(fn) {
  actionQueue = actionQueue.then(fn).catch(error => {
    console.warn('[CaffeinateCTLW] action failed:', message(error));
  });
  return actionQueue;
}

// Minimum spacing between starts: protects against double clicks and out-of-
// order results. Stops are never rate-limited.
const RATE_MS = 2000;
let lastStartAt = 0;

// Every snippet re-executes itself in a clean /bin/sh: Übersicht may run the
// outer command in a login bash whose profile sources secrets and defines
// aliases/functions that could hijack ps/pkill. The quoted heredoc passes the
// POSIX body through unexpanded; env -i then guarantees the only variables in
// scope are the ones we set. LC_ALL pins `ps lstart` to a stable format.
const WRAP = body => `exec env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C /bin/sh <<'CAFFEINATE_SHELL'
${body}
CAFFEINATE_SHELL`;

// A desktop widget must never run as root: as root it would spawn root-owned
// caffeinate and pkill would sweep every user's processes.
const SH_GUARD = `if [ "$(id -u)" -eq 0 ]; then
  echo "error:refusing to run as root"
  echo "${EXIT_MARK}1"
  exit 0
fi`;

// Poll: every caffeinate process with its start time and full command line.
// The process table is the single source of truth — pid, start time and
// `-t` are all read back from ps, so the widget holds no durable state and
// a reload reconstructs everything.
const POLL_SNIPPET = WRAP(`${SH_GUARD}
OUT=$(pgrep -x caffeinate 2>/dev/null); C=$?
if [ "$C" -eq 0 ]; then
  for Q in $OUT; do
    ps -p "$Q" -o pid=,lstart=,command= 2>/dev/null
  done
fi
echo "${EXIT_MARK}$C"`);

// Start: kill every caffeinate first (single-user machine: whoever started
// one, the widget owns the keep-awake state), then spawn ours and verify the
// child survived.
function startSnippet(binary, seconds) {
  const t = seconds ? ` -t ${String(seconds)}` : '';
  return WRAP(`${SH_GUARD}
B=${shq(binary)}
pkill -x caffeinate 2>/dev/null
sleep 0.2
nohup "$B" -i${t} </dev/null >/dev/null 2>&1 &
P=$!
sleep 0.3
if kill -0 "$P" 2>/dev/null; then
  echo "start:ok"
  echo "${EXIT_MARK}0"
else
  echo "start:failed"
  echo "${EXIT_MARK}1"
fi`);
}

// Stop: kill every caffeinate process.
const STOP_SNIPPET = WRAP(`${SH_GUARD}
pkill -x caffeinate 2>/dev/null
echo "stop:done"
echo "${EXIT_MARK}0"`);

// The poll currently running, if any. Callers that arrive while it runs share
// its result instead of starting a second process.
let polling = null;

function poll(dispatch) {
  if (!polling) polling = readProcesses(dispatch).finally(() => { polling = null; });
  return polling;
}

const MONTHS = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

// "Mon Dec  7 12:04:10 2026" (LC_ALL=C, space-padded day) → epoch ms, parsed
// manually so it does not depend on the engine's Date(string) leniency.
const LSTART_RE = /^(\w{3})\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/;

function lstartToEpoch(text) {
  const m = LSTART_RE.exec(text.trim());
  if (!m) return null;
  const month = MONTHS[m[2]];
  if (month === undefined) return null;
  const time = new Date(Number(m[7]), month, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6])).getTime();
  return Number.isFinite(time) ? time : null;
}

function parseProcs(output) {
  const procs = [];
  for (const line of output.split('\n')) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line);
    if (!m) continue;
    const startedAt = lstartToEpoch(m[2]);
    if (startedAt === null) continue;
    const command = clean(m[3]);
    // caffeinate's -t is a getopt option: the last occurrence wins.
    let expiresAt = null;
    const re = /(?:^|\s)-t\s+(\d+)/g;
    let match;
    while ((match = re.exec(m[3]))) {
      expiresAt = startedAt + Number(match[1]) * 1000;
    }
    procs.push({ pid: Number(m[1]), startedAt, expiresAt, command });
  }
  return procs;
}

async function readProcesses(dispatch) {
  try {
    const raw = String(await run(POLL_SNIPPET));
    const markAt = raw.lastIndexOf(EXIT_MARK);
    const output = markAt >= 0 ? raw.slice(0, markAt) : raw;
    const procs = parseProcs(output);
    console.log('[CaffeinateCTLW] poll:', procs.length, 'caffeinate process(es)');
    dispatch({ type: 'procs', procs });
  } catch (error) {
    // The last known state stays on screen; a failed poll is not evidence
    // that anything changed.
    console.warn('[CaffeinateCTLW] poll failed:', message(error));
  }
}

async function startAction(dispatch, durationId) {
  const started = Date.now();
  if (started - lastStartAt < RATE_MS) {
    console.warn('[CaffeinateCTLW] start skipped: last start < ' + RATE_MS + ' ms ago');
    return;
  }
  lastStartAt = started;
  const seconds = durationOf(durationId).seconds;
  try {
    const binary = await resolveBinary();
    const raw = String(await run(startSnippet(binary, seconds)));
    const markAt = raw.lastIndexOf(EXIT_MARK);
    const line = markAt >= 0 ? raw.slice(0, markAt) : raw;
    console.log('[CaffeinateCTLW] start:', clean(line));
    if (line.includes('start:ok')) {
      dispatch({
        type: 'started',
        duration: durationId,
        startedAt: started,
        expiresAt: seconds ? started + seconds * 1000 : null,
      });
    } else {
      console.warn('[CaffeinateCTLW] start did not produce a process');
      dispatch({ type: 'stopped' });
    }
  } catch (error) {
    console.warn('[CaffeinateCTLW] start failed:', message(error));
    dispatch({ type: 'stopped' });
  }
  await poll(dispatch);
}

async function stopAction(dispatch) {
  try {
    const out = clean(await run(STOP_SNIPPET));
    console.log('[CaffeinateCTLW] stop:', out);
  } catch (error) {
    console.warn('[CaffeinateCTLW] stop failed:', message(error));
  }
  dispatch({ type: 'stopped' });
  await poll(dispatch);
}

function startSession(dispatch, durationId) {
  enqueue(() => startAction(dispatch, durationId));
}

function stopSession(dispatch) {
  enqueue(() => stopAction(dispatch));
}
/* ------------------------------------------------------------------ *
 * styles
 * ------------------------------------------------------------------ */

// Icons are drawn here rather than taken from SF Symbols, so the widget can be
// redistributed without licence questions. 16-unit grid, rendered at 14 px.
const ICONS = {
  // Figure-eight lemniscate: the "no timeout" duration.
  infinity: () => <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.3 5.6C3.1 5.6 3.1 10.4 5.3 10.4 8 10.4 8 5.6 10.7 5.6c2.2 0 2.2 4.8 0 4.8C8 10.4 8 5.6 5.3 5.6z"
      fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
};

export const className = `
  top: ${top}px; left: ${left}px; width: ${width}px;
  /* Static height, sized to the full layout (header + control row): the card
     no longer grows and shrinks as caffeinate starts or stops. */
  height: 89px;
  display: flex; flex-direction: column;
  overflow: hidden;
  box-sizing: border-box; padding: 14px 16px; border-radius: 22px;
  ${theme('light', '0, 0, 0', '255, 255, 255', { opacity: .55, sheen: .35, edge: .75, edgeSoft: .5 })}
  @media (prefers-color-scheme: dark) {
    ${theme('dark', '255, 255, 255', '0, 0, 0', { opacity: .75, sheen: .08, edge: .18, edgeSoft: .1 })}
  }
  color: rgb(var(--fg));
  font: ${fontSize}px/1.4 ${fontFamily};
  -webkit-font-smoothing: antialiased;
  -webkit-user-select: none; user-select: none; -webkit-user-drag: none; cursor: default;
  --running: ${accents.running}; --busy: ${accents.busy}; --broken: ${accents.broken};
  --running-rgb: ${channels(accents.running, '47, 191, 113')};
  --busy-rgb: ${channels(accents.busy, '220, 162, 18')};
  --broken-rgb: ${channels(accents.broken, '242, 75, 125')};

  background:
    radial-gradient(120% 90% at 0% 0%, rgba(255, 255, 255, var(--sheen)) 0%, rgba(255, 255, 255, 0) 55%),
    rgba(var(--bg), var(--opacity));
  ${blur ? '-webkit-backdrop-filter: blur(24px) saturate(1.6); backdrop-filter: blur(24px) saturate(1.6);' : ''}
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, var(--edge)),
    inset 0 0 0 1px rgba(var(--fg), .08),
    0 12px 32px rgba(0, 0, 0, .22);

  * { box-sizing: border-box; }

  /* The header row carries the widget name on the left, and the rest of the
     row is the status area: text and countdown (or the infinity icon for a
     no-timeout session). The Start/Stop button below is the only control. */
  header { flex: 0 0 auto; display: flex; align-items: center; gap: 9px; line-height: 1;
           /* Pinned to the running status text height: without it the row is
              as tall as the smaller idle label and the card below jumps. */
           height: ${textSize(13)}; margin: 4px 0 10px; padding-bottom: 10px; }
  .label { font-family: ui-rounded, ${fontFamily}; font-size: ${textSize(11)}; font-weight: 600;
           letter-spacing: .02em; color: rgba(var(--fg), .45); flex-shrink: 0; margin-right: auto; }
  .status { flex: 0 0 auto; font-size: ${textSize(13)}; white-space: nowrap;
            color: rgba(var(--fg), .55); }
  .status.awake { color: rgba(var(--fg), .95); font-weight: 500; }
  /* While a session runs, the status text and the timer sit inside a .live
     group and a soft light beam sweeps back and forth behind just them —
     not across the widget name. The beam runs inside a full-width track whose
     mask fades it out toward both edges, so it never cuts hard at the clip
     boundary; text and timer are siblings above the track and unaffected. */
  .live { display: flex; align-items: center; gap: 9px; position: relative;
          overflow: hidden; isolation: isolate; padding: 3px 4px; margin: -3px -4px; }
  .live .beamtrack {
    position: absolute; top: -5px; bottom: -5px; left: 0; right: 0; z-index: 0; pointer-events: none;
    -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 14%, #000 86%, transparent 100%);
    mask-image: linear-gradient(90deg, transparent 0, #000 14%, #000 86%, transparent 100%);
  }
  .live .beamtrack::before {
    content: '';
    position: absolute; top: 0; bottom: 0; left: 0; width: 60%;
    border-radius: 6px;
    background: linear-gradient(90deg, transparent, rgba(var(--running-rgb), .3), transparent);
    animation-name: caffeinatectlw-beam; animation-duration: 2.6s;
    animation-timing-function: ease-in-out; animation-iteration-count: infinite;
    animation-direction: alternate;
  }
  .live > * { position: relative; z-index: 1; }

  .countdown { font-variant-numeric: tabular-nums; font-size: ${textSize(12)}; font-weight: 500;
               color: rgba(var(--fg), .75); }
  .countdown svg { width: 12px; height: 12px; display: block; }

  /* The primary control is one button that changes state: it starts a session
     and becomes that session's stop button. While a timed session runs, the
     remaining share shows as a single gradient painted on the button itself,
     like coffee left in the cup — dark at its left boundary, brightest at the
     right. */
  /* Start/Stop and the duration chips share one row and never wrap. No
     overflow hidden here: the tooltips float above the row and would be
     clipped by it. */
  .controls { display: flex; flex-wrap: nowrap; align-items: center; gap: 4px; padding: 0;
              flex-shrink: 0; position: relative; }
  .action { position: relative; display: flex; align-items: center; gap: 8px;
            /* Fixed width: the label flips between Start and Stop, and a
               pill that resized on every click would drag the chips beside it
               back and forth. */
            width: 64px; height: 32px; padding: 0 12px; border: 0; border-radius: 16px;
            font: inherit; text-align: center; justify-content: center;
            cursor: pointer; overflow: hidden;
            flex-shrink: 0;
            /* Start and Stop share one look: the green session tint. Only the
               label differs; a timed session paints its gradient over it. */
            background: rgba(var(--running-rgb), .26);
            box-shadow: inset 0 1px 2px rgba(0, 0, 0, .1), inset 0 0 0 1px rgba(var(--running-rgb), .35);
            transition: background-color .18s ease; }
  .action:hover:not(:disabled) { background: rgba(var(--running-rgb), .34); }
  .action:disabled { opacity: .55; cursor: default; }
  .action:focus-visible { outline: 2px solid rgba(var(--fg), .8); outline-offset: 2px; }
  .action > * { position: relative; z-index: 1; }
  .action-label { font-size: ${textSize(12)}; font-weight: 600;
                  color: rgba(var(--fg), .95); }
  /* With the gradient present the static tint stands down: it showed as a
     dark band artifact under the gradient. */
  .action.timed, .action.timed:hover { background: transparent; }

  /* Tooltips follow LimaCTLW's look: a small glass pill above the control —
     but all of them share one fixed position, the left content edge of the
     control row (the .controls box is the positioning context), so they never
     drift with the control they describe. Shows on :hover and :focus-within,
     which — like clicks — only reach the widget while Übersicht's interaction
     shortcut is held. */
  /* The first wrapper holds the Start/Stop button and carries the auto
     margin: it keeps the button on the left edge and pushes every duration
     chip to the right edge, leaving the space between them empty. */
  .act-wrap:first-child { margin-right: auto; }
  .act-wrap { display: flex; align-items: center; }
  .tip { position: absolute; bottom: calc(100% + 7px); left: 0;
         padding: 4px 8px; border-radius: 7px; background: rgb(var(--bg));
         box-shadow: 0 4px 14px rgba(0, 0, 0, .18), inset 0 0 0 1px rgba(var(--fg), .1);
         font-size: ${textSize(11)}; font-weight: 500; line-height: 1.3; white-space: nowrap;
         color: rgba(var(--fg), .9); opacity: 0; visibility: hidden;
         pointer-events: none; transition: opacity .12s ease; z-index: 3; }
  .act-wrap:hover .tip, .act-wrap:focus-within .tip { opacity: 1; visibility: visible; }

  /* The duration chips fill the row under the Start/Stop button. */


  .chip { padding: 0 8px; height: 24px; border: 0; border-radius: 12px; flex-shrink: 0;
          font: inherit; font-size: ${textSize(11)}; font-weight: 500;
          color: rgba(var(--fg), .8); background: rgba(var(--fg), .08); cursor: pointer;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, var(--edge-soft)),
                      inset 0 0 0 1px rgba(var(--fg), .06);
          transition: color .15s ease, background-color .15s ease, transform .1s ease; }
  .chip:hover:not(:disabled) { color: rgb(var(--fg)); background: rgba(var(--fg), .16); }
  .chip:active:not(:disabled) { transform: scale(.94); }
  .chip:focus-visible { outline: 2px solid rgba(var(--fg), .8); outline-offset: 1px; }
  .chip:disabled { opacity: .35; cursor: default; }
  .chip svg { width: 12px; height: 12px; display: block; }
  /* The selected duration is only highlighted while it matches the running
     session, so a change shows as a restart, not as if it had always been so. */
  .chip.picked { color: rgba(var(--fg), .9); background: rgba(var(--fg), .14);
                 box-shadow: inset 0 0 0 1px rgba(var(--fg), .35); }


  --caffeinatectlw-scrollbar-thumb: transparent;
  &:hover { --caffeinatectlw-scrollbar-thumb: rgba(var(--fg), .4); }
`;

/* ------------------------------------------------------------------ *
 * widget state
 * ------------------------------------------------------------------ */

// Emotion scopes @keyframes names declared inside `className` but leaves the
// animation-name reference untouched, so the animation never binds. Defining
// the keyframes in a plain stylesheet keeps the names literal. 60% beam width:
// -110% clears the left edge, 230% clears the right.
const KEYFRAMES = '@keyframes caffeinatectlw-beam { from { transform: translateX(-110%); }'
  + ' to { transform: translateX(230%); } }';

export const initialState = {
  session: null,      // derived from the process table: { startedAt, expiresAt } or null
  duration: '1h',     // duration the next start would get
  procs: [],          // running caffeinate processes: { pid, command }
  running: false,     // any caffeinate process exists
  now: 0,
};

export const updateState = (event, state = initialState) => reducer(event, state);

const reducer = (event, state = initialState) => {
  const now = Date.now();

  switch (event.type) {
    case 'procs': {
      // The process table is the truth. With several caffeinates the Mac can
      // sleep only when the last assertion drops: expiresAt = max, and any
      // process without -t keeps it awake until stopped.
      const procs = Array.isArray(event.procs) ? event.procs : [];
      if (!procs.length) {
        return { ...state, procs: [], running: false, session: null };
      }
      let startedAt = Infinity;
      let expiresAt = null;
      let infinite = false;
      for (const p of procs) {
        if (p.startedAt < startedAt) startedAt = p.startedAt;
        if (p.expiresAt === null) infinite = true;
        else if (!infinite && (expiresAt === null || p.expiresAt > expiresAt)) expiresAt = p.expiresAt;
      }
      return {
        ...state,
        procs: procs.map(p => ({ pid: p.pid, command: p.command })),
        running: true,
        session: {
          startedAt,
          expiresAt: infinite ? null : expiresAt,
        },
      };
    }
    case 'started': {
      // Optimistic until the next poll confirms from ps.
      return {
        ...state,
        duration: event.duration || state.duration,
        running: true,
        session: { startedAt: event.startedAt, expiresAt: event.expiresAt },
      };
    }
    case 'stopped':
      return { ...state, running: false, session: null, procs: [] };
    case 'tick': {
      // A timed session that ran out just ends (caffeinate -t exited itself);
      // the next poll confirms and clears the running flag.
      if (state.session && state.session.expiresAt && now >= state.session.expiresAt) {
        return { ...state, session: null };
      }
      return { ...state, now };
    }
    default:
      return state;
  }
};

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

// Countdown, one format for every range, hours always shown: "2h 30min",
// "8h 0min", "0h 45min". No seconds — the card refreshes every few seconds,
// so they would be noise.
const countdown = ms => {
  const minutes = Math.max(0, Math.ceil(ms / 60000));
  return `${Math.floor(minutes / 60)}h ${minutes % 60}min`;
};

export const command = async dispatch => {
  // Advance the countdown, then read the caffeinate process table.
  dispatch({ type: 'tick' });
  await poll(dispatch);
};

/* ------------------------------------------------------------------ *
 * render
 * ------------------------------------------------------------------ */

const Chip = ({ name, onClick, picked, disabled }) => (
  <button type="button"
    className={`chip${picked ? ' picked' : ''}`}
    disabled={disabled}
    onClick={disabled ? undefined : onClick}>{name}</button>
);

export const render = (state = initialState, dispatch) => {
  const now = finite(state.now) ? state.now : Date.now();
  const running = Boolean(state.running);
  const session = state.session || null;
  const duration = durationOf(state.duration);
  const timed = Boolean(session && session.expiresAt);
  // `now` is the last refresh tick, which can predate the moment the session
  // (re)started by up to one interval. Clamping to the span keeps the countdown
  // from showing a bonus minute, and the wash from exceeding full.
  const span = timed ? session.expiresAt - session.startedAt : 0;
  const remaining = timed ? Math.max(0, Math.min(session.expiresAt - now, span)) : 0;
  const pct = span > 0 ? Math.round(remaining / span * 100) : 0;
  // The wash fills the whole button and covers the remaining share: dark from
  // the left edge, brightening toward the right. Every stop keeps a minimum
  // gap so the gradient is continuous at every fill level — never a step.
  const edge = Math.max(0, Math.min(100 - pct, 92));
  const mid = Math.min(100, edge + Math.max(4, Math.round((100 - edge) * 0.45)));

  // The chips mirror what is actually running: a derived span matching a
  // duration highlights that chip; an infinite session highlights ∞; when
  // idle, the chip chosen for the next start is highlighted.
  let pickedId = duration.id;
  if (running && session) {
    pickedId = session.expiresAt
      ? (DURATIONS.find(d => d.seconds && Math.abs(d.seconds * 1000 - span) < 1500) || {}).id || null
      : 'always';
  }

  const procTip = state.procs && state.procs.length
    ? state.procs.map(p => `pid ${p.pid} · ${p.command}`).join('\n')
    : undefined;

  return <section aria-label={label}>
    <style>{KEYFRAMES}</style>
    <header>
      <span className="label">{label}</span>
      {running ? <span className="live">
        <span className="beamtrack" aria-hidden="true" />
        <span className="status awake">Caffeinating</span>
        {timed ? <span className="countdown">{countdown(remaining)}</span> : null}
        {running && !timed ? <span className="countdown" title="no timeout">{ICONS.infinity()}</span> : null}
      </span> : null}
    </header>

    <div>
      <div className="controls">
        <span className="act-wrap">
          <button type="button"
            className={`action${timed ? ' timed' : ''}`}
            title={procTip}
            style={timed ? {
              backgroundImage: `linear-gradient(90deg,`
                + ` rgba(var(--running-rgb), .10) ${edge}%,`
                + ` rgba(var(--running-rgb), .16) ${mid}%,`
                + ` rgba(var(--running-rgb), .30) 100%)`,
            } : undefined}
            onClick={() => running ? stopSession(dispatch) : startSession(dispatch, state.duration)}>
            <span className="action-label">{running ? 'Stop' : 'Start'}</span>
          </button>
          <span className="tip" aria-hidden="true">
            {running ? 'Stop keeping the computer awake' : 'Start keeping the computer awake'}
          </span>
        </span>
        {DURATIONS.map(item => (
          <span className="act-wrap" key={item.id}>
            <Chip name={item.id === 'always' ? ICONS.infinity() : item.name}
              picked={pickedId === item.id}
              onClick={() => startSession(dispatch, item.id)} />
            <span className="tip" aria-hidden="true">
              {item.seconds
                ? `Keep awake for ${Math.floor(item.seconds / 3600)}h ${Math.round(item.seconds % 3600 / 60)}min`
                : 'Keep awake for as long as this runs'}
            </span>
          </span>
        ))}
      </div>
    </div>
  </section>;
};
