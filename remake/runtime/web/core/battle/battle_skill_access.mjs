// Native learned bytes stay immutable. Sparse saved progress records additional
// learned source indices. Learning decisions are committed by reward rules.
import {nativeRevivalSkillSupported} from './battle_revival.mjs';
import {applySavedSkillProgress} from './battle_skill_growth.mjs';
import {allPartyRoles} from '../party/party_roster.mjs';
import {runtimeContent} from '../content/content_registry.mjs';
import {correctPartySkill,supplementalPartyCommands} from '../party/party_skill_corrections.mjs';
const need=(ok,message)=>{if(!ok)throw new Error(message);};
function checkBattleSkillProgress(value){
  need(value&&[1,2].includes(value.version)&&Object.keys(value).sort().join(',')===(value.version===1?'learned_indices,version':'learned_indices,records,version')&&Array.isArray(value.learned_indices), '角色已学技巧记录无效');
  need(value.learned_indices.length<=200&&new Set(value.learned_indices).size===value.learned_indices.length&&value.learned_indices.every(i=>Number.isInteger(i)&&i>=0&&i<200),'角色已学技巧索引无效');
  if(value.version===2){
    need(Array.isArray(value.records)&&value.records.length<=200&&new Set(value.records.map(r=>r?.index)).size===value.records.length,'角色技巧成长记录无效');
    for(const row of value.records)need(row&&Object.keys(row).sort().join(',')==='experience,index,level'&&Number.isInteger(row.index)&&row.index>=0&&row.index<200&&Number.isInteger(row.level)&&row.level>=0&&row.level<=7&&Number.isInteger(row.experience)&&row.experience>=-2147483648&&row.experience<=2147483647,'角色技巧成长数值无效');
  }
  return value;
}
export function validateBattleSkillProgress(value){
  return structuredClone(checkBattleSkillProgress(value));
}
export {applySavedSkillProgress};
// Battle assembly and the command wheel only read role records. Replay the
// saved changes without cloning the complete command and action tables.
export function effectiveBattleSkillRoles(commands,world){
  const roles={...commands.roles};
  for(const actor of allPartyRoles(world)){
    const role=roles[actor.id];if(!role)continue;
    const progress=actor.skill_progress&&checkBattleSkillProgress(actor.skill_progress);
    const changed=new Set([...(progress?.learned_indices??[]),...(progress?.records??[]).map(row=>row.index)]);
    const skills=role.skills.map(skill=>correctPartySkill(changed.has(skill.original_skill_index??skill.index)?applySavedSkillProgress(skill,actor):skill));
    roles[actor.id]={...role,skills,learned_indices:skills.filter(skill=>skill.learned_raw).map(skill=>skill.original_skill_index)};
  }
  return {roles};
}
/** Read-only source facade for menus, bindings and displayed proficiency. */
export function effectiveSkillSource(commands,world){
  const partyRoles=new Map();
  for(const actor of allPartyRoles(world)){
    const progress=actor.skill_progress&&validateBattleSkillProgress(actor.skill_progress);
    const changed=new Set([...(progress?.learned_indices??[]),...(progress?.records??[]).map(row=>row.index)]);
    partyRoles.set(actor.id,{actor,changed});
  }
  const apply=(skill,entry)=>correctPartySkill(entry.changed.has(skill.original_skill_index??skill.index)?applySavedSkillProgress(skill,entry.actor):skill);
  const out={...commands};
  if(commands.roles){
    const roles={...commands.roles};
    for(const [id,role]of Object.entries(roles)){
      const entry=partyRoles.get(id);if(!entry)continue;
      const skills=role.skills.map(skill=>apply(skill,entry));
      roles[id]={...role,skills,learned_indices:skills.filter(s=>s.learned_raw).map(s=>s.original_skill_index)};
    }
    out.roles=roles;
  }
  if(commands.skills)out.skills={...commands.skills,...supplementalPartyCommands(commands,runtimeContent)};
  if(commands.field_skills)out.field_skills={...commands.field_skills};
  for(const table of [out.skills,out.field_skills])if(table){
    for(const [id,skill]of Object.entries(table)){
      const entry=partyRoles.get(skill.actor_id);if(!entry)continue;
      const next=apply(skill,entry);if(next!==skill)table[id]=next;
    }
  }
  return out;
}
/** A field cast changes one role's saved skill progress. Keep the remaining
 * read-only facade intact, and always replay changed records from the baseline. */
export function updateEffectiveSkillSource(commands,world,previous,beforeRole){
  const role=world.party.find(row=>row.id===beforeRole.id);
  need(role&&previous.roles?.[role.id]&&commands.roles?.[role.id],'技巧成长角色来源缺失');
  if(role.skill_progress)validateBattleSkillProgress(role.skill_progress);
  const before=beforeRole.skill_progress,after=role.skill_progress;
  const oldRecords=new Map((before?.records??[]).map(row=>[row.index,row])),newRecords=new Map((after?.records??[]).map(row=>[row.index,row]));
  const oldLearned=new Set(before?.learned_indices??[]),newLearned=new Set(after?.learned_indices??[]);
  const changed=new Set([...oldRecords.keys(),...newRecords.keys(),...oldLearned,...newLearned].filter(index=>{
    const a=oldRecords.get(index),b=newRecords.get(index);
    return a?.level!==b?.level||a?.experience!==b?.experience||oldLearned.has(index)!==newLearned.has(index);
  }));
  if(!changed.size)return previous;
  const apply=skill=>correctPartySkill(applySavedSkillProgress(skill,role));
  const skills=[...previous.roles[role.id].skills];
  for(const index of changed)skills[index]=apply(commands.roles[role.id].skills[index]);
  const out={...previous,roles:{...previous.roles,[role.id]:{...previous.roles[role.id],skills,learned_indices:skills.filter(skill=>skill.learned_raw).map(skill=>skill.original_skill_index)}}};
  let supplemental;
  for(const table of ['skills','field_skills'])if(previous[table]){
    out[table]={...previous[table]};
    for(const [id,skill]of Object.entries(previous[table]))if(skill.actor_id===role.id&&changed.has(skill.original_skill_index)){
      const baseline=commands[table]?.[id]??(supplemental??=supplementalPartyCommands(commands,runtimeContent))[id];
      need(baseline,'技巧成长原记录缺失');out[table][id]=apply(baseline);
    }
  }
  return out;
}
export function partyBattleSkills(commands){
  return {...commands.skills,...supportedBattleRecoverySkills(commands),...supplementalPartyCommands(commands,runtimeContent)};
}
export function isBattleSkillLearned(world,skill){
  const role=world.party.find(r=>r.id===skill.actor_id);if(!role)return false;
  const progress=role.skill_progress?checkBattleSkillProgress(role.skill_progress):null;
  return Boolean(skill.learned_raw||progress?.learned_indices.includes(skill.original_skill_index));
}
const requiredLevels=new Map();
export function requiredSkillLevel(skill){
  const hex=skill?.fixed_raw_hex;
  let level=typeof hex==='string'?requiredLevels.get(hex):undefined;
  if(level!==undefined)return level;
  need(typeof hex==='string'&&hex.length===2106&&/^(?:[0-9a-f]{2}){1053}$/.test(hex),'技能源记录缺失');
  const b0=parseInt(hex.slice(0x143*2,0x144*2),16),b1=parseInt(hex.slice(0x144*2,0x145*2),16),
    b2=parseInt(hex.slice(0x145*2,0x146*2),16),b3=parseInt(hex.slice(0x146*2,0x147*2),16);
  level=(b0|(b1<<8)|(b2<<16)|(b3<<24))|0;
  if(requiredLevels.size>=4096)requiredLevels.clear();
  requiredLevels.set(hex,level);
  return level;
}
export function battleSkillEligibility(world,skill){
  const role=world.party.find(row=>row.id===skill.actor_id),required_level=requiredSkillLevel(skill);
  const learned=isBattleSkillLearned(world,skill),level=role?.level??0;
  return {available:learned&&level>=required_level,learned,required_level,level};
}
export function supportedBattleRecoverySkills(commands){
  return Object.fromEntries(Object.values(commands.roles??{}).flatMap(role=>(role.skills??[])
    .filter(nativeRevivalSkillSupported).map(source=>{const id=`${role.id}_${source.original_skill_index}`;
      return [id,{...structuredClone(source),id,battle_handler:'native-revival',evidence:source.evidence??Object.values(commands.evidence??{})}];})));
}
