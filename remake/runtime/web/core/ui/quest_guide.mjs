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

const SEAL_SUBQUEST_IDS = new Set([
  'seal-rofi-tablet',
  'seal-wind-harp',
  'seal-sido-antidote',
  'seal-fire-tablet',
]);

export function questGuideSections(journal = []) {
  const active = journal
    .filter(row => row && (row.status === 'active' || row.status === 'available'))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const main = active.filter(row => row.category === 'main');
  const rawSide = active.filter(row => row.category !== 'main');
  const sealSubs = rawSide.filter(row => SEAL_SUBQUEST_IDS.has(row.id));
  const side = [];
  let attachedSealSubs = false;
  for (const row of rawSide) {
    if (SEAL_SUBQUEST_IDS.has(row.id)) continue;
    if (row.id === 'seal-region' && sealSubs.length) {
      attachedSealSubs = true;
      side.push({
        ...row,
        hideSummary: row.stage === 'collect-tablets',
        subItems: sealSubs,
      });
    } else {
      side.push(row);
    }
  }
  if (!attachedSealSubs && sealSubs.length) {
    side.push({
      id: 'seal-region',
      name: '封印遗迹',
      category: 'side',
      order: 20,
      stage: 'collect-tablets',
      status: 'active',
      hideSummary: true,
      subItems: sealSubs,
    });
    side.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }
  return {main, side};
}

export function resolveQuestGuideLayout({
  fullscreen = false,
  release = false,
  leftGutter = 0,
  screenWidth = 640,
  screenHeight = 480,
  viewportHeight = screenHeight,
} = {}) {
  const gutter = Math.max(0, Math.floor(leftGutter));
  if (fullscreen || release) {
    const width = Math.min(Math.max(gutter - 16, 240), 360);
    return {
      mode: 'letterbox',
      width,
      left: 14,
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
