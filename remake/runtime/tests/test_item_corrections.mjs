import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {compileItemConfiguration} from '../web/core/items/item_registry.mjs';
import {WorldStore, encodeSave, decodeSave} from '../web/core/world/world.mjs';
import {initializeChapterItem} from '../web/core/items/native_story_items.mjs';
import {changeEquipment, usableItems, itemTargetEligible, restoreActorWithItem} from '../web/core/items/items.mjs';
import {createPartyActors} from '../web/core/party/party_attributes.mjs';
import {
  initializeNativeStatuses,
  applyNativeItemStatus,
  tickNativeStatuses,
  clearNativeStatuses,
} from '../web/core/battle/battle_status.mjs';
import {visibleBattleStatuses} from '../web/battle_status_view.mjs';
import {addCorrectedItemPresentations, correctItemDefinition} from '../web/core/items/item_corrections.mjs';
import {BattleController} from '../web/core/battle/battle_controller.mjs';
import {resolveAction, applyNativeDamage, createNativeRng} from '../web/core/battle/combat_rules.mjs';
import {partyResourcesForWorld, consumePartyMp} from '../web/core/party/party_attributes.mjs';
import {createPartySample} from '../web/party_sample.mjs';
import {assembleForestSample} from '../web/forest_sample.mjs';
import {commandReady} from './helpers/battle_clock.mjs';

const read = async (name) => JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), 'utf8'));
const copy = (value) => structuredClone(value);
const ZERO = '00'.repeat(0xc6);

const [sourceItems, overrides, attributes, seed, statusData, statusView, itemPresentation] = await Promise.all([
  'web/data/items.json',
  'web/data/config/items.json',
  'web/data/party_combat.json',
  'web/data/opening_seed.json',
  'web/data/forest_status.json',
  'web/data/battle_status_view.json',
  'web/data/item_presentation.json',
].map(read));

const items = compileItemConfiguration(sourceItems, overrides, 'original').data;

function makeInstance(id, quantity = 1) {
  const def = items.definitions[String(id)];
  const raw = initializeChapterItem(def);
  new DataView(raw.buffer).setUint32(4, quantity, true);
  return {
    instance_id: `correction-fixture-${id}`,
    id,
    name: def.name,
    quantity,
    source_raw_hex: Buffer.from(raw).toString('hex'),
  };
}

test('ID 134 繁星 grants permanent mode-7 all-status immunity while preserving original ITM bytes and saves', async () => {
  assert.equal(items.definitions['134'].equipment_passive, undefined);
  assert.equal(parseInt(items.definitions['134'].raw_hex.slice(0x2a9 * 2, 0x2aa * 2), 16), 0);

  const initial = copy(seed);
  initial.opening.status = 'complete';
  initial.inventory.push(makeInstance(134));
  const world = new WorldStore(initial);
  changeEquipment(world, attributes, items, {
    roleId: '001',
    slotId: 'special',
    instanceId: 'correction-fixture-134',
  });

  // Save/load round-trip remains completely intact.
  const saved = world.snapshot();
  assert.deepEqual(await decodeSave(await encodeSave(saved)), saved);

  const actor = createPartyActors(world.snapshot(), attributes, {}, items)[0];
  assert.equal(actor.equipment_passives.length, 1);
  assert.equal(actor.equipment_passives[0].item_id, 134);
  assert.equal(actor.equipment_passives[0].effect_id_raw, 39);
  assert.equal(actor.equipment_passives[0].mode_raw, 7);

  const initialized = initializeNativeStatuses(actor, statusData, undefined, () => 0);
  const activeSlots = initialized.native_status_slots.filter((row) => row.raw_hex !== ZERO);
  assert.equal(activeSlots.length, 1);
  assert.equal(parseInt(activeSlots[0].raw_hex.slice(2, 4), 16), 39);
  assert.equal(parseInt(activeSlots[0].raw_hex.slice(22, 24), 16), 7);

  // Visible battle status uses original 039.dgp sprite.
  const visible = visibleBattleStatuses(initialized, statusView);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].effect.id_raw, 39);

  // Blocks incoming status ailments (e.g. ID 311 逆月镜 instant death, ID 319 加速).
  for (const incomingItemId of [311, 319]) {
    const blocked = applyNativeItemStatus({
      actor: initialized,
      item_id: incomingItemId,
      data: statusData,
      rng: () => 0,
    });
    assert.equal(blocked.applied, false);
    assert.equal(blocked.reason, 'effect-immunity');
  }

  // Permanent duration=-1 ticks animation without expiring.
  const ticked = tickNativeStatuses({
    actor: initialized,
    threshold: 500,
    now: 80,
    data: statusData,
    rng: () => 0,
  });
  assert.equal(ticked.ticks, 1);
  assert.deepEqual(ticked.expired, []);
  assert.equal(ticked.actor.native_status_slots.filter((row) => row.raw_hex !== ZERO).length, 1);
});

test('ID 288 胧月玉 works as an all-ally battle support item granting temporary moon +999 and all-status immunity', () => {
  // Source definition stays untouched.
  assert.equal(items.definitions['288'].behavior.kind, 'native-inert-item');
  const corrected = correctItemDefinition(items.definitions['288']);
  assert.equal(corrected.behavior.kind, 'status-support');
  assert.equal(corrected.battle.all_targets_raw_156, 1);
  assert.equal(corrected.battle.same_side_raw_157, 1);
  assert.equal(corrected.battle.animation_skill_id_raw_142, 17);

  const orb = makeInstance(288, 2);
  assert.equal(usableItems([orb], items, 'battle').length, 1);
  assert.equal(usableItems([orb], items, 'field').length, 0);

  const initial = copy(seed);
  initial.opening.status = 'complete';
  const world = new WorldStore(initial);
  const rawActor = createPartyActors(world.snapshot(), attributes, {}, items)[0];
  const actor = clearNativeStatuses(rawActor, statusData);

  assert.equal(itemTargetEligible(actor, items.definitions['288'], actor), true);

  const applied = restoreActorWithItem(actor, orb, items, {
    scope: 'battle',
    statusData,
    caster: actor,
    rng: () => 0,
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.native_return, 1);
  // Moon element (+0x9f -> 0x0521f5cd) is aggregated to +999.
  assert.equal(applied.actor.status_by_address['0x0521f5cd'], 999);

  // Blocks incoming statuses while active.
  const blocked = applyNativeItemStatus({
    actor: applied.actor,
    item_id: 311,
    data: statusData,
    rng: () => 0,
  });
  assert.equal(blocked.applied, false);
  assert.equal(blocked.reason, 'effect-immunity');

  // Expires after 10 gauge cycles (duration=10), clearing both moon +999 and immunity.
  let current = applied.actor;
  for (let i = 1; i <= 10; i++) {
    const tick = tickNativeStatuses({
      actor: current,
      threshold: 500,
      now: i * 80,
      data: statusData,
      rng: () => 0,
    });
    current = tick.actor;
    if (i < 10) assert.deepEqual(tick.expired, []);
    else assert.deepEqual(tick.expired, [0]);
  }
  assert.equal(current.status_by_address['0x0521f5cd'], 0);
  assert.equal(current.native_status_slots.filter((row) => row.raw_hex !== ZERO).length, 0);

  // Presentation adapter injects ID 288 cleanly without mutating the source JSON file.
  const meta = copy(itemPresentation);
  assert.equal(meta.items['288'], undefined);
  addCorrectedItemPresentations(meta);
  assert.equal(meta.items['288'].animation_skill_id_raw_142, 17);
  assert.equal(meta.items['288'].effect_id, null);
});

test('BattleController executes ID 288 胧月玉 as an all-ally battle item and consumes 1 copy', async () => {
  const [skills, forestCombat, scheduler, forestAi, partyRewards, partyReactions] = await Promise.all([
    'web/data/party_skills.json',
    'web/data/forest_combat.json',
    'web/data/battle_scheduler.json',
    'web/data/forest_ai.json',
    'web/data/party_rewards.json',
    'web/data/party_reactions.json',
  ].map(read));

  const initial = copy(seed);
  initial.opening.status = 'complete';
  initial.inventory.push(makeInstance(288, 2));
  const world = new WorldStore(initial);

  const sample = assembleForestSample(
    createPartySample(world.snapshot(), attributes, skills, null, items),
    forestCombat,
    {map_id: 'M70010', members: [{id: '013'}]},
    {...scheduler, idle_skills: {...scheduler.idle_skills, ...skills.idle_skills}},
    forestAi,
    partyRewards,
    partyReactions,
    statusData,
  );

  let now = 0;
  const battle = new BattleController({
    world,
    itemData: items,
    resolveAction,
    applyDamage: applyNativeDamage,
    resourcesForWorld: partyResourcesForWorld,
    consumeResources: consumePartyMp,
    now: () => now,
    waitTick: async () => {
      now += 20;
    },
    playAction: async () => {},
    playSequence: async () => {},
  });

  battle.start({...sample, rng: createNativeRng(12345)});
  for (const enemy of battle.state.actors.filter((a) => a.side === 'enemy')) enemy.charge.delay = 1000000;

  const orb = battle.items().find((r) => r.id === 288);
  assert.ok(orb, '胧月玉 should appear in battle usable items');
  const preview = battle.commandTargetPreview({instanceId: orb.instance_id, targetId: '001'});
  assert.equal(preview.group, true);
  assert.deepEqual(preview.target_ids, ['001']);

  await commandReady(battle, '001');
  battle.selectPlayer('001');
  await battle.chooseItem(orb.instance_id, '001');

  assert.equal(battle.items().find((r) => r.id === 288).quantity, 1);
  assert.equal(battle.actor('001').status_by_address['0x0521f5cd'], 999);
  assert.equal(
    battle.actor('001').native_status_slots.some(
      (slot) => parseInt(slot.raw_hex.slice(2, 4), 16) === 39 && parseInt(slot.raw_hex.slice(22, 24), 16) === 7,
    ),
    true,
  );
  battle.finish();
  assert.equal(world.value.inventory.find((r) => r.id === 288).quantity, 1);
});
