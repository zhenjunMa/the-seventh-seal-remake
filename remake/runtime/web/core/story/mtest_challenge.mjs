// Secret test ground (MTEST) entry/return snapshot, sequential 1-4 party builder, and boss challenges.
import {runtimeContent, battleStage} from '../content/content_registry.mjs';
import {admitPartyMember, deactivatePartyMember} from '../party/party_members.mjs';
import {partyFormationSlots} from '../party/party_formation.mjs';
import {allPartyRoles} from '../party/party_roster.mjs';
import {initialEncounterState} from '../exploration/encounters.mjs';
import {createNativeRng} from '../battle/combat_rules.mjs';
import {raiseRoleToLevel} from '../battle/battle_rewards.mjs';
import {learnEligiblePartySkills} from '../battle/battle_skill_growth.mjs';

const copy = structuredClone;
const need = (ok, message) => {
  if (!ok) throw new Error(message);
};

export const SECRET_TEST_FLAG_BASE = 1990;
const SECRET_TEST_MAGIC = 0x5354;

const ORIGIN_MAPS = Object.freeze({1: 'M17010'});
const ORIGIN_MAPS_BY_ID = Object.freeze({M17010: 1});
const DEFAULT_RETURN_LOCATION = Object.freeze({map_id: 'M17010', x: 1232, y: 1456, direction: 2});
const MTEST_ENTRY_LOCATION = Object.freeze({map_id: 'MTEST', x: 640, y: 480, direction: 2});

export const SECRET_TEST_PLAYABLE_ROLES = Object.freeze([
  Object.freeze({id: '001', name: '英格妮'}),
  Object.freeze({id: '002', name: '凯'}),
  Object.freeze({id: '003', name: '娃蒂'}),
  Object.freeze({id: '004', name: '佛兰珂'}),
  Object.freeze({id: '005', name: '朱特'}),
  Object.freeze({id: '006', name: '赛拉飞尔'}),
]);

const PLAYABLE_IDS = new Set(SECRET_TEST_PLAYABLE_ROLES.map((row) => row.id));

export const SECRET_TEST_BOSSES = Object.freeze([
  Object.freeze({
    index: 0,
    id: '031C',
    members: Object.freeze([
      Object.freeze({id: '031C', source_slot: 0}),
      Object.freeze({id: '031A', source_slot: 2}),
      Object.freeze({id: '031B', source_slot: 4}),
    ]),
    text: '沙帝斯',
    stage: 'stage05.scn',
    record_id: 1031,
  }),
  Object.freeze({index: 1, id: '033', text: '魔神凯格拉尔', stage: 'stage04.scn', record_id: 20}),
  Object.freeze({index: 2, id: '034', text: '圣山神兽贝鲁吉斯', stage: 'stage09.scn', record_id: 21}),
  Object.freeze({index: 3, id: '085', text: '神之甲胄', stage: 'stage10.scn', record_id: 1085, newRow: true}),
  Object.freeze({index: 4, id: '032', text: '唯爱拉', stage: 'stage12.scn', record_id: 23}),
  Object.freeze({index: 5, id: '077', text: '艾诺唯', stage: 'stage06.scn', record_id: 24}),
]);

export const SECRET_TEST_AREA_FAIRIES = Object.freeze({
  13: Object.freeze({
    speaker: '火妖精',
    text: '妳想要和哪个区域的怪物战斗呢？',
    choices: Object.freeze([
      Object.freeze({index: 0, text: '白木森林', record_id: 11}),
      Object.freeze({index: 1, text: '翠碧湖', record_id: 12}),
      Object.freeze({index: 2, text: '离开', exit: true}),
    ]),
  }),
  14: Object.freeze({
    speaker: '风妖精',
    text: '妳想和哪个区域的怪物战斗呢？',
    choices: Object.freeze([
      Object.freeze({index: 0, text: '妖精森林', record_id: 14}),
      Object.freeze({index: 1, text: '咒禁谷', record_id: 15}),
      Object.freeze({index: 2, text: '离开', exit: true}),
    ]),
  }),
  15: Object.freeze({
    speaker: '水妖精',
    text: '想要和哪个区域的怪物战斗呢？',
    choices: Object.freeze([
      Object.freeze({index: 0, text: '圣山', record_id: 17}),
      Object.freeze({index: 1, text: '地下研究所', record_id: 18}),
      Object.freeze({index: 2, text: '离开', exit: true}),
    ]),
  }),
});

export const SECRET_TEST_HEALER = Object.freeze({
  slot: 27,
  speaker: '丁多',
  portrait_id: 7,
  text: '我可以帮妳治疗喔！！',
  choices: Object.freeze([
    Object.freeze({index: 0, text: '治疗！', record_id: 26}),
    Object.freeze({index: 1, text: '离开', exit: true}),
  ]),
});

export const SECRET_TEST_MERCHANT = Object.freeze({
  slot: 11,
  speaker: '商人齐克留',
  root: Object.freeze({
    text: '妳要钱还是要买道具呢？？',
    choices: Object.freeze([
      Object.freeze({index: 0, text: '钱啰！', record_id: 6}),
      Object.freeze({index: 1, text: '买东西！', shop: true}),
      Object.freeze({index: 2, text: '离开。', exit: true}),
    ]),
  }),
  shop: Object.freeze({
    text: '那妳想买哪一种道具呢？',
    choices: Object.freeze([
      Object.freeze({index: 0, text: '回复。', record_id: 7}),
      Object.freeze({index: 1, text: '特殊。', record_id: 8}),
      Object.freeze({index: 2, text: '辅助。', record_id: 9}),
      Object.freeze({index: 3, text: '锻材。', record_id: 30}),
      Object.freeze({index: 4, text: '离开。', exit: true}),
    ]),
  }),
});

const SECRET_TEST_MTEST_SLOTS = new Set([10, 11, 12, 13, 14, 15, 27]);

export function isSecretTestNpc(mapId, slot) {
  return (
    (mapId === 'M17010' && slot === 12) ||
    (mapId === 'MTEST' && SECRET_TEST_MTEST_SLOTS.has(slot))
  );
}

export function ensureSecretTestGuideNpc(mapId, npcs, {duringAnimation = false} = {}) {
  if (duringAnimation || mapId !== 'M17010' || !Array.isArray(npcs)) return npcs;
  const guide = npcs.find((npc) => (npc?.slot_zero_based ?? npc?.slot) === 12);
  if (guide) {
    guide.hidden = false;
    guide.route_hidden_ticks = 0;
  }
  return npcs;
}

function roleIdToCode(id) {
  const num = Number(id);
  return Number.isInteger(num) && num >= 1 && num <= 6 ? num : 0;
}

function codeToRoleId(code) {
  return Number.isInteger(code) && code >= 1 && code <= 6 ? String(code).padStart(3, '0') : null;
}

export function encodeSecretTestReturnSnapshot(draft) {
  need(Array.isArray(draft?.flags) && draft.flags.length >= SECRET_TEST_FLAG_BASE + 4, '存档旗标数组无效');
  need(draft.location && Array.isArray(draft.party) && draft.party.length >= 1, '无法记录进入前状态');
  const mapCode = ORIGIN_MAPS_BY_ID[draft.location.map_id] ?? 1;
  const x = Math.max(0, Math.min(0xffff, Math.round(draft.location.x)));
  const y = Math.max(0, Math.min(0xffff, Math.round(draft.location.y)));
  const direction = (draft.location.direction ?? 2) & 7;
  const leaderCode = roleIdToCode(draft.leader_id);
  let partyWord = direction | (leaderCode << 3);
  for (let i = 0; i < 4; i++) {
    const code = roleIdToCode(draft.party[i]?.id);
    partyWord |= code << (6 + i * 3);
  }
  const slots = partyFormationSlots(draft);
  let formationWord = 0;
  for (let i = 0; i < 4; i++) {
    const code = roleIdToCode(slots[i]);
    formationWord |= code << (i * 3);
  }
  draft.flags[SECRET_TEST_FLAG_BASE] = ((SECRET_TEST_MAGIC << 16) | (mapCode & 0xffff)) >>> 0;
  draft.flags[SECRET_TEST_FLAG_BASE + 1] = (x | (y << 16)) >>> 0;
  draft.flags[SECRET_TEST_FLAG_BASE + 2] = partyWord >>> 0;
  draft.flags[SECRET_TEST_FLAG_BASE + 3] = formationWord >>> 0;
}

export function decodeSecretTestReturnSnapshot(flags) {
  if (!Array.isArray(flags) || flags.length < SECRET_TEST_FLAG_BASE + 4) return null;
  const header = flags[SECRET_TEST_FLAG_BASE] >>> 0;
  if ((header >>> 16) !== SECRET_TEST_MAGIC) return null;
  const map_id = ORIGIN_MAPS[header & 0xffff];
  if (!map_id) return null;
  const posWord = flags[SECRET_TEST_FLAG_BASE + 1] >>> 0;
  const x = posWord & 0xffff;
  const y = (posWord >>> 16) & 0xffff;
  const partyWord = flags[SECRET_TEST_FLAG_BASE + 2] >>> 0;
  const direction = partyWord & 7;
  const leader_id = codeToRoleId((partyWord >>> 3) & 7);
  const party_ids = [];
  for (let i = 0; i < 4; i++) {
    const id = codeToRoleId((partyWord >>> (6 + i * 3)) & 7);
    if (id) party_ids.push(id);
  }
  if (!leader_id || party_ids.length < 1 || party_ids.length > 4) return null;
  if (new Set(party_ids).size !== party_ids.length || !party_ids.includes(leader_id)) return null;
  const formationWord = flags[SECRET_TEST_FLAG_BASE + 3] >>> 0;
  let formation_slots = [];
  for (let i = 0; i < 4; i++) {
    formation_slots.push(codeToRoleId((formationWord >>> (i * 3)) & 7));
  }
  const slotIds = formation_slots.filter(Boolean);
  const validSlots =
    slotIds.length === party_ids.length &&
    new Set(slotIds).size === slotIds.length &&
    party_ids.every((id) => slotIds.includes(id));
  if (!validSlots) {
    formation_slots = [...party_ids, ...Array(4 - party_ids.length).fill(null)];
  }
  return {map_id, x, y, direction, leader_id, party_ids, formation_slots};
}

export function clearSecretTestReturnSnapshot(flags) {
  if (!Array.isArray(flags) || flags.length < SECRET_TEST_FLAG_BASE + 4) return;
  for (let i = 0; i < 4; i++) flags[SECRET_TEST_FLAG_BASE + i] = 0;
}

export function buildPartyStepPrompt(pickedIds = []) {
  const step = pickedIds.length + 1;
  const remaining = SECRET_TEST_PLAYABLE_ROLES.filter((role) => !pickedIds.includes(role.id));
  const items = remaining.map((role) => ({text: role.name, roleId: role.id}));
  if (pickedIds.length >= 1) {
    items.push({text: '完成编队', finish: true});
  }
  const breakIndex = items.length >= 5 ? 3 : items.length === 4 ? 2 : -1;
  const choices = items.map((item, index) => ({
    index,
    ...item,
    ...(index === breakIndex ? {newRow: true} : {}),
  }));
  return {
    text: `请选择第${step}位出战成员(${step}/4)：`,
    choices,
  };
}

export function applySecretTestPartySelection(
  draft,
  selectedIds,
  {
    definitions = {},
    partyRewards = null,
    partySkills = null,
    content = runtimeContent,
    leaderId = selectedIds[0],
    formationSlots = null,
    catchUp = true,
  } = {},
) {
  need(
    Array.isArray(selectedIds) &&
      selectedIds.length >= 1 &&
      selectedIds.length <= content.party_limit &&
      new Set(selectedIds).size === selectedIds.length &&
      selectedIds.every((id) => PLAYABLE_IDS.has(id)),
    '出战成员名单无效',
  );
  need(selectedIds.includes(leaderId), '领队必须在出战成员中');

  const targetLevel = Math.max(
    1,
    Math.floor(draft.party.reduce((sum, role) => sum + role.level, 0) / Math.max(1, draft.party.length)),
  );
  const previouslyOwned = new Set(allPartyRoles(draft).map((role) => role.id));

  if (!draft.party.some((role) => selectedIds.includes(role.id))) {
    if (draft.party.length >= content.party_limit) {
      const removable = draft.party.findLast((role) => role.id !== draft.leader_id) ?? draft.party.at(-1);
      deactivatePartyMember(draft, removable.id, {content});
    }
    const admitted = admitPartyMember(draft, selectedIds[0], {definitions, content});
    need(admitted.added || draft.party.some((role) => role.id === selectedIds[0]), `无法编入角色 ${selectedIds[0]}`);
  }

  draft.leader_id = draft.party.find((role) => selectedIds.includes(role.id)).id;
  for (const role of [...draft.party]) {
    if (!selectedIds.includes(role.id)) {
      deactivatePartyMember(draft, role.id, {content});
    }
  }
  for (const id of selectedIds) {
    admitPartyMember(draft, id, {definitions, content});
  }
  draft.party = selectedIds.map((id) => {
    const member = draft.party.find((role) => role.id === id);
    need(member, `编队缺少角色 ${id}`);
    return member;
  });

  if (catchUp && partyRewards && partySkills) {
    draft.encounters ??= initialEncounterState(draft.party);
    const rng = createNativeRng(draft.encounters.rng_state);
    for (const [index, member] of draft.party.entries()) {
      let role = member;
      if (role.level < targetLevel) {
        role = raiseRoleToLevel(role, targetLevel, partyRewards, rng);
      }
      if (partySkills.roles?.[role.id]) {
        role = learnEligiblePartySkills({role, source_role: partySkills.roles[role.id]}).role;
      }
      if (!previouslyOwned.has(role.id)) {
        role = {
          ...role,
          hp: {...role.hp, current: role.hp.maximum},
          mp: {...role.mp, current: role.mp.maximum},
        };
      }
      draft.party[index] = role;
    }
    draft.encounters.rng_state = rng.state;
  }

  draft.leader_id = leaderId;
  draft.formation_slots = formationSlots
    ? [...formationSlots]
    : [...selectedIds, ...Array(4 - selectedIds.length).fill(null)];

  if (draft.encounters) {
    const active = new Set(selectedIds);
    for (const id of Object.keys(draft.encounters.counters ?? {})) {
      if (!active.has(id)) delete draft.encounters.counters[id];
    }
    for (const id of Object.keys(draft.encounters.remainders ?? {})) {
      if (!active.has(id)) delete draft.encounters.remainders[id];
    }
    for (const id of selectedIds) {
      draft.encounters.counters[id] ??= 0;
      draft.encounters.remainders[id] ??= 0;
    }
  }
  return draft;
}

export function prepareEnterSecretTestGround(worldSnapshot) {
  const next = copy(worldSnapshot);
  encodeSecretTestReturnSnapshot(next);
  next.location = {...MTEST_ENTRY_LOCATION};
  delete next.map_npc_state;
  next.revision = (worldSnapshot.revision + 1) >>> 0;
  return next;
}

export function prepareLeaveSecretTestGround(worldSnapshot, {definitions = {}, content = runtimeContent} = {}) {
  const next = copy(worldSnapshot);
  const snapshot = decodeSecretTestReturnSnapshot(next.flags);
  if (snapshot) {
    applySecretTestPartySelection(next, snapshot.party_ids, {
      definitions,
      content,
      leaderId: snapshot.leader_id,
      formationSlots: snapshot.formation_slots,
      catchUp: false,
    });
    next.location = {
      map_id: snapshot.map_id,
      x: snapshot.x,
      y: snapshot.y,
      direction: snapshot.direction,
    };
    clearSecretTestReturnSnapshot(next.flags);
  } else {
    next.location = {...DEFAULT_RETURN_LOCATION};
  }
  delete next.map_npc_state;
  next.revision = (worldSnapshot.revision + 1) >>> 0;
  return next;
}

export function buildSecretTestBossGroup(boss, content = runtimeContent) {
  need(boss && typeof boss.id === 'string' && typeof boss.stage === 'string', '头目战斗配置无效');
  const stage = boss.stage.toLowerCase();
  battleStage(stage, content);
  const specs = Array.isArray(boss.members) && boss.members.length
    ? boss.members
    : [{id: boss.id, source_slot: 0}];
  const members = specs.map(({id, source_slot}) => {
    const role = content.roles[id];
    need(role?.side === 'enemy', `头目敌人 ${id} 尚未登记`);
    return {id, source_slot, source: copy(role.source)};
  });
  return {
    kind: 'scripted',
    map_id: 'MTEST',
    stage,
    members,
    source: {path: 'Map/mtest.TLK', record_id: boss.record_id},
    evidence: ['0x461ED0', '0x4451C0'],
    selection_policy: 'literal-TLK-six-filenames-no-STG-draw',
  };
}
