import {imageDefinitionJson} from '../core/resources/image_catalog.mjs';
// services adapters. Persistent state belongs to the shared runtime context.
import {encodeSave,DEFAULT_GAME_SETTINGS} from "../core/world/world.mjs";
import {loadRuntimeConfiguration, createRuntimeConfigurationSession} from "../core/config/runtime_config.mjs";
import {attachSavePreview} from "../core/world/save_preview.mjs";
import {MANUAL_SAVE_SLOTS,normalizeSaveSlot,saveSlotLabel} from "../core/world/save_slots.mjs";
import {captureMapNpcState} from '../core/exploration/map_npc_state.mjs';
import {questGuidePreference,questGuideVisibleInPhase} from '../core/ui/quest_guide.mjs';

export function createServicesController({state, actions, $, canvas, focusTarget=canvas, now=()=>performance.now()}) {
  let configurationReady, saveListPending;
  const untimedPhases=['boot','startup','menu','game-over','story-complete'];
  let playTime={base:state.world?.value?.play_time_ms??0,elapsed:0,startedAt:null};
  let playTimeEnabled=false, pageHidden=false;
  function currentPlayTime(){return Math.floor(playTime.base+playTime.elapsed+(playTime.startedAt===null?0:now()-playTime.startedAt));}
  function syncPlayTime(){
    const running=playTime.startedAt!==null;
    const shouldRun=playTimeEnabled&&!pageHidden;
    if(running===shouldRun)return;
    const at=now();
    if(running)playTime.elapsed+=at-playTime.startedAt;
    playTime.startedAt=shouldRun?at:null;
  }
  function setPlayTimeHidden(hidden){
    pageHidden=hidden;
    syncPlayTime();
  }
  function resetPlayTime(milliseconds=state.world.value.play_time_ms??0){
    playTimeEnabled=!untimedPhases.includes(state.scenes.phase);
    playTime={base:milliseconds,elapsed:0,startedAt:null};
    syncPlayTime();
  }
  function status(message, error=false) { $('status').textContent=message; $('status').classList.toggle('error',error); }
  function log(event) {
    const entry={sequence:state.logs.length+1,at:new Date().toISOString(),...event}; state.logs.push(entry);
    const item=document.createElement('li');
    item.textContent = event.type === 'event-commit' ? `${event.event} · ${event.changes.map(c=>`旗标${c.index}: ${c.before}→${c.after}`).join('，') || '无旗标变化'}`
      : event.type === 'scene-enter' ? `${event.from ?? '起点'} → ${event.map_id} (${Math.round(event.x)}, ${Math.round(event.y)})`
      : event.type==='battle-impact'?`${event.actor_id} · ${event.hit?`伤害 ${event.damage}`:'未命中'} · 目标HP ${event.hp_before}→${event.hp_after}`
      : event.type==='battle-world-commit'?`返回地图 · ${event.outcome==='victory'?'胜利':event.outcome==='defeat'?'倒下':'测试结束'} · 结果已回写`
      : event.error ?? `${event.type} ${event.event??''} ${event.op??''}`;
    $('eventLog').append(item); while($('eventLog').children.length>50) $('eventLog').firstChild.remove();
  }
  async function json(path,{cache='no-cache',signal,optional=false}={}) {
    const response=await fetch(path,{cache,signal});
    if(optional&&response.status===404)return null;
    if(!response.ok)throw new Error(`资源加载失败：${path}（${response.status}）`);
    return imageDefinitionJson(path,response);
  }
  async function initializeRuntimeConfiguration(options,prepare){
    // Coalesce startup calls, including a failed startup. Refreshing the page
    // creates a new owner; menu/battle/save operations never reload this input.
    configurationReady??=(prepare??(async()=>{
      const config=await loadRuntimeConfiguration(json,state.catalog.runtime_config??'data/config/index.json');
      return createRuntimeConfigurationSession({combat:state.battleData,forest:state.forestData,scheduler:state.schedulerData,ai:state.aiData,
        rewards:state.rewardData,party_skills:state.partySkills,items:state.sourceItemData,
        ...(state.sourceSkills?{source_skills:state.sourceSkills}:{}),...(state.sourceMagic?{source_magic:state.sourceMagic}:{})},config,state.partyRewards);
    }))();
    return readConfiguredData(options);
  }
  async function readConfiguredData(options){
    if(!configurationReady)throw new Error('运行配置尚未初始化，请刷新游戏页面');
    const configuration=await configurationReady;
    return options?.shared?configuration.battle(options):configuration.snapshot(options);
  }
  async function readMenuConfiguration(){
    if(!configurationReady)throw new Error('运行配置尚未初始化，请刷新游戏页面');
    return (await configurationReady).menu();
  }
  function image(path, scope = 'shared', options) { return state.resources.load(path, scope, options); }
  function syncQuestGuide({force=false}={}) {
    const view=state.questGuideView;
    if(!view)return;
    const enabled=questGuidePreference();
    const phase=state.scenes?.phase??null;
    const visible=enabled&&questGuideVisibleInPhase(phase,{
      hasScene:Boolean(state.scenes?.current),
      originPhase:state.saveMenuContext?.originPhase??null,
    });
    if(state.world?.value&&state.storyRepository&&(force||state.questGuideRevision!==state.world.value.revision)){
      state.questProgress=state.storyRepository.journal(state.world.value);
      state.questGuideRevision=state.world.value.revision;
    }
    if(visible)view.render(state.questProgress);
    view.setVisible(visible);
  }
  function busy(phase) {
    // Save menus and I/O inherit the previous phase's timing policy.
    if(!['save-menu','save-io'].includes(phase))playTimeEnabled=!untimedPhases.includes(phase);
    syncPlayTime();
    if(!['map','event'].includes(phase))state.rewardNoticeView?.close();
    if(!['map','event','opening'].includes(phase))state.mapNameNoticeView?.close();
    state.engine?.setPhase(phase);
    if(!['map','loading'].includes(phase))actions.stopMapPreload?.();
    state.keys.clear(); state.clock=0;state.view.action=0;state.view.frame=0;state.lastTime=performance.now();
    $('scenePhase').textContent=state.phaseNames[phase]??phase;
    $('loading').hidden=phase!=='boot';
    $('partyMenuOpen').disabled=phase!=='map';
    $('interactionHint').hidden=phase!=='map'||!state.nearest;
    for(const id of ['save','load','role','jumpProbe','resetEventSample','exportSave','importSave','layerOpen','battleOpen','zoomOut','zoomIn','fit','follow','collision','probe','routeSample','citySample','contentSample','partySkillSampleA','partySkillSampleB']) $(id).disabled=phase!=='map';
    $('battleOpen').disabled=true;
    $('newGame').disabled=!['map','menu'].includes(phase);
    $('menuNew').disabled=phase!=='menu';$('menuLoad').disabled=phase!=='menu';
    $('load').disabled=!['map','menu'].includes(phase);$('importSave').disabled=!['map','menu'].includes(phase);
    if(['menu','opening','game-over','story-complete'].includes(phase))actions.releaseFieldEnemyWarm?.();
    if(phase==='map'&&state.encounterData&&state.scenes?.current?.data?.id===state.world.location.map_id){
      const {location,encounters}=state.world.value,maps=state.encounterData.maps,map=maps[location.map_id];
      const poolId=encounters?.global_pool_map_id===undefined?location.map_id:encounters.global_pool_map_id,pool=maps[poolId];
      void actions.warmBattleEntry?.({pool:map?.frequency&&pool?.members.length?pool:null,poolId});
    }
    syncQuestGuide();
  }
  function download(value,filename){const url=URL.createObjectURL(value instanceof Blob?value:new Blob([JSON.stringify(value,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  function exportRuntimeLog(){
    if(!state.world)return;
    // Export the latest fight, even after a technique/scripted session has
    // restored its previous controller. Serialize history one entry at a time.
    const parts=['{"schema":"seventh-seal-runtime-log","version":3,"events":['];
    const append=value=>parts.push(new Blob([JSON.stringify(value)],{type:'application/json'}));
    const appendBattle=battle=>{
      if(!battle){parts.push('null');return;}
      const {history,...metadata}=battle;
      parts.push(JSON.stringify(metadata).slice(0,-1),',"history":[');
      history.forEach((entry,index)=>{if(index)parts.push(',');append(entry);});parts.push(']}');
    };
    state.logs.forEach((entry,index)=>{if(index)parts.push(',');append(entry);});
    parts.push('],"current_battle":');appendBattle(state.lastBattle?.battle??null);
    parts.push(',"battle_result":');append(state.lastBattle?.result??null);
    parts.push(',',JSON.stringify({world:state.world.snapshot(),audio:state.audio?.snapshot()??null,scope:state.catalog.scope}).slice(1));
    download(new Blob(parts,{type:'application/json'}),'seventh-seal-runtime-log.json');
  }
  function guarded(fn){return async()=>{try{await fn();}catch(error){status(error.message,true);log({type:'operation-failed',error:error.message});}};}
  async function saveEnvelope(){
    if(!state.scenes.canSave()&&!(state.saveOperation?.kind==='save'&&state.scenes.current&&(state.saveOperation.phase==='map'||state.saveMenuContext?.originPhase==='map'&&state.saveMenuContext.mode==='save')))throw new Error('请在地图探索状态保存');
    const world=state.world.snapshot();
    world.play_time_ms=currentPlayTime();
    world.game_settings={audio:structuredClone(state.audio?.snapshot().channels??DEFAULT_GAME_SETTINGS.audio),battle_cursor:state.menuSettings?.snapshot().battleCursor??DEFAULT_GAME_SETTINGS.battle_cursor};
    if(state.scenes.current?.npcs)captureMapNpcState(world,state.scenes.current.data.id,state.scenes.current.npcs);
    const preview=actions.captureSavePreview(world);return attachSavePreview(await encodeSave(world),preview);
  }
  async function withSaveOperation(kind,work,{fromMenu=false}={}){
    let started=false;
    const run=(onProgress,onReady)=>performSaveOperation(kind,operation=>{
      started=true;return work(operation);
    },{fromMenu,onProgress,onReady});
    try{
      if(kind==='load'&&state.loadingView)return await state.loadingView.run('restore',run);
      return await run();
    }finally{
      // Wait until the loading layer has uncovered the current menu.
      if(started){
        const phase=state.scenes?.phase;
        const menu=phase==='save-menu'?state.saveMenu:phase==='menu'?state.startupView:null;
        (menu?.root??focusTarget).focus({preventScroll:true});
      }
    }
  }
  async function performSaveOperation(kind,work,{fromMenu,onProgress,onReady}){
    if(kind==='load'&&actions.ensureGameReady)await actions.ensureGameReady();
    if(state.saveOperation)throw new Error('正在存取进度，请稍候');
    const phase=state.scenes?.phase;
    const menuAllowed=fromMenu&&phase==='save-menu'&&state.saveMenuContext?.mode===kind;
    if(!menuAllowed&&(kind==='save'?!state.scenes?.canSave():!['map','menu'].includes(phase)))throw new Error(kind==='save'?'请在地图探索状态保存':'当前操作完成后才能载入');
    const operation={kind,phase,onProgress,onReady};state.saveOperation=operation;state.scenes.setPhase('save-io');
    state.startupView?.updateButtons?.();state.startupView?.updateOptionPositions?.();
    try{return await work(operation);}
    finally{state.saveOperation=null;if((fromMenu&&state.saveMenuContext&&state.scenes.phase!=='opening')||state.scenes.phase==='save-io')state.scenes.setPhase(phase);state.startupView?.updateButtons?.();state.startupView?.updateOptionPositions?.();}
  }
  async function saveProgress(slot='00',{fromMenu=false,expectedSha,createOnly=false}={}){
    slot=normalizeSaveSlot(slot);
    return withSaveOperation('save',async()=>{
      const envelope=await saveEnvelope(),result=await state.saveStorage.write(envelope,slot,createOnly,{expectedSha});
      state.saveSlots[slot]=result.summary;
      const label=slot==='quick'?'快速存档':`存档 ${saveSlotLabel(slot)}`;
      $('saveStatus').textContent=`${label}已保存 · ${new Date(result.summary?.saved_at??envelope.saved_at).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai'})}`;
      log({type:'save',slot,path:result.path,map_id:state.world.location.map_id,revision:state.world.value.revision});
      status(`${label}已保存到 ${result.path}。`);return envelope;
    },{fromMenu});
  }
  async function loadProgress(slot='00',{fromMenu=false}={}){
    slot=normalizeSaveSlot(slot);
    return withSaveOperation('load',async operation=>{
      const envelope=await state.saveStorage.read(slot);
      if(!envelope)throw new Error(slot==='quick'?'尚无快速存档，请先按 F4 保存':'尚无普通存档，请先在通讯水晶或侧栏保存');
      await actions.restore(envelope,{operation});
    },{fromMenu});
  }
  async function refreshSaveSlots({quiet=false}={}){
    const slots=[...MANUAL_SAVE_SLOTS,'quick'],errors=[];let rows;
    try{
      saveListPending??=state.saveStorage.list().finally(()=>{saveListPending=null;});
      rows=await saveListPending;
    }catch(error){rows=slots.map(slot=>({slot,summary:null,error:error.message}));}
    state.saveErrors??={};
    for(const row of rows){state.saveSlots[row.slot]=row.summary;state.saveErrors[row.slot]=row.error??null;if(row.error)errors.push(`${saveSlotLabel(row.slot)}：${row.error}`);}
    if(errors.length){$('saveStatus').textContent=errors.join('；');if(!quiet)status(errors.join('；'),true);log({type:'save-list-failed',error:errors.join('；')});}
    else $('saveStatus').textContent=slots.some(slot=>state.saveSlots[slot])?'已有重制存档，可从游戏读取继续。':'尚无重制存档；F4 快速保存，F5 快速读取。';
    return errors;
  }
  async function refreshSaveLocation({quiet=true}={}){
    if(!state.saveStorage?.getSaveLocation)return null;
    try{
      const info=await state.saveStorage.getSaveLocation();
      state.saveLocation=info;
      state.startupView?.helpView?.refreshSettings();
      return info;
    }catch(error){
      if(!quiet)status(error.message,true);
      log({type:'save-location-read-failed',error:error.message});
      return null;
    }
  }
  async function chooseSaveLocation(){
    if(!state.saveStorage?.setSaveLocation)return null;
    let updated;
    if(globalThis.seventhSealDesktop?.pickSaveDir){
      const picked=await globalThis.seventhSealDesktop.pickSaveDir(state.saveLocation?.path);
      if(!picked||picked.cancelled||!picked.path)return null;
      updated=await state.saveStorage.setSaveLocation(picked.path);
    }else{
      updated=await state.saveStorage.pickSaveLocation();
      if(updated.cancelled)return null;
    }
    state.saveLocation=updated;
    await refreshSaveSlots({quiet:true});
    state.startupView?.helpView?.refreshSettings();
    log({type:'save-location-changed',path:updated.path,is_default:updated.is_default});
    status(updated.is_default?'存档位置已恢复默认。':`存档位置已设为 ${updated.path}。`);
    return updated;
  }
  async function resetSaveLocation(){
    if(!state.saveStorage?.setSaveLocation)return null;
    const updated=await state.saveStorage.setSaveLocation(null);
    state.saveLocation=updated;
    await refreshSaveSlots({quiet:true});
    state.startupView?.helpView?.refreshSettings();
    log({type:'save-location-reset',path:updated.path});
    status('存档位置已恢复默认。');
    return updated;
  }
  function saveEntries(){return [...MANUAL_SAVE_SLOTS,'quick'].map(slot=>({slot,label:slot==='quick'?'快速存档':`存档 ${slot}`,summary:state.saveSlots[slot]??null,error:state.saveErrors?.[slot]??null}));}
  function option(value,text,disabled=false){const node=document.createElement('option');node.value=value;node.textContent=text;node.disabled=disabled;return node;}
  function updateInterface(now){
    if(state.menuContext)state.operationMenu?.tick(now);
    state.startupView?.tick(now);
  }
  function releaseInput(){
    state.keys.clear();actions.releaseDialogueKeys?.();actions.battleKeyUp?.(' ');
  }
  return {status, log, json, initializeRuntimeConfiguration, readConfiguredData, readMenuConfiguration, image, busy, syncQuestGuide, download, exportRuntimeLog, guarded, saveEnvelope, withSaveOperation,saveProgress,loadProgress,refreshSaveSlots,refreshSaveLocation,chooseSaveLocation,resetSaveLocation,saveEntries,option,updateInterface,releaseInput,currentPlayTime,resetPlayTime,setPlayTimeHidden};
}
