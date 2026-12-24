// Remake bug fixes are applied to live copies after source/config validation.
// The original CHR records and their fingerprints remain unchanged.
import {compileNativeSequence,directSequence,recordBytes} from '../battle/skill_sequence.mjs';
const corrections=new Map([['005:29',71],['005:30',72]]);
const statusCorrections=new Map([
  ['004:27',{sourceId:51,offset:0x16b,silence:true}],
  ['004:44',{sourceId:60,offset:0x231,effectId:47}],
  ['004:45',{sourceId:79,offset:0x231,effectId:47}],
  ['006:48',{sourceId:74,offset:0x231,allied:true}],
]);
function statusCorrection(skill){
  const correction=statusCorrections.get(`${skill.actor_id}:${skill.original_skill_index??skill.index}`);
  return correction?.sourceId===parseInt(skill.fixed_raw_hex?.slice(0,2),16)?correction:null;
}
const fixedBytes=skill=>Uint8Array.from(skill.fixed_raw_hex.match(/../g),value=>parseInt(value,16));
const fixedHex=bytes=>Array.from(bytes,value=>value.toString(16).padStart(2,'0')).join('');
export function isStoryGrantedPartySkill(skill){
  return /^00[1-6]$/.test(skill.actor_id)&&[71,72].includes(parseInt(skill.fixed_raw_hex.slice(0,2),16));
}
export function hasPartySkillTypeCorrection(skill){
  const index=skill.original_skill_index??skill.index,id=corrections.get(`${skill.actor_id}:${index}`);
  const sourceId=typeof skill.fixed_raw_hex==='string'?parseInt(skill.fixed_raw_hex.slice(0,2),16):skill.original_id_raw??skill.id;
  return id!==undefined&&sourceId===id;
}
export function correctPartySkill(skill){
  const status=statusCorrection(skill);
  if(status){
    const bytes=fixedBytes(skill);
    if(status.silence){
      // 封魔圣印与同编号的敌方沉默共用禁法位。
      bytes[status.offset+0xb8]|=2;
    }
    if(status.effectId){
      // ID 0 不进状态槽。两种全属性加护共用原版 047 状态图示。
      bytes[status.offset+1]=status.effectId;
    }
    if(status.allied){
      // 风神羽使用原记录中已填好的友方加速块。
      bytes[0x25]=1;
      const {effect_context,...support}=skill;
      return {...support,fixed_raw_hex:fixedHex(bytes),target_side_raw:1,battle_handler:'native-support'};
    }
    return {...skill,fixed_raw_hex:fixedHex(bytes)};
  }
  if(skill.actor_id==='002'&&(skill.original_skill_index??skill.index)===42&&skill.fixed_raw_hex?.startsWith('46')){
    // 碎冰拳的说明和友方状态块均指向解冻，原记录的类别和阵营字段有误。
    const bytes=fixedBytes(skill);
    bytes[0x25]=1;
    bytes[0x32]=(bytes[0x32]&0xf0)|3;
    const flags=new DataView(bytes.buffer).getUint32(0x32,true);
    return {...skill,fixed_raw_hex:fixedHex(bytes),
      type_raw:3,type_flags_u32_0x32:flags,target_side_raw:1,battle_handler:'native-support',
      play_support_contact_effect:true};
  }
  if(skill.actor_id==='005'&&(skill.original_skill_index??skill.index)===33&&skill.fixed_raw_hex?.startsWith('50')){
    // 连奥义．崩壁原记录漏填标志位高位与升级熟练度门槛，保持来源记录不变并在运行时副本补齐。
    const bytes=fixedBytes(skill),view=new DataView(bytes.buffer);
    let changed=false;
    if((view.getUint32(0x32,true)&0x1100)===0){
      view.setUint32(0x32,view.getUint32(0x32,true)|0x1100,true);
      changed=true;
    }
    if(view.getInt32(0x2f7,true)===0){
      view.setInt32(0x2f7,1300,true);
      changed=true;
    }
    if(!changed)return skill;
    return {...skill,fixed_raw_hex:fixedHex(bytes),type_flags_u32_0x32:view.getUint32(0x32,true)};
  }
  if(!hasPartySkillTypeCorrection(skill))return skill;
  const bytes=fixedBytes(skill);
  if((bytes[0x32]&15)!==0)return skill;
  // 与英格妮和凯的同名援攻一致，归入特殊技巧并占一个编成球。
  bytes[0x32]|=3;
  const view=new DataView(bytes.buffer);
  view.setUint32(0x36,1,true);
  return {...skill,fixed_raw_hex:fixedHex(bytes),
    type_raw:3,type_flags_u32_0x32:view.getUint32(0x32,true),
    remake_correction:'aid-command-type'};
}

// 状态槽在后续接触和计时中仍会校验完整的 C6 模板。
export function correctedPartyStatusSkills(sourceSkills){
  return [...statusCorrections].flatMap(([key,correction])=>{
    const source=sourceSkills[key];
    if(!source||!statusCorrection(source))return [];
    const {fixed_raw_hex}=correctPartySkill(source);
    return [{skill:{fixed_raw_hex},offset:correction.offset}];
  });
}

/** Older exported catalogs retain the two complete records only in roles.
 * Explicit admission selects them; the ordinary carrier handles their actions.
 */
export function supplementalPartyCommands(commands,content){
  const out={};
  for(const [roleId,role]of Object.entries(commands.roles??{}))for(const binding of content.roles[roleId]?.battle_skills??[]){
    const skill=role.skills[binding.index];
    if(commands.skills[binding.id]||!skill||!hasPartySkillTypeCorrection(skill))continue;
    out[binding.id]={...structuredClone(skill),id:binding.id,battle_handler:binding.handler,
      effect_context:{effect_token:1,effect_source_skill_index:binding.index,effect_lookup:'same-index-source-table'}};
  }
  return out;
}

/** Reuse retained lifecycle action atlases and the existing aid effects when
 * loading an older media export. Every frame/control still comes from CHR/DGP.
 */
export function addCorrectedPartyPresentations(meta,skills){
  let added=0;
  for(const skill of Object.values(skills??{})){
    if(!hasPartySkillTypeCorrection(skill))continue;
    const role=meta.roles.find(row=>row.id===skill.actor_id);
    if(!role||role.skill.runtime_skill_id===skill.id||role.alternate_skills?.some(row=>row.runtime_skill_id===skill.id))continue;
    const compiled=compileNativeSequence(meta,role.id,directSequence(skill));
    const segments=compiled.segments.map(segment=>{
      const action=role.actions.find(row=>row.index===segment.action_index),b=recordBytes(skill.actions[segment.chr_record_index].raw_hex),v=new DataView(b.buffer);
      const d=Uint8Array.from(action.native_raw_hex.match(/../g),h=>parseInt(h,16));
      return {...segment,interval_raw:new DataView(d.buffer).getUint32(1,true),reverse_raw:b[0x1d],
        raw_hex:skill.actions[segment.chr_record_index].raw_hex,source_skill_index:skill.original_skill_index,
        event:v.getUint32(0x49,true)?{frame:v.getUint32(0x49,true),field:'0x49'}:null};
    });
    const controls=skill.actions.flatMap(action=>{
      const b=recordBytes(action.raw_hex),v=new DataView(b.buffer);if(b[0]===0)return [];
      const command=v.getUint32(1,true),out={chr_record_index:action.index,type_raw:1,command_raw:command,raw_hex:action.raw_hex,immediate:command!==4||!b[0x1d]};
      if(command===4){
        const token=new TextDecoder().decode(b.slice(9,29)).split('\0')[0].replace(/\.dgp$/i,''),asset=meta.effects.find(row=>row.id===token);
        out.effect_asset_id=token;
        if(!asset){out.missing_source_file=true;return [out];}
        const d=Uint8Array.from(asset.native_raw_hex.match(/../g),h=>parseInt(h,16)),start=v.getUint32(0x26,true),end=v.getUint32(0x2a,true)||asset.frame_count,contact=v.getUint32(0x49,true);
        Object.assign(out,{wait_raw:b[0x1d],slot:b[0x22]?'target':'actor',start,end_exclusive:end,
          frames:Array.from({length:end-start},(_,i)=>{const frame=d[0xd]&15?start+i:d[0x16+start+i];return frame<asset.frame_count?frame:null;}),
          event:contact?{frame:contact,field:'0x49'}:null});
      }
      return [out];
    });
    role.alternate_skills??=[];
    role.alternate_skills.push({role_id:role.id,chr_skill_index:skill.original_skill_index,skill_id_raw:parseInt(skill.fixed_raw_hex.slice(0,2),16),
      name:skill.name,runtime_skill_id:skill.id,segments,command_effects:controls,terminal_commands:[]});
    added++;
  }
  return added;
}
