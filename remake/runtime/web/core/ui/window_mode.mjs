const preferenceKey = 'seal:windowed-mode';

export function windowedModePreference(storage = globalThis.localStorage) {
  try { return storage?.getItem(preferenceKey) !== 'off'; }
  catch { return true; }
}

export function saveWindowedModePreference(value, storage = globalThis.localStorage) {
  try { storage?.setItem(preferenceKey, value ? 'on' : 'off'); }
  catch {}
}
