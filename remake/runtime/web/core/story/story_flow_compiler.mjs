// Source adapters produce one runtime format; neither adapter executes events.
import {validateStoryFlow} from './story_flow.mjs';
import {NATIVE_STORY_CONDITION_TYPES,nativeConditionByte} from './native_story_conditions.mjs';
import {nativeCombinationConditions} from './native_story_combinations.mjs';
import {nativeRandomBranches} from './native_story_random.mjs';
const copy=structuredClone;
const nativeFlowId=mapId=>`${mapId}:tlk`;
export {nativeFlowId};
export const nativeTriggerFlowId=(mapId,triggerId)=>`${mapId}:dat:${triggerId}`;
const flagIndex=n=>Number.isInteger(n)&&n>=0&&n<2000;
const sunTrialProgress=195;
const sunPedestalOrder=[
  'JUDGELIGH-A01','JUDGELIGH-C01','JUDGELIGH-C02','JUDGELIGH-B01',
  'JUDGELIGH-D02','JUDGELIGH-B02','JUDGELIGH-D01','JUDGELIGH-A02',
];
const sealTrialProofIds=[299,300,301,302,303,304];

function addSealCombineProofGuard(table,commands,id,end){
  if(table.id!=='REBIRTH-D02')return;
  const lastTablet=commands.find(command=>command.record_id===2&&command.op==='test_native_condition');
  if(!lastTablet)return;
  const combineEntry=lastTablet.if_true;
  const prefix=`${id}:seal-proofs`;
  const blocked=`${prefix}:blocked`;
  lastTablet.if_true=`${prefix}:0`;
  for(let i=0;i<sealTrialProofIds.length;i++){
    commands.push({
      id:`${prefix}:${i}`,
      op:'test_native_condition',
      condition_type:4,
      condition_index:0,
      condition_bit:sealTrialProofIds[i],
      condition_byte_raw_0b:0,
      if_true:i+1<sealTrialProofIds.length?`${prefix}:${i+1}`:combineEntry,
      if_false:blocked,
    });
  }
  commands.push(
    {id:blocked,op:'say',record_id:4,text:'请先完成六大试炼来展示自己的实力！'},
    {id:`${blocked}:end`,op:'jump',target:end},
  );
}

function addSunPedestalClose(table,choices,commands,id,end){
  const step=sunPedestalOrder.indexOf(table.id)+1;
  if(!step)return;
  const active=commands.find(command=>command.record_id===2&&command.op==='test_flag_bit');
  const opening=table.records.find(record=>record.id===3);
  const openingOptions=choices(opening);
  const branch=`${id}:pedestal-close`;
  const alreadyActive=active.if_true;
  active.if_true=branch;
  commands.push(
    {id:branch,op:'test_flag_bit',index:sunTrialProgress,bit:9,if_true:alreadyActive,if_false:`${branch}:choice`},
    {id:`${branch}:choice`,op:'choice',record_id:opening.id,text:'这个基座已经启动了。要关闭吗？',
      choices:openingOptions.map(option=>({...option,target:option.index===0?`${branch}:reset`:end}))},
    {id:`${branch}:reset`,op:'reset_interacted_object',record_id:2},
  );
  // The first pedestal uses the sequence bit itself; the other seven have separate activation flags.
  if(active.index!==sunTrialProgress){
    commands.push({id:`${branch}:deactivate`,op:'clear_flag_bit',index:active.index,bit:active.bit});
  }
  commands.push({id:`${branch}:counted`,op:'test_flag_bit',index:sunTrialProgress,bit:step,
    if_true:`${branch}:clear:${step}`,if_false:end});
  for(let bit=step;bit<=sunPedestalOrder.length;bit++){
    commands.push({id:`${branch}:clear:${bit}`,op:'clear_flag_bit',index:sunTrialProgress,bit});
  }
}

function addWindFailureChoice(table,commands,id,end){
  if(!/^WING-B01-[ABC]$/.test(table.id))return;
  const index=table.map_flag_index;
  const prefix=`${id}:wind-retry`;
  const wrong=commands.find(command=>command.record_id===12&&command.op==='jump');
  const correct=commands.find(command=>command.record_id===11&&command.op==='jump');
  const match=commands.find(command=>command.record_id===10&&command.op==='test_native_condition');
  // 第 1 位是原版的通路开启标记。第 2 至 4 位只保存本层本轮的失败次数。
  const failureBits=[2,3,4];
  const clearFailures=(branch)=>failureBits.map(bit=>({
    id:`${prefix}:${branch}:${bit}`,op:'clear_flag_bit',index,bit,
  }));
  wrong.target=`${prefix}:closed`;
  correct.target=`${prefix}:solved:2`;
  commands.push(
    {id:wrong.target,op:'test_flag_bit',index,bit:1,if_true:end,if_false:`${prefix}:increment`},
    {id:`${prefix}:increment`,op:'add_flag',index,value:2},
    {id:`${prefix}:threshold`,op:'test_all_flag_bits',conditions:[{index,bit:2},{index,bit:4}],
      if_true:`${prefix}:offer:2`,if_false:end},
    ...clearFailures('offer'),
    {id:`${prefix}:choice`,op:'choice',record_id:match.record_id,text:'已连续答错五次。要直接开启机关吗？',
      choices:[{index:0,text:'开启',target:match.if_true},{index:1,text:'暂不开启',target:end}]},
    ...clearFailures('solved'),
  );
}

export function compileNativeTriggerFlow(table,descriptor){
  if(descriptor?.state_raw!==1||!Number.isInteger(descriptor.id)||descriptor.id<1||descriptor.id>32
    ||!/^[-a-z0-9_]+\.anm$/i.test(descriptor.filename_raw)
    ||descriptor.source?.path?.toLowerCase()!==`map/${table.id.toLowerCase()}.dat`
    ||descriptor.source.sha256!==table.map_source?.sha256)throw new Error('原DAT演出触发器来源无效');
  const id=nativeTriggerFlowId(table.id,descriptor.id);
  return validateStoryFlow({schema:'seventh-seal-story-flow',version:1,id,map_id:table.id,entry:`${id}:animation`,
    commands:[{id:`${id}:animation`,op:'animation',program_id:descriptor.filename_raw.slice(0,-4).toLowerCase(),source:copy(descriptor.source)},
      {id:`${id}:end`,op:'end'}]});
}
export function compileTlkFlow(table,{choices}){
  const id=nativeFlowId(table.id),end=`${id}:end`,commands=[],entries={};
  const at=recordId=>recordId?`${id}:${recordId}`:end;
  for(const record of table.records){
    const entry=at(record.id),source=record.source??table.source;entries[record.id]=entry;
    let sequence=0;
    const add=(op,fields={})=>{
      const commandId=sequence===0?entry:`${entry}:${sequence}`;sequence++;
      commands.push({id:commandId,op,record_id:record.id,source:copy(source),...fields});
    };
    add('record');
    if(record.kind===3){
      add('random_jump',{branches:nativeRandomBranches(record).map(({recordId,weight})=>({target:at(recordId),weight})),otherwise:entry});
      continue;
    }
    const type=record.mutation_type,bit=record.mutation_bit|0,index=record.mutation_index||table.map_flag_index;
    // The original right-bank exit opens the world map only if record 60 survives branch resolution.
    const deferWorldMapOpening=table.id==='M01060'&&record.id===60&&type===9&&record.mutation_index===0;
    if(type===0&&bit){
      if(!flagIndex(index)||bit<-32||bit>32)add('unsupported',{reason:'剧情旗标变更无效'});
      else add(bit>0?'set_flag_bit':'clear_flag_bit',{index,bit:Math.abs(bit)});
    }else if(type!==0&&!deferWorldMapOpening){
      const op={1:'set_native_object',2:'restore_party',3:'change_native_money',4:'request_save',5:'give_item',7:'set_native_sequence',8:'append_native_sequence',9:'world_map_command',10:'restore_native_resources',11:'restore_native_resources',14:'learn_native_skill',16:'native_noop',17:'unlock_recipe',18:'native_special_service'}[type];
      add(op??'unsupported',op?{}:{reason:`剧情变更 ${type} 尚未接入`});
    }
    // Kind4 bypasses the ordinary header condition/presentation dispatch.
    // Mutation still runs on entry, before the six AND predicates.
    if(record.kind===4){
      try{nativeCombinationConditions(record,table);add('test_native_combination',{if_true:at(record.if_true),if_false:at(record.next)});}
      catch(error){add('unsupported',{reason:error.message});}
      continue;
    }
    if(record.condition_type!==0){
      if(NATIVE_STORY_CONDITION_TYPES.has(record.condition_type))add('test_native_condition',{
        condition_type:record.condition_type,condition_index:record.condition_index,condition_bit:record.condition_bit,
        condition_byte_raw_0b:nativeConditionByte(record),if_true:at(record.if_true),if_false:`${entry}:${sequence+1}`});
      else add('unsupported',{reason:`剧情条件 ${record.condition_type} 尚未接入`});
    }
    const testBit=record.condition_bit|0,testIndex=record.condition_index||table.map_flag_index;
    if(record.condition_type===0&&testBit){
      if(!flagIndex(testIndex)||testBit<1||testBit>32)add('unsupported',{reason:'剧情旗标条件无效'});
      else add('test_flag_bit',{index:testIndex,bit:testBit,if_true:at(record.if_true),if_false:`${entry}:${sequence+1}`});
    }
    if(table.id==='M01060'&&record.id===83){
      // Allow the research detour after the temple revival scene.
      add('test_flag_bit',{index:465,bit:1,if_true:at(record.if_true),if_false:`${entry}:${sequence+1}`});
    }
    if(deferWorldMapOpening)add('world_map_command');
    if(record.kind===0){
      const options=record.style===1?choices(record):[];
      const presentation={speaker:record.speaker,style:record.style,portrait_id:record.portrait_id,region_byte_raw:record.region_byte_raw};
      const dialogue={text:record.text_raw,text_id:record.text_id??`${table.id}:TLK:${record.id}`,presentation};
      if(options.length)add('choice',{...dialogue,choices:options.map(row=>({...copy(row),target:at(row.recordId)}))});
      // 467600 bypasses dialogue rendering for the sequence text operands.
      else if(record.text_raw&&type!==7&&type!==8)add('say',dialogue);
    }else if(record.kind===1){
      add('animation',{program_id:record.text_raw.replace(/\.anm$/i,'').toLowerCase()});
      // Native467600 ends the TLK before starting ANM. Only ANM14 can
      // enter another TLK; finishing the animation never resumes this next.
      add('end');continue;
    }
    else if(record.kind===2)add('transfer_native_map');
    else if(record.kind===5)add('native_battle');
    else if(record.kind===6)add('native_sound',{token:record.text_raw});
    else if(record.kind===8)add('native_service');
    else add('unsupported',{reason:`对白类型 ${record.kind} 尚未接入`});
    add('jump',{target:at(record.next)});
  }
  addSunPedestalClose(table,choices,commands,id,end);
  addWindFailureChoice(table,commands,id,end);
  addSealCombineProofGuard(table,commands,id,end);
  commands.push({id:end,op:'end'});
  return validateStoryFlow({schema:'seventh-seal-story-flow',version:1,id,map_id:table.id,entry:entries[table.records[0].id],entries,commands});
}
export function compileEventFlow(event){
  const address=pc=>`${event.id}:command:${pc}`;
  const commands=event.program.map((source,pc)=>{
    const command=copy(source),objectId=command.op==='set_object'?command.id:undefined;
    command.id=address(pc);if(objectId!==undefined)command.object_id=objectId;
    for(const key of ['target','if_true','if_false'])if(command[key]!==undefined)command[key]=address(command[key]);
    if(command.op==='say')command.record_id=command.source?.record_id;
    if(command.op==='unsupported')command.reason=`事件分支尚未恢复：${command.reason??''}`;
    return command;
  });
  return validateStoryFlow({schema:'seventh-seal-story-flow',version:1,id:event.id,map_id:event.map_id,entry:address(0),commands});
}
