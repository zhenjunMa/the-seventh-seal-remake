import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  SECRET_TEST_FLAG_BASE,
  SECRET_TEST_BOSSES,
  SECRET_TEST_AREA_FAIRIES,
  SECRET_TEST_HEALER,
  SECRET_TEST_MERCHANT,
  isSecretTestNpc,
  ensureSecretTestGuideNpc,
  decodeSecretTestReturnSnapshot,
  buildPartyStepPrompt,
  applySecretTestPartySelection,
  prepareEnterSecretTestGround,
  prepareLeaveSecretTestGround,
  buildSecretTestBossGroup,
} from '../web/core/story/mtest_challenge.mjs';
import {projectMapStage} from '../web/core/exploration/map_stage.mjs';
import {StoryRepository} from '../web/core/story/story_repository.mjs';
import {runtimeContent, runtimeContentDefinition} from '../web/core/content/content_registry.mjs';
import {validateWorld} from '../web/core/world/world.mjs';
import {DialoguePlayback, dialoguePages} from '../web/core/ui/dialogue.mjs';
import {DialogueView} from '../web/dialogue_view.mjs';

const RUNTIME = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const REPO = path.resolve(RUNTIME, '..', '..');
const WEB = path.join(RUNTIME, 'web');

async function loadJson(rel) {
  return JSON.parse(await readFile(path.join(WEB, rel), 'utf8'));
}

test('secret test NPC hooks match Fire Valley slot 12 and MTEST custom NPCs', () => {
  assert.equal(isSecretTestNpc('M17010', 12), true);
  assert.equal(isSecretTestNpc('M17010', 11), false);
  for (const slot of [10, 11, 12, 13, 14, 15, 27]) {
    assert.equal(isSecretTestNpc('MTEST', slot), true);
  }
  assert.equal(isSecretTestNpc('MTEST', 26), false);
});

test('MTEST area fairies, healer, and merchant menus target valid native records', async () => {
  const mtest = await loadJson('data/story/maps/mtest.json');
  const records = new Map(mtest.chapter.records.map((r) => [r.id, r]));
  for (const [slot, fairy] of Object.entries(SECRET_TEST_AREA_FAIRIES)) {
    assert.ok(fairy.text.length > 0, `slot ${slot} prompt`);
    assert.equal(fairy.choices.at(-1).exit, true);
    for (const choice of fairy.choices) {
      if (choice.record_id) assert.equal(records.get(choice.record_id)?.kind, 5);
    }
  }
  assert.deepEqual(
    SECRET_TEST_HEALER.choices.map((c) => c.text),
    ['治疗！', '离开'],
  );
  assert.equal(records.get(26)?.mutation_type, 2);
  assert.equal(records.get(6)?.mutation_type, 3);
  assert.deepEqual(
    SECRET_TEST_MERCHANT.shop.choices.map((c) => c.text),
    ['回复。', '特殊。', '辅助。', '锻材。', '离开。'],
  );
  for (const choice of SECRET_TEST_MERCHANT.shop.choices) {
    if (choice.record_id) assert.equal(records.get(choice.record_id)?.kind, 8);
  }
});

test('Fire Valley guide fairy (M17010 slot 12) stays visible in endgame saves but untouched during cutscenes', async () => {
  const [seed, storyIndex] = await Promise.all([
    loadJson('data/opening_seed.json'),
    loadJson('data/story/index.json'),
  ]);
  const repo = await StoryRepository.create({
    read: loadJson,
    index: storyIndex,
    content: runtimeContent,
    definition: runtimeContentDefinition,
    currentMap: () => 'M17010',
  });
  await repo.ensureMap('M17010');

  const world = structuredClone(seed);
  world.flags[12] |= 1;
  world.flags[10] |= 16;
  world.map_npc_state = {
    map_id: 'M17010',
    actors: [{slot: 12, x: 1184, y: 1344, direction: 0, hidden: true, action: 0, frame: 0}],
  };
  const projected = await projectMapStage({
    mapId: 'M17010',
    world,
    story: repo.story,
    npcs: repo.resources.npcs_by_map.M17010,
    roles: repo.resources.roles,
    duringAnimation: false,
  });
  assert.equal(projected.find((n) => n.slot_zero_based === 12).hidden, true);

  const duringCutscene = structuredClone(projected);
  ensureSecretTestGuideNpc('M17010', duringCutscene, {duringAnimation: true});
  assert.equal(duringCutscene.find((n) => n.slot_zero_based === 12).hidden, true);

  const forExploration = structuredClone(projected);
  ensureSecretTestGuideNpc('M17010', forExploration, {duringAnimation: false});
  assert.equal(forExploration.find((n) => n.slot_zero_based === 12).hidden, false);
  assert.equal(forExploration.find((n) => n.slot_zero_based === 10).hidden, true);
});

test('sequential party prompts shrink remaining roles and expose 完成编队 from step 2', () => {
  const s1 = buildPartyStepPrompt([]);
  assert.equal(s1.text, '请选择第1位出战成员(1/4)：');
  assert.equal(s1.choices.length, 6);
  assert.equal(s1.choices.some((c) => c.finish), false);
  assert.equal(s1.choices[3].newRow, true);

  const s2 = buildPartyStepPrompt(['003']);
  assert.equal(s2.text, '请选择第2位出战成员(2/4)：');
  assert.equal(s2.choices.length, 6);
  assert.equal(s2.choices.some((c) => c.roleId === '003'), false);
  assert.equal(s2.choices.at(-1).finish, true);
  assert.equal(s2.choices[3].newRow, true);

  const s3 = buildPartyStepPrompt(['003', '006']);
  assert.equal(s3.text, '请选择第3位出战成员(3/4)：');
  assert.equal(s3.choices.length, 5);
  assert.equal(s3.choices.at(-1).finish, true);
  assert.equal(s3.choices[3].newRow, true);

  const s4 = buildPartyStepPrompt(['003', '006', '001']);
  assert.equal(s4.text, '请选择第4位出战成员(4/4)：');
  assert.equal(s4.choices.length, 4);
  assert.equal(s4.choices.at(-1).finish, true);
  assert.equal(s4.choices[2].newRow, true);
});

test('all 6 MTEST bosses including 031C 沙帝斯 and 085 神之甲胄 build valid scripted battle groups', () => {
  assert.deepEqual(
    SECRET_TEST_BOSSES.map((b) => b.id),
    ['031C', '033', '034', '085', '032', '077'],
  );
  for (const boss of SECRET_TEST_BOSSES) {
    const group = buildSecretTestBossGroup(boss);
    assert.equal(group.kind, 'scripted');
    assert.equal(group.map_id, 'MTEST');
    assert.equal(group.stage, boss.stage);
    if (boss.id === '031C') {
      assert.deepEqual(
        group.members.map((m) => [m.id, m.source_slot]),
        [['031C', 0], ['031A', 2], ['031B', 4]],
      );
    } else {
      assert.deepEqual(group.members.map((m) => m.id), [boss.id]);
    }
  }
});

test('enter MTEST -> edit 1..4 party -> native_save roundtrip -> return M17010 restores exact position and roster', async () => {
  const [seed, catalog, story, partyRewards, partySkills] = await Promise.all([
    loadJson('data/opening_seed.json'),
    loadJson('data/catalog.json'),
    loadJson('data/chapter_story.json'),
    loadJson('data/party_rewards.json'),
    loadJson('data/party_skills.json'),
  ]);
  const mapIds = catalog.maps.map((m) => m.id);
  const definitions = story.role_definitions;

  // Start in M17010 with a 2-person main-story party (001, 002), leader 002, custom formation slots
  const origin = structuredClone(seed);
  if (origin.opening) origin.opening.status = 'complete';
  origin.location = {map_id: 'M17010', x: 1168, y: 1360, direction: 5};
  applySecretTestPartySelection(origin, ['001', '002'], {
    definitions,
    partyRewards,
    partySkills,
    leaderId: '002',
    formationSlots: ['002', null, '001', null],
    catchUp: false,
  });
  validateWorld(origin, mapIds);

  // Enter MTEST
  const inMtest = prepareEnterSecretTestGround(origin);
  validateWorld(inMtest, mapIds);
  assert.deepEqual(inMtest.location, {map_id: 'MTEST', x: 640, y: 480, direction: 2});
  const snap = decodeSecretTestReturnSnapshot(inMtest.flags);
  assert.deepEqual(snap, {
    map_id: 'M17010',
    x: 1168,
    y: 1360,
    direction: 5,
    leader_id: '002',
    party_ids: ['001', '002'],
    formation_slots: ['002', null, '001', null],
  });

  // Test 1, 2, 3, and 4 member selections including unrecruited roles 005 & 006
  for (const combo of [['006'], ['003', '005'], ['006', '002', '004'], ['005', '006', '001', '003']]) {
    applySecretTestPartySelection(inMtest, combo, {definitions, partyRewards, partySkills});
    validateWorld(inMtest, mapIds);
    assert.deepEqual(inMtest.party.map((r) => r.id), combo);
    assert.equal(inMtest.leader_id, combo[0]);
    for (const member of inMtest.party) {
      assert.ok(member.hp.current > 0 && member.hp.current <= member.hp.maximum);
    }
  }

  // Round-trip through Python native_save.encode_native_save -> decode_native_save
  const payload = JSON.stringify(inMtest);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const envelope = {schema: 'seventh-seal-save', version: 1, payload, sha256};
  const roundtrippedPayload = execFileSync(
    path.join(REPO, '.venv/bin/python'),
    [
      '-c',
      `import sys, json; sys.path.insert(0, ${JSON.stringify(RUNTIME)}); import native_save; env = json.loads(sys.stdin.read()); raw = native_save.encode_native_save(env); out = native_save.decode_native_save(raw); sys.stdout.write(out['payload'])`,
    ],
    {input: JSON.stringify(envelope), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024},
  );
  const reloaded = JSON.parse(roundtrippedPayload);
  validateWorld(reloaded, mapIds);
  assert.equal(reloaded.location.map_id, 'MTEST');
  assert.deepEqual(reloaded.party.map((r) => r.id).sort(), ['001', '003', '005', '006']);
  assert.equal(reloaded.leader_id, '005');
  assert.deepEqual(reloaded.formation_slots, ['005', '006', '001', '003']);

  // Leave MTEST after reloading from native binary save
  const returned = prepareLeaveSecretTestGround(reloaded, {definitions});
  validateWorld(returned, mapIds);
  assert.deepEqual(returned.location, {map_id: 'M17010', x: 1168, y: 1360, direction: 5});
  assert.deepEqual(returned.party.map((r) => r.id), ['001', '002']);
  assert.equal(returned.leader_id, '002');
  assert.deepEqual(returned.formation_slots, ['002', null, '001', null]);
  assert.equal(decodeSecretTestReturnSnapshot(returned.flags), null);
  for (let i = 0; i < 4; i++) assert.equal(returned.flags[SECRET_TEST_FLAG_BASE + i], 0);

  // Fallback return when no snapshot exists in flags
  const fallback = prepareLeaveSecretTestGround(returned, {definitions});
  assert.deepEqual(fallback.location, {map_id: 'M17010', x: 1232, y: 1456, direction: 2});
});

test('DialogueView multi-row choiceLayout fits 6 party options and 6 bosses within 350x60', async () => {
  const manifest = await loadJson('data/dialogue_ui.json');
  const view = Object.create(DialogueView.prototype);
  view.manifest = manifest;
  view.style = 1;
  view.faceIndex = -1;
  view.faceLeft = false;
  view.profile = {
    width: manifest.ordinary.text_width,
    height: manifest.ordinary.text_height,
    fontHeight: manifest.ordinary.font_height,
    lineHeight: manifest.ordinary.line_step,
  };
  view.textRenderer = {measure: (ch) => (ch.codePointAt(0) > 127 ? 17 : 8)};

  for (const sample of [
    buildPartyStepPrompt([]),
    buildPartyStepPrompt(['001']),
    {text: '要挑战哪一位头目？', choices: [...SECRET_TEST_BOSSES, {index: SECRET_TEST_BOSSES.length, text: '离开', exit: true}]},
  ]) {
    const pages = dialoguePages(sample.text, {
      ...view.profile,
      scroll: true,
      measureLatin: (w) => w.length * 8,
    });
    view.playback = new DialoguePlayback(pages, {now: 0, interval: 10, choices: sample.choices});
    view.playback.tick(10000);
    const l = view.geometry();
    const layouts = view.choiceLayout();
    const rows = [...new Set(layouts.map((c) => c.y))];
    assert.equal(rows.length, 2, `expected 2 rows for "${sample.text}"`);
    for (const c of layouts) {
      assert.ok(c.x >= l.text.x, 'choice x within left bound');
      assert.ok(c.x + c.width <= l.text.x + view.profile.width, `choice "${c.text}" overflows text_width`);
      assert.ok(c.y - l.text.y + view.profile.fontHeight <= view.profile.height, `choice "${c.text}" overflows text_height`);
    }
  }
});
