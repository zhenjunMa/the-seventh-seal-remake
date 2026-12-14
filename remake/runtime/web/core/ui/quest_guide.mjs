const preferenceKey = 'seal:quest-guide';
const HIDDEN_PHASES = new Set(['boot', 'startup', 'menu', 'opening', 'loading', 'save-io', 'story-complete']);
export const MIN_LETTERBOX_GUTTER = 152;

export function questGuidePreference(storage = globalThis.localStorage) {
  try { return storage?.getItem(preferenceKey) === 'on'; }
  catch { return false; }
}

export function saveQuestGuidePreference(value, storage = globalThis.localStorage) {
  try { storage?.setItem(preferenceKey, value ? 'on' : 'off'); }
  catch {}
}

export function questGuideVisibleInPhase(phase, {hasScene = false, originPhase = null} = {}) {
  if (!hasScene || !phase || HIDDEN_PHASES.has(phase)) return false;
  if ((phase === 'save-menu' || phase === 'save-io') && originPhase === 'menu') return false;
  return true;
}

export function questGuideSections(journal = []) {
  const active = journal
    .filter(row => row && (row.status === 'active' || row.status === 'available'))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return {
    main: active.filter(row => row.category === 'main'),
    side: active.filter(row => row.category !== 'main'),
  };
}

export function resolveQuestGuideLayout({fullscreen = false, leftGutter = 0, screenWidth = 640, screenHeight = 480, viewportHeight = screenHeight} = {}) {
  const gutter = Math.max(0, Math.floor(leftGutter));
  if (fullscreen && gutter >= MIN_LETTERBOX_GUTTER) {
    const width = Math.min(gutter - 16, 360);
    const left = Math.max(8, Math.floor((gutter - width) / 2));
    return {
      mode: 'letterbox',
      width,
      left,
      maxHeight: Math.max(220, Math.floor(viewportHeight * 0.84)),
    };
  }
  const width = Math.min(Math.max(240, Math.floor(screenWidth * 0.42)), 360);
  return {
    mode: 'overlay',
    width,
    left: 14,
    maxHeight: Math.max(200, Math.floor(screenHeight * 0.78)),
  };
}
