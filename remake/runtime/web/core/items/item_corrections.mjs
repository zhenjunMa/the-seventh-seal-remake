// Remake bug fixes are applied to live copies after source/config validation.
// The original Object.ITM records and their fingerprints remain unchanged.

const bytes = (hex, length) =>
  typeof hex === 'string' && new RegExp(`^(?:[0-9a-f]{2}){${length}}$`, 'i').test(hex)
    ? Uint8Array.from(hex.match(/../g), (value) => parseInt(value, 16))
    : null;
const hex = (raw) => Array.from(raw, (value) => value.toString(16).padStart(2, '0')).join('');

// ID 288 胧月玉: original Object.ITM +0x2a8..+0x36e already stores duration=10,
// interval=500, and moon element +999 (+0x9f), but left effect_id=0 and mode=6.
const MOON_ORB_CORRECTED_BLOCK = (() => {
  const block = new Uint8Array(0xc6);
  const view = new DataView(block.buffer);
  block[0] = 1;
  block[1] = 39;
  view.setInt32(2, 10, true);
  view.setInt32(6, 500, true);
  block[0xb] = 7;
  view.setInt32(0x9f, 999, true);
  return hex(block);
})();

/**
 * ID 134 繁星: original Object.ITM +0x2a8..+0x36e already encodes mode=7
 * (all-status immunity) with permanent duration=-1, but left effect_id=0.
 */
export function correctedEquipmentPassive(definition) {
  if (definition?.id !== 134 || definition.runtime_enabled === false) return null;
  const raw = bytes(definition.raw_hex, 959);
  if (!raw || raw[0x24] !== 2 || raw[0x25] !== 5) return null;
  const block = raw.slice(0x2a8, 0x36e);
  const view = new DataView(block.buffer);
  if (block[1] !== 0 || block[0xb] !== 7 || block[0x10] !== 0 || view.getInt32(2, true) !== -1) return null;
  block[1] = 39;
  return {
    kind: 'status-immunity',
    effect_id_raw: 39,
    mode_raw: 7,
    effect_raw_hex: hex(block),
    definition_offset: 0x2a8,
    effect_bytes: 0xc6,
    application_chance_raw: block[0x11],
    remake_correction: 'star-all-status-immunity',
  };
}

/**
 * ID 288 胧月玉: original Object.ITM left animation_skill_id=0, effect_id=0,
 * and mode=6, making it inert in battle. Mirror sibling ID 287 日曜's battle
 * support contract while keeping the original duration=10 and moon +999 block.
 */
export function correctItemDefinition(definition) {
  if (definition?.id !== 288 || definition.behavior?.kind !== 'native-inert-item') return definition;
  const raw = bytes(definition.raw_hex, 959);
  if (!raw || raw[0x24] !== 5 || raw[0x25] !== 4) return definition;
  const block = raw.slice(0x2a8, 0x36e);
  const view = new DataView(block.buffer);
  if (
    block[1] !== 0 ||
    block[0xb] !== 6 ||
    block[0x10] !== 0 ||
    view.getInt32(2, true) !== 10 ||
    view.getInt32(0x9f, true) !== 999
  ) {
    return definition;
  }
  return {
    ...definition,
    use_in_field: false,
    use_in_battle: true,
    effect: {
      restore_hp_flat: 0,
      restore_mp_flat: 0,
      restore_hp_percent: 0,
      restore_mp_percent: 0,
      revive: false,
    },
    behavior: {
      ...definition.behavior,
      kind: 'status-support',
      implemented_scope: ['battle-static-status-aggregation', 'battle-mode7-status-immunity'],
      unverified_scope: [],
    },
    battle: {
      animation_skill_id_raw_142: 17,
      all_targets_raw_156: raw[0x156],
      same_side_raw_157: raw[0x157],
      effect_kind_raw_2b3: 7,
      preparation_delay_added: 0,
      target_state_max_exclusive: 4,
      target_immune_must_be_zero: true,
      consume_only_on_native_success: true,
    },
    remake_correction: 'moon-orb-all-status-immunity',
  };
}

export function correctedItemStatusEffect(itemId, statusData) {
  if (Number(itemId) !== 288 || !statusData?.effects?.['39']) return null;
  return {
    item_id: 288,
    effect_id_raw: 39,
    mode_raw: 7,
    effect_raw_hex: MOON_ORB_CORRECTED_BLOCK,
    remake_correction: 'moon-orb-all-status-immunity',
  };
}

export function correctedItemStatusEffects(statusData) {
  const moonOrb = correctedItemStatusEffect(288, statusData);
  return moonOrb ? [moonOrb] : [];
}

/**
 * Register a battle presentation entry for corrected battle item ID 288 so
 * BattleView / BattleAssetPlan can play the acting role's native skill-17 item
 * animation without altering item_presentation.json.
 */
export function addCorrectedItemPresentations(itemMeta) {
  if (!itemMeta?.items || itemMeta.items['288']) return itemMeta;
  itemMeta.items['288'] = {
    id: 288,
    name: '胧月玉',
    animation_skill_id_raw_142: 17,
    effect_id: null,
    effect_token_raw_126: '',
    remake_correction: 'moon-orb-all-status-immunity',
  };
  return itemMeta;
}
