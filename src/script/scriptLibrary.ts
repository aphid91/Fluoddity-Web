/**
 * Scripts kept under a name, in this browser. Like the Light presets, but a saved
 * script is not a set of values to compare, so nothing says which one is loaded.
 */

import { type PreferenceStorage, browserStorage } from '../prefs/preferences.ts';
import { cleanName } from '../light/lightPresets.ts';
import type { Scripting } from './script.ts';
import { readScripting, writeScripting } from './scriptDocument.ts';

export const SCRIPTS_KEY = 'fluoddity.scripts';

export class ScriptLibrary {
  private readonly storage: PreferenceStorage | null;

  constructor(storage: PreferenceStorage | null = browserStorage()) {
    this.storage = storage;
  }

  private read(): Record<string, unknown> {
    try {
      const data: unknown = JSON.parse(this.storage?.getItem(SCRIPTS_KEY) ?? '{}');
      return typeof data === 'object' && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : {};
    } catch (e) {
      console.warn(`Could not read the saved scripts: ${String(e)}`);
      return {};
    }
  }

  private write(all: Record<string, unknown>): boolean {
    if (this.storage === null) return false;
    try {
      this.storage.setItem(SCRIPTS_KEY, JSON.stringify(all));
      return true;
    } catch (e) {
      console.warn(`Could not store the scripts: ${String(e)}`);
      return false;
    }
  }

  names(): string[] {
    return Object.keys(this.read()).sort((a, b) => a.localeCompare(b));
  }

  /** Null when there is none of that name, or it cannot be read. */
  load(name: string): Scripting | null {
    const all = this.read();
    if (!Object.hasOwn(all, name)) return null;
    const scripting = readScripting(all[name]);
    return scripting.script === null ? null : scripting;
  }

  /** Save, replacing one of the same name. False if the browser would not. */
  save(name: string, scripting: Scripting): boolean {
    const clean = cleanName(name);
    if (clean === '' || scripting.script === null) return false;
    return this.write({ ...this.read(), [clean]: writeScripting(scripting) });
  }

  delete(name: string): boolean {
    const { [name]: _, ...rest } = this.read();
    return this.write(rest);
  }
}
