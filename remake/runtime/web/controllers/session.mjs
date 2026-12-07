// session adapters. Persistent state belongs to the shared runtime context.
import {decodeSave,DEFAULT_GAME_SETTINGS} from "../core/world/world.mjs";
import {createPartyActors} from "../core/party/party_attributes.mjs";
import {effectiveSkillSource} from "../core/battle/battle_skill_access.mjs";
import {OpeningRunner} from "../core/story/opening.mjs";
import {completedOpeningWorld} from "../core/story/opening_state.mjs";
import {OpeningView} from "../opening_view.mjs";
import {playbackTask} from "../core/story/story_playback.mjs";
import {validateSourceSkillShortcuts} from "../core/party/skill_shortcuts.mjs";
import {techniqueSlots,techniqueCombinations} from "../core/ui/menu_techniques.mjs";
import {hasNativeStoryCompletion,loadStoryCompletion,saveStoryCompletion,STORY_COMPLETION_EVIDENCE} from '../core/story/story_completion.mjs';
import {loadEncounterMap} from '../core/exploration/encounters.mjs';

export function createSessionController({state, actions, $, canvas, focusTarget=canvas, completionStorage}) {
  let finishGameOver=null;
  let storage=completionStorage;try{if(storage===undefined)storage=globalThis.localStorage;}catch{}
  const completion=loadStoryCompletion(storage);if(completion){state.completionMetadata=completion;state.nativeMenuCodeUnlocked=true;}
  function applyGameSettings(settings=DEFAULT_GAME_SETTINGS){
    if(state.audio?.setChannelVolume)for(const [name,channel]of Object.entries(settings.audio)){
      state.audio.setChannelVolume(name,channel.volume);state.audio.setChannelMuted(name,channel.muted);
    }
    state.menuSettings?.setBattleCursor?.(settings.battle_cursor);
    if(state.audio?.snapshot){const audio=state.audio.snapshot();$('audioMuted').checked=audio.muted;$('audioVolume').value=String(Math.round(audio.volume*100));}
  }
  function showTitle({allowResume=false}={}){
    if(state.saveOperation&&state.scenes.phase==='save-io')throw new Error('正在存取进度，请稍候');
    state.audio?.suspend();
    state.scenes.setPhase('menu');
    if(state.nativeMenuCodeUnlocked&&hasNativeStoryCompletion(state.world?.value))allowResume=false;
    $('menuResume').hidden=!allowResume;
    state.startupView.showMenu({allowResume});
    actions.status(allowResume?'左右选择，空格确认；在说明下方可选择回到游戏。':'左右选择，空格确认，Esc返回上一层。');
  }
  async function exitOperationMenu(){
    const context=state.menuContext;
    if(!context)return;
    if(context.preparation){
      if(state.storyPlayback?.signal.aborted)return;
      await actions.cancelStoryPlayback();
    }else actions.closePartyMenu();
    showTitle({allowResume:!context.preparation});
    actions.log({type:'operation-exit-to-title'});
  }
  function finishStoryCompletion(){
    const ticket=state.pendingStoryCompletion;if(!ticket)return false;
    if(state.world!==ticket.world||state.scenes.request!==ticket.sceneRequest){state.pendingStoryCompletion=null;return false;}
    if(!hasNativeStoryCompletion(state.world.value)||JSON.stringify(state.world.snapshot())!==JSON.stringify(ticket.expected))return false;
    state.pendingStoryCompletion=null;state.nativeMenuCodeUnlocked=true;
    const saved=saveStoryCompletion(storage);state.completionMetadata=saved.metadata;
    // Lock exploration first. A title presentation failure must not expose a
    // post-ending map, and cannot undo the already successful world commit.
    state.scenes.setPhase('story-complete');showTitle({allowResume:false});
    actions.log?.({type:'story-complete',...ticket.request,evidence:STORY_COMPLETION_EVIDENCE,
      menu_code:1,metadata_persisted:saved.persisted,metadata_error:saved.error,automatic_game_save:false,
      extras_interface_restored:false,continuation:'title-load-or-new-game'});
    actions.status('故事已经结束。可以读取存档，或开始新游戏。');return true;
  }
  function resumeExploration(){
    if(state.scenes.phase!=='menu'||$('menuResume').hidden)return;
    state.startupView.hide();$('menuResume').hidden=true;state.scenes.setPhase('map');
    state.audio?.setScene({mapId:state.world.location.map_id,battle:false});actions.buildHud();actions.updateNearest();focusTarget.focus({preventScroll:true});actions.status('已返回当前游戏。');
  }
  function beginOpening(seed=null){
    if(state.loadingView)return state.loadingView.run('new-game',(onProgress,onReady)=>playOpening(seed,{onProgress,onReady}));
    return playOpening(seed);
  }
  async function playOpening(seed,{onProgress,onReady}={}){
    if(actions.ensureGameReady)await actions.ensureGameReady();
    if(state.saveOperation&&state.saveOperation.kind!=='restore-opening')throw new Error('正在存取进度，请稍候');
    if(!['map','menu'].includes(state.scenes.phase))return;
    const previous={scene:state.scenes.current,world:state.world.snapshot(),view:state.scenes.captureView(),phase:state.scenes.phase,playTime:actions.currentPlayTime?.(),
      settings:{audio:structuredClone(state.audio?.snapshot?.().channels??DEFAULT_GAME_SETTINGS.audio),battle_cursor:state.menuSettings?.snapshot().battleCursor??DEFAULT_GAME_SETTINGS.battle_cursor}};
    state.startupView.hide();state.audio?.suspend();state.scenes.setPhase('opening');
    return actions.playStory(async playback=>{
      try{
        const initial=seed??await playbackTask(actions.json('data/opening_seed.json'),playback.signal);
        initial.play_time_ms??=0;initial.game_settings??=structuredClone(DEFAULT_GAME_SETTINGS);
        actions.resetPlayTime?.(initial.play_time_ms);applyGameSettings(initial.game_settings);
        const program=await playbackTask(state.storyRepository.opening(),playback.signal);playback.check();
        if(playback.paused)await playback.ready();state.openingProgram=program;
        // Prepare each map at its source opcode, after the outgoing performance.
        // Persistent world replacement still waits for the whole program.
        const prepared=new Map();
        state.openingView=new OpeningView({resources:state.openingResources,prepared,clock:state.engine?.exploration.clock,
          program:state.openingProgram,
          prepare:(id,signal)=>playbackTask(actions.prepareMap(id,{world:initial,program,onProgress,duringAnimation:true}),signal),
          staging:state.prologuePresentation.staging,effects:state.prologuePresentation.effects,nativeViewport:true,
          install:scene=>{loadEncounterMap(initial,scene.data.id,state.encounterData);actions.commitView(scene,initial.location);state.scenes.current=scene;state.view.follow=false;},
          camera:(x,y)=>{state.view.x=x;state.view.y=y;
            if(onReady){actions.presentLoadedMap();onReady();onReady=null;onProgress=null;}
          },say: actions.say,log: actions.log,
          shade:alpha=>{$('openingShade').style.opacity=String(alpha);}});
        $('openingShade').hidden=false;$('openingShade').style.opacity='1';
        actions.status('序章正在演出；空格或点击画面推进字幕，文字未显示完时先补全。');
        const runner=new OpeningRunner({program:state.openingProgram,hooks:state.openingView.hooks(),playback});
        const result=await runner.run();
        if(playback.paused)await playback.ready();playback.check();const hero=state.openingView.getActor(0);
        const next=completedOpeningWorld(initial,result,hero.direction,state.catalog.maps.map(m=>m.id));
        actions.validateEntry(state.scenes.current,next.location);
        state.world.replace(next);state.scenes.current.npcRuntime?.adoptActors(state.openingView.actors);
        state.openingView.dispose();actions.commitView(state.scenes.current,next.location);
        $('openingShade').hidden=true;state.scenes.setPhase('map');actions.buildHud();actions.updateNearest();
        actions.log({type:'opening-complete',commands:result.executed_indices.length,source:result.source,limitations:result.limitations});
        actions.status('序章结束。去王厅寻找凯，再回住处领取装备。');focusTarget.focus({preventScroll:true});
      }catch(error){
        $('openingShade').hidden=true;
        state.world.replace(previous.world);state.scenes.current=previous.scene;state.scenes.rollbackView(previous.view);
        actions.resetPlayTime?.(previous.playTime??previous.world.play_time_ms??0);applyGameSettings(previous.settings);
        if(previous.phase==='menu')showTitle();else{state.scenes.setPhase('map');actions.buildHud();}
        actions.log({type:'opening-failed',error:error.message});throw error;
      }finally{$('openingShade').hidden=true;}
    });
  }
  async function restore(envelope,{operation=null}={}){
    if(!operation)return actions.withSaveOperation('load',owned=>restore(envelope,{operation:owned}));
    if(state.saveOperation!==operation)throw new Error('存档操作已失效');
    const previousPhase=operation.phase;
    const restored=await decodeSave(envelope,state.catalog.maps.map(m=>m.id));
    if(restored.party.some(actor=>!state.catalog.roles.some(role=>role.id===actor.id)))throw new Error('存档包含尚未接入的队伍角色');
    createPartyActors(restored,state.partyCombat,{},state.itemData);
    const skills=effectiveSkillSource(state.partySkills,restored);
    validateSourceSkillShortcuts(restored,skills);
    for(const role of restored.party){techniqueCombinations(restored,skills,role.id);if(restored.technique_bindings)techniqueSlots(restored,skills,role.id);}
    actions.releaseFieldEnemyWarm?.();
    if(restored.opening?.status==='pending'){
      // A legacy pending prologue must release the picker before it takes input.
      const picker=state.saveMenuContext;
      if(picker){state.saveMenu.hide();state.saveMenuContext=null;picker.resolve();operation.phase=picker.originPhase;}
      operation.kind='restore-opening';state.scenes.setPhase(operation.phase);await playOpening(restored,operation);return;
    }
    try{
      state.scenes.setPhase('map');
      await state.scenes.loadLocation(restored.location,{reason:'restore',restoredWorld:restored,onProgress:operation.onProgress});
      actions.resetPlayTime?.(restored.play_time_ms??0);applyGameSettings(restored.game_settings);
      state.startupView.hide();actions.buildHud();actions.updateNearest();focusTarget.focus();actions.status('进度已载入，可以继续探索。');
      if(operation.onProgress)actions.presentLoadedMap();
      actions.log({type:'restore',map_id:restored.location.map_id,opening:restored.opening?.status??'legacy-v1'});
    }catch(error){if(previousPhase==='menu')showTitle();throw error;}
  }
  async function openSaveCrystal(){
    return openSaveMenu({mode:'save'});
  }
  async function openSaveMenu({mode='save'}={}){
    if(actions.ensureGameReady)await actions.ensureGameReady();
    const originPhase=state.scenes.phase;
    if(state.saveOperation||state.saveMenuContext||!['map','menu'].includes(originPhase)||mode==='save'&&originPhase!=='map')throw new Error('当前操作完成后才能打开存档页面');
    let resolve;const finished=new Promise(done=>resolve=done),context={mode,originPhase,resolve};state.saveMenuContext=context;state.scenes.setPhase('save-menu');
    state.saveMenu.show({mode,summary:{name:state.world.value.party.map(role=>role.name).join('　'),money:state.world.value.money??0}});
    await actions.refreshSaveSlots({quiet:true});
    if(state.saveMenuContext===context)state.saveMenu.setEntries(actions.saveEntries());
    actions.log({type:'save-menu-open',mode,slots:20});return finished;
  }
  function closeSaveMenu({loaded=false}={}){
    const context=state.saveMenuContext;if(!context||state.saveOperation)return false;
    state.saveMenu.hide();state.saveMenuContext=null;state.scenes.setPhase(loaded?'map':context.originPhase);context.resolve();
    const focus=!loaded&&context.originPhase==='menu'?state.startupView?.root??focusTarget:focusTarget;
    focus.focus({preventScroll:true});return true;
  }
  async function selectSaveSlot(row){
    const context=state.saveMenuContext;if(!context||state.saveOperation)throw new Error('存档页面已关闭或正在存取进度');
    if(context.mode==='save'){
      try{await actions.saveProgress(row.slot,{fromMenu:true,createOnly:!row.summary,expectedSha:row.summary?.sha256});}
      catch(error){if(error.status===412){await actions.refreshSaveSlots({quiet:true});if(state.saveMenuContext===context)state.saveMenu.setEntries(actions.saveEntries());}throw error;}
      await actions.refreshSaveSlots({quiet:true});state.saveMenu.setEntries(actions.saveEntries());state.saveMenu.setMessage(`栏位 ${row.slot} 已保存。`);
    }else{await actions.loadProgress(row.slot,{fromMenu:true});closeSaveMenu({loaded:true});}
  }
  function gameOverKey(key,repeat=false){
    if(state.scenes?.phase!=='game-over')return false;
    if(key==='Escape'&&!repeat)finishGameOver?.();
    return true;
  }
  async function presentGameOver(policy){
    state.audio?.suspend();state.scenes.setPhase('game-over');
    const movie=state.startupView?.media?.game_over===false?null:'/assets/video/go02.mp4';
    let playbackError=null;
    if(movie){
      $('gameOver').hidden=false;
      const video=$('gameOverVideo');video.currentTime=0;$('gameOver').focus({preventScroll:true});
      await new Promise(resolve=>{
        const finish=()=>{if(finishGameOver!==finish)return;finishGameOver=null;video.pause();video.onended=null;video.onerror=null;resolve();};
        const failed=message=>{if(finishGameOver!==finish)return;playbackError=message;finish();};
        finishGameOver=finish;video.onended=finish;video.onerror=()=>failed('败北电影加载失败');
        video.play().catch(error=>failed(error.message));
      });
    }
    $('gameOver').hidden=true;showTitle();actions.status('全队倒下。请载入已保存的进度，或开始新游戏。');
    actions.log({type:'game-over',policy,movie,playback_error:playbackError});
  }
  return {showTitle, exitOperationMenu, finishStoryCompletion,resumeExploration, beginOpening, restore, openSaveCrystal,openSaveMenu,closeSaveMenu,selectSaveSlot, presentGameOver,gameOverKey};
}
