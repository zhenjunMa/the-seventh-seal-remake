import {freezeDefinition,isFrozenDefinition,retainDefinition} from './core/content/immutable_definition.mjs';
import {createBattleSample} from './combat_sample.mjs';
import {runtimeContent,requireRegisteredRoles,battleStage} from './core/content/content_registry.mjs';
import {battleEnemyFormation} from './core/battle/battle_layout.mjs';
const clone=value=>structuredClone(value);
const cloneSkill=skill=>skill&&typeof skill==='object'&&Object.isFrozen(skill.actions)?{...skill}:clone(skill);
const mergedSchedulers=new WeakMap();
function mergeSchedulerData(schedulerData,partySkills){
  if(!partySkills?.idle_skills)return retainDefinition(schedulerData);
  if(isFrozenDefinition(schedulerData)&&isFrozenDefinition(partySkills)){
    let byParty=mergedSchedulers.get(schedulerData);
    if(!byParty){byParty=new WeakMap();mergedSchedulers.set(schedulerData,byParty);}
    let merged=byParty.get(partySkills);
    if(!merged){
      merged=freezeDefinition({...schedulerData,idle_skills:{...schedulerData.idle_skills,...partySkills.idle_skills},
        low_hp_skills:{...schedulerData.low_hp_skills,...partySkills.low_hp_skills}});
      byParty.set(partySkills,merged);
    }
    return merged;
  }
  return retainDefinition({...schedulerData,idle_skills:{...schedulerData.idle_skills,...partySkills.idle_skills},
    low_hp_skills:{...schedulerData.low_hp_skills,...partySkills.low_hp_skills}});
}
export function createForestSample(world,base,data,group,config,schedulerData=null,aiData=null,rewardData=null,reactionData=null,statusData=null){
  return assembleForestSample(createBattleSample(world,base,config),data,group,schedulerData,aiData,rewardData,reactionData,statusData);
}
export function assembleForestSample(sample,data,group,schedulerData=null,aiData=null,rewardData=null,reactionData=null,statusData=null,content=runtimeContent){
  if(data?.schema!=='seventh-seal-forest-combat'||data.version!==1||!(content.maps[group?.map_id]||group?.kind==='skill-test'&&group.map_id===null)||!Array.isArray(group.members)||group.members.length<1||group.members.length>6)throw new Error('敌组来源未支持');
  requireRegisteredRoles([...new Set(group.members.map(member=>member.id))],{side:'enemy'},content);
  if(group.stage)battleStage(group.stage,content);
  const actors=sample.actors.filter(a=>a.side==='player').map(clone),playerIds=new Set(actors.map(a=>a.id));
  const skills=Object.fromEntries(Object.entries(sample.skills).filter(([,s])=>playerIds.has(s.actor_id)).map(([id,s])=>[id,cloneSkill(s)])),enemy_skill_ids={};
  if(!sample.source.party_new_game)for(const [id,skill] of Object.entries(data.player_skills??{}))skills[id]=cloneSkill(skill);
  // 5173B0 disables enemies beyond the category-dependent formation capacity.
  // Selection already consumed its native draws; preserve the original member
  // indices and order for every retained actor, command, and source record.
  const admitted=new Set(battleEnemyFormation(group.members.map((member,index)=>{
    const actor=data.actors[member.id];if(!actor)throw new Error('森林角色尚未接入');
    return {id:index,header_raw_hex:actor.header_raw_hex};
  })).map(({actor})=>actor.id));
  group.members.forEach((member,index)=>{
    if(!admitted.has(index))return;
    const resource=data.actors[member.id],rawSkill=data.skills[member.id+'_attack'];
    if(!resource||!rawSkill)throw new Error('森林角色或行动尚未接入');
    const actor=clone(resource),id=`enemy-${index}`,skill=cloneSkill(rawSkill),skillId=`${member.id}_attack_${index}`;
    Object.assign(actor,{id,resource_id:member.id});Object.assign(skill,{id:skillId,actor_id:id});actor.current_skill=cloneSkill(skill);
    actors.push(actor);skills[skillId]=skill;enemy_skill_ids[id]=skillId;
  });
  const result={actors,skills,order:actors.map(a=>a.id),enemy_skill_ids,source:{...sample.source,encounter:clone(group),
    scope:'Native forest group, bounded player-first command loop; fixed learned enemy command and first source contact only.',
    order:{...sample.source.order,policy:'controlled player-first enemy-group action loop',actors:actors.map(a=>a.id)},
    enemy_selection:{policy:'fixed learned commands; full AI and multihit not integrated'},limitations:clone(data.limits)}};
  if(sample.skill_data)result.skill_data=sample.skill_data;
  if(schedulerData){
    const partySkills=sample.skill_data;
    result.scheduler_data=mergeSchedulerData(schedulerData,partySkills);
    result.source.scope='Native fresh forest gauge/dispatch with live ready-player command input; fixed enemy command and first contact.';
    result.source.order={policy:'native mode0 gauge scheduler',evidence:clone(schedulerData.evidence),preview_policy:clone(schedulerData.policy)};
    result.source.limitations=['One saved player; full 1-6 source-generated enemies. Native scalar charging/dispatch; frame clock and ready-player input. Full enemy selection/combinations, contacts, native visual clocks and rewards deferred.'];
  }
  if(aiData){
    if(!schedulerData)throw new Error('完整森林行动需要原调度');
    result.enemy_ai_data=retainDefinition(aiData);result.complete_contacts=true;result.enemy_skill_tables={};
    for(const actor of actors.filter(a=>a.side==='enemy')){
      const role=aiData.roles[actor.resource_id];if(!role)throw new Error('原敌方技能表缺失');const table={};
      for(const index of role.learned_indices){const skill=cloneSkill(role.skills[index]),id=`${actor.id}_skill_${index}`;Object.assign(skill,{id,actor_id:actor.id});skills[id]=skill;table[index]=id;}
      result.enemy_skill_tables[actor.id]=table;
    }
    result.source.enemy_selection={policy:'native weighted selection / combination branch / target selection',evidence:clone(aiData.evidence)};
    result.source.scope='Native fresh forest scheduler, enemy skill/target selection and complete source contact sequences; live ready-player input.';
    result.source.limitations=sample.source.party_new_game?['New-game party with source equipment and learned direct attacks; command selection and queued player input continue during other actor animations. Native rendering/OS timing, equipment swapping and other player commands remain pending.']:['One historical player; six learned source forest skills and two exposed player skills. Original renderer/OS timing and opening story remain outside this slice.'];
  }
  if(rewardData){if(!aiData)throw new Error('奖励需要完整森林结算');result.reward_data=retainDefinition(rewardData);}
  if(reactionData)result.reaction_data=retainDefinition(reactionData);
  if(statusData)result.status_data=retainDefinition(statusData);
  return result;
}
