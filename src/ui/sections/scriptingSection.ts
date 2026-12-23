/**
 * The Scripting tab: play a script, record one, say how it is eased, keep it under
 * a name, and mend it a gesture at a time.
 *
 * Everything here acts on the project's own script (`Status.scripting`). Saved
 * scripts are copies: loading one puts a copy in the project.
 */

import type { BladeApi, ButtonApi, FolderApi, ListBladeApi, TextBladeApi } from 'tweakpane';
import type { Status } from '../../orchestrator/commands.ts';
import { MAX_NAME_LENGTH, cleanName } from '../../light/lightPresets.ts';
import {
  MAX_SMOOTHING,
  MAX_SPEED,
  MIN_SPEED,
  type Script,
  type Scripting,
} from '../../script/script.ts';
import { parseScriptFile, scriptFile } from '../../script/scriptDocument.ts';
import { scriptRows, withEnd, withRowAt, withoutRow } from '../../script/scriptEdit.ts';
import { ScriptLibrary } from '../../script/scriptLibrary.ts';
import { scriptSeconds } from '../../script/scriptPlayer.ts';
import { sanitizeName } from '../../config/persistence.ts';
import { downloadRecording } from '../../recorder/saveFile.ts';
import { spanRow } from '../spanRow.ts';
import type { SectionContext, SectionHandle } from './section.ts';

/** A list longer than this is a flood of strokes nobody will go through. */
const MAX_ROWS = 400;
const NOTHING = '—';

const group = (n: number): string => Math.round(n).toLocaleString('en-US');

/** What the name field holds. It outlives the section, which is rebuilt often. */
let sharedName = '';

export function buildScriptingSection(
  folder: FolderApi,
  status: Status,
  ctx: SectionContext,
): SectionHandle {
  const library = new ScriptLibrary();
  let scripting = status.scripting;
  const edit = (change: Partial<Scripting>): void => {
    ctx.send({ kind: 'editScripting', change });
  };
  const help = (blade: BladeApi, id: string, title: string, body: string): void => {
    blade.element.dataset['setting'] = `scripting.${id}`;
    ctx.tooltip.attach(blade.element, { title, body });
  };
  const button = (
    into: FolderApi,
    id: string,
    title: string,
    body: string,
    onClick: () => void,
  ): ButtonApi => {
    const api = into.addButton({ title });
    help(api, id, title, body);
    spanRow(api.element, `scripting.${id}`);
    api.on('click', onClick);
    return api;
  };

  // -- play and record --------------------------------------------------------

  const play = button(
    folder,
    'play',
    'Play Script',
    'Restarts the simulation and plays the script with the interface out of the ' +
      'way. Space pauses it. Any other key, click or scroll ends it and puts back ' +
      'your project, settings, camera and walls as they were.',
    () => {
      // A focused button would take the Space that is meant to pause.
      (document.activeElement as HTMLElement | null)?.blur();
      ctx.send({ kind: 'playScript' });
    },
  );
  const record = button(
    folder,
    'record',
    'Record Script',
    'Restarts the simulation and records what you do: the camera, settings, light, ' +
      'physics rate, children, undo, shoves and walls. Walls you have already drawn ' +
      'are kept, and go into the script. Pause to set something up at one moment.',
    () => ctx.send({ kind: 'recordScript' }),
  );
  const summary = document.createElement('div');
  summary.style.cssText = NOTE_CSS;
  summary.dataset['scripting'] = 'summary';

  // -- playback ----------------------------------------------------------------

  const playback = folder.addFolder({ title: 'Playback', expanded: true });
  const refreshers: ((s: Scripting) => void)[] = [];

  /** A slider whose travel is bent: `value` and `position` map it both ways. */
  const slider = (
    field: 'speed' | 'smoothCamera' | 'smoothSliders' | 'smoothRate',
    label: string,
    body: string,
    value: (pos: number) => number,
    position: (v: number) => number,
    text: (v: number) => string,
  ): void => {
    const handle = { pos: position(scripting[field]) };
    const blade = playback.addBinding(handle, 'pos', {
      label,
      min: 0,
      max: 1,
      format: () => text(scripting[field]),
    });
    help(blade, field, label, body);
    // The box is a readout: what it would take in is a position.
    const input = blade.element.querySelector('input');
    if (input !== null) input.readOnly = true;
    blade.on('change', (ev) => {
      if (ctx.isRefreshing()) return;
      const next = value(ev.value);
      scripting = { ...scripting, [field]: next };
      if (input !== null) input.value = text(next);
      edit({ [field]: next });
    });
    refreshers.push((s) => {
      // Not while it says the same: a rounded value would pull at the handle.
      if (value(handle.pos) !== s[field]) handle.pos = position(s[field]);
    });
  };
  const smoothing = (
    field: 'smoothCamera' | 'smoothSliders' | 'smoothRate',
    label: string,
    body: string,
  ): void => {
    slider(
      field,
      label,
      body,
      (pos) => Number((MAX_SMOOTHING * pos ** 3).toFixed(2)),
      (v) => Math.cbrt(v / MAX_SMOOTHING),
      (v) => `${v.toFixed(2)}s`,
    );
  };
  const octaves = Math.log(MAX_SPEED / MIN_SPEED);
  slider(
    'speed',
    'Speed',
    'How many of the script’s physics steps to run in a frame, against how many ' +
      'there were when it was recorded. Everything still happens at the same steps. ' +
      'Videos have a speed of their own, in the Video tab.',
    (pos) => Number((MIN_SPEED * Math.exp(octaves * pos)).toPrecision(2)),
    (v) => Math.log(v / MIN_SPEED) / octaves,
    (v) => `${String(v)}x`,
  );
  smoothing(
    'smoothCamera',
    'Camera Smoothing',
    'Eases camera moves over this many seconds. At 0 they are just as recorded, and ' +
      'one made while paused is a cut.',
  );
  smoothing(
    'smoothSliders',
    'Slider Smoothing',
    'Eases changes to sliders over this many seconds. A new behavior or a loaded ' +
      'project always arrives at once.',
  );
  smoothing(
    'smoothRate',
    'Rate Smoothing',
    'Eases changes of the physics rate over this many seconds, always during the ' +
      'slower part: speeding up starts where you did it, and slowing down is over by ' +
      'then. So what you slowed down to watch plays slowly.',
  );
  const loop = { on: scripting.loop };
  const loopBlade = playback.addBinding(loop, 'on', { label: 'Loop' });
  help(loopBlade, 'loop', 'Loop', 'Start over at the end, instead of handing back to you.');
  loopBlade.on('change', (ev) => {
    if (!ctx.isRefreshing()) edit({ loop: ev.value });
  });
  refreshers.push((s) => (loop.on = s.loop));

  // -- saved scripts -------------------------------------------------------------

  const saved = folder.addFolder({ title: 'Saved Scripts', expanded: false });
  const list = saved.addBlade({
    view: 'list',
    label: 'Load',
    options: [{ text: NOTHING, value: '' }],
    value: '',
  }) as ListBladeApi<string>;
  help(
    list,
    'load',
    'Load',
    'Puts a copy of a saved script in this project, with its smoothing and speed. ' +
      'Undo Script Change brings back the one it replaces.',
  );
  const name = saved.addBlade({
    view: 'text',
    label: 'Name',
    parse: (v: string) => v,
    value: sharedName,
  }) as TextBladeApi<string>;
  help(name, 'name', 'Name', 'The name Save and Delete act on.');
  const nameInput = name.element.querySelector('input')!;
  nameInput.maxLength = MAX_NAME_LENGTH;
  nameInput.placeholder = 'Name to save as';
  nameInput.addEventListener('input', () => {
    sharedName = nameInput.value;
    paintSaved();
  });
  const say = (text: string): void => {
    note.textContent = text;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => (note.textContent = ''), 4000);
  };
  let noteTimer: ReturnType<typeof setTimeout> | undefined;

  const save = button(saved, 'save', 'Save Script', 'Keep this script in this browser.', () => {
    const ok = library.save(sharedName, scripting);
    say(ok ? 'Saved' : 'The browser would not store it. Export it to a file instead.');
    paintSaved();
  });
  let asking = '';
  const remove = button(saved, 'delete', 'Delete Script', 'Asks once more.', () => {
    const target = cleanName(sharedName);
    if (asking !== target) {
      asking = target;
      setTimeout(() => {
        asking = '';
        paintSaved();
      }, 3000);
    } else {
      asking = '';
      say(library.delete(target) ? 'Deleted' : 'Could not delete it');
    }
    paintSaved();
  });
  const toFile = button(saved, 'export', 'Export to File…', 'Download this script.', () => {
    const base = sanitizeName(sharedName) || sanitizeName(ctx.status().projectName) || 'script';
    const text = scriptFile(cleanName(sharedName), scripting);
    downloadRecording(new Blob([text], { type: 'application/json' }), `${base}.script.json`);
  });
  button(saved, 'import', 'Import from File…', 'Open a script file in this project.', () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.json,application/json';
    picker.addEventListener('change', () => {
      void picker.files?.[0]?.text().then((text) => {
        const read = parseScriptFile(text);
        if (read === null) return say('That is not a script file.');
        setName(read.name);
        edit({ ...read.scripting, enabled: true });
        say('Loaded');
      });
    });
    picker.click();
  });
  const note = document.createElement('div');
  note.style.cssText = NOTE_CSS;

  function setName(value: string): void {
    sharedName = value;
    name.value = value;
    paintSaved();
  }

  let writing = false;
  let shownNames = '';
  function paintSaved(): void {
    const names = library.names();
    const own = names.includes(cleanName(sharedName));
    save.title = own ? 'Update Script' : 'Save Script';
    save.disabled = scripting.script === null || cleanName(sharedName) === '';
    remove.disabled = !own;
    remove.title = asking === '' ? 'Delete Script' : 'Click Again to Delete';
    const key = JSON.stringify(names);
    if (key === shownNames) return;
    shownNames = key;
    writing = true;
    list.options = [
      { text: NOTHING, value: '' },
      ...names.map((n) => ({ text: n, value: n })),
    ];
    list.value = '';
    writing = false;
  }
  list.on('change', (ev) => {
    if (writing || ev.value === '') return;
    const chosen = library.load(ev.value);
    if (chosen === null) return say('That script could not be read.');
    setName(ev.value);
    edit({ ...chosen, enabled: true });
    // Back to the dash: it is a copy now, and may be edited.
    writing = true;
    list.value = '';
    writing = false;
    say(`Loaded ${ev.value}`);
  });

  // -- the events ----------------------------------------------------------------

  const events = folder.addFolder({ title: 'Events', expanded: true });
  const undo = button(
    events,
    'undo',
    'Undo Script Change',
    'Takes back the last recording, load or edit of the script itself. The ordinary ' +
      'undo leaves scripts alone.',
    () => ctx.send({ kind: 'undoScript' }),
  );
  const clear = button(events, 'clear', 'Clear Script', 'Take the script out of the project.', () =>
    edit({ script: null }),
  );
  const table = document.createElement('div');
  table.style.cssText = TABLE_CSS;
  table.dataset['scripting'] = 'events';

  let shown: Pick<Script, 'events' | 'end'> | null = null;
  function paintEvents(script: Script | null): void {
    // By its events and not by the script, which changes with every edit of a look.
    if (script === shown || (script?.events === shown?.events && script?.end === shown?.end)) return;
    shown = script;
    table.replaceChildren();
    if (script === null) return;
    const tickInput = (at: number, title: string, set: (tick: number) => Script): HTMLElement => {
      const input = document.createElement('input');
      input.value = String(at);
      input.inputMode = 'numeric';
      input.title = title;
      input.style.cssText = TICK_CSS;
      input.addEventListener('change', () => {
        const tick = Number(input.value.replace(/[,\s]/g, ''));
        if (input.value.trim() === '' || !Number.isFinite(tick)) input.value = String(at);
        else edit({ script: set(tick) });
      });
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') input.blur();
      });
      return input;
    };
    const line = (...cells: (HTMLElement | string)[]): void => {
      const row = document.createElement('div');
      row.style.cssText = ROW_CSS;
      for (const cell of cells) {
        if (typeof cell !== 'string') row.append(cell);
        else {
          const el = document.createElement('span');
          el.textContent = cell;
          el.title = cell;
          el.style.cssText = CELL_CSS;
          row.append(el);
        }
      }
      table.append(row);
    };
    const rows = scriptRows(script);
    // Every handler works on the script it was built from, which is the current
    // one: any change to its events rebuilds the list.
    const current = (): Script => scripting.script ?? script;
    for (const row of rows.slice(0, MAX_ROWS)) {
      const gone = document.createElement('button');
      gone.type = 'button';
      gone.textContent = '✕';
      gone.title = `Take out ${row.label}`;
      gone.style.cssText = GONE_CSS;
      gone.addEventListener('click', () => edit({ script: withoutRow(current(), row) }));
      line(
        tickInput(row.from, 'The physics step it starts at', (t) => withRowAt(current(), row, t)),
        row.label,
        row.detail,
        gone,
      );
    }
    if (rows.length > MAX_ROWS) line(`… and ${group(rows.length - MAX_ROWS)} more`);
    line(
      tickInput(script.end, 'The length of the script', (t) => withEnd(current(), t)),
      'End',
      '',
    );
  }

  let summarized: unknown[] = [];
  function paintSummary(s: Status): void {
    const { script, smoothRate, speed } = s.scripting;
    let text = 'No script yet.';
    if (s.scriptRecording !== null) {
      const { ticks, events: count } = s.scriptRecording;
      text = `Recording: ${group(ticks)} steps, ${group(count)} events`;
    } else if (script !== null) {
      const now = [script.events, script.end, smoothRate, speed];
      if (now.every((v, i) => v === summarized[i])) return;
      summarized = now;
      const seconds = scriptSeconds(script, smoothRate, speed);
      summary.textContent = `${group(script.end)} steps · ${seconds.toFixed(1)} s · ${group(script.events.length)} events`;
      return;
    }
    summarized = [];
    if (summary.textContent !== text) summary.textContent = text;
  }

  const paint = (s: Status): void => {
    const recording = s.scriptRecording !== null;
    const had = scripting.script !== null;
    scripting = s.scripting;
    for (const refresh of refreshers) refresh(scripting);
    const empty = scripting.script === null;
    const title = recording ? 'Finish Recording' : 'Record Script';
    if (record.title !== title) record.title = title;
    play.disabled = empty || recording;
    clear.disabled = toFile.disabled = empty;
    undo.disabled = !s.canUndoScript;
    if (had === empty) paintSaved();
    paintSummary(s);
    paintEvents(scripting.script);
  };
  // Once every blade is there: Tweakpane places a new one by counting its siblings,
  // and would count these.
  record.element.after(summary);
  undo.element.before(table);
  save.element.parentElement!.append(note);
  paintSaved();
  paint(status);

  return {
    bindings: [],
    refresh: (s) => {
      // Off, the tab is not there.
      if (s.scripting.enabled) paint(s);
    },
    dispose: () => clearTimeout(noteTimer),
  };
}

const NOTE_CSS =
  'padding:2px 8px 6px;font:10px system-ui,sans-serif;color:rgba(232,232,234,0.6);';
const TABLE_CSS =
  'max-height:280px;overflow-y:auto;margin:0 4px 6px;font:11px system-ui,sans-serif;' +
  'color:#d0d0d4;';
const ROW_CSS =
  'display:flex;align-items:center;gap:6px;padding:2px 0;' +
  'border-bottom:1px solid rgba(255,255,255,0.06);';
const CELL_CSS =
  'flex:1 1 0;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;';
const TICK_CSS =
  'flex:0 0 58px;width:58px;box-sizing:border-box;padding:3px 5px;border:0;border-radius:2px;' +
  'background:rgba(255,255,255,0.08);color:inherit;font:inherit;text-align:right;' +
  'font-variant-numeric:tabular-nums;';
const GONE_CSS =
  'flex:0 0 auto;padding:2px 6px;border:0;border-radius:2px;background:transparent;' +
  'color:rgba(232,232,234,0.6);cursor:pointer;font:inherit;';
