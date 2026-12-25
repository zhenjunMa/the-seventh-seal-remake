// Combat owns its transient sessions. Cross-system effects use the host ports.
import {effectiveBattleSkillRoles} from "../core/battle/battle_skill_access.mjs";
import {BattleController} from "../core/battle/battle_controller.mjs";
import {resolveAction, applyNativeDamage, createNativeRng} from "../core/battle/combat_rules.mjs";
import {createBattleSample, resourcesForWorld, consumeBattleMp} from "../combat_sample.mjs";
import {BattleView} from "../battle_view.mjs";
import {BattleMenuView,battleHudPaths,battleCoreHudPaths} from "../battle_menu_view.mjs";
import {createForestSample, assembleForestSample} from "../forest_sample.mjs";
import {createPartySample} from "../party_sample.mjs";
import {partyResourcesForWorld, consumePartyMp} from "../core/party/party_attributes.mjs";
import {battleStage} from "../core/content/content_registry.mjs";
import {planPartyDefeat} from "../core/party/recovery.mjs";
import {techniqueSlots,techniqueSlotName} from "../core/ui/menu_techniques.mjs";
import {battleTechniqueId} from "../core/battle/battle_techniques.mjs";
import {WorldStore} from "../core/world/world.mjs";
import {createSkillTestSample} from "../skill_test_sample.mjs";
import {commitSkillTestResources} from "../core/battle/skill_test_commit.mjs";
import {battleResources} from "../core/battle/battle_resources.mjs";
import {pendingCommands} from "../core/battle/battle_scheduler.mjs";
import {beginScriptedBattle,commitScriptedBattle} from '../core/battle/scripted_battle.mjs';
import {playbackTask} from '../core/story/story_playback.mjs';
import {createBattleSessions} from './battle_sessions.mjs';
import {createEnemyWarm,fieldEnemyBudget,scriptedEnemyBudget,partyWheelBudget} from './battle_enemy_warm.mjs';
import {hdImagesEnabled,warmHdImageManifest} from '../core/resources/hd_images.mjs';
import {warmHdAnimationManifest} from '../core/resources/hd_animations.mjs';
import {freezeDefinition,isFrozenDefinition} from '../core/content/immutable_definition.mjs';

export function createBattleController({host, sessions = createBattleSessions()}) {
  const actions = host.services, $ = host.element;
  const current = () => sessions.current;
  const captureTransition = kind => host.presentation.capture(kind);
  let sharedView,sharedWarm,lookahead,skillTestRules,scriptedBattleWarm,fieldEnemyWarm,partyWheelWarm;
  let giantAtlasExpanded=false;
  let sharedHudStaticImages=new Map(),sharedHudHdMode=null;
  let bgWarmPaused=false,bgWarmWaiters=[];
  const fieldSchedulers=new WeakMap();
  const fieldSchedulerFor=base=>{
    const commands='Frame-driven charging with per-player buffered commands; input continues during charging and hit reactions, confirmation locks until action completion, and dispatch waits for execution readiness.';
    if(!isFrozenDefinition(base))return {...base,policy:{...base.policy,commands}};
    let cached=fieldSchedulers.get(base);
    if(!cached){cached=freezeDefinition({...base,policy:{...base.policy,commands}});fieldSchedulers.set(base,cached);}
    return cached;
  };
  function setBackgroundWarmPaused(paused){
    const next=Boolean(paused);
    if(bgWarmPaused===next)return;
    bgWarmPaused=next;
    host.engine?.battle?.surface?.setUploadFloor?.(next?1:Infinity);
    if(!next)for(const wake of bgWarmWaiters.splice(0))wake();
  }
  function waitIfBgWarmPaused(signal){
    if(!bgWarmPaused)return Promise.resolve();
    if(signal?.aborted)return Promise.reject(signal.reason);
    return new Promise((resolve,reject)=>{
      const onAbort=()=>{const i=bgWarmWaiters.indexOf(wake);if(i>=0)bgWarmWaiters.splice(i,1);reject(signal.reason);};
      const wake=()=>{signal?.removeEventListener('abort',onAbort);resolve();};
      signal?.addEventListener('abort',onAbort,{once:true});
      bgWarmWaiters.push(wake);
    });
  }
  function partyWheelSlotsFor(worldValue){
    if(!worldValue?.party?.length||!host.partySkills)return null;
    const bindingSource=effectiveBattleSkillRoles(host.partySkills,worldValue);
    return worldValue.party.flatMap(role=>techniqueSlots(worldValue,bindingSource,role.id));
  }
  const hudStaticCache=()=>{
    const mode=hdImagesEnabled();
    if(sharedHudHdMode!==mode){sharedHudHdMode=mode;sharedHudStaticImages=new Map();}
    return sharedHudStaticImages;
  };
  const GIANT_BOSS_IDS=new Set(['033','034']);
  const defaultResourceBudget=battleResources.budgetBytes;
  const warmTextureBudget=()=>(giantAtlasExpanded?2432:hdImagesEnabled()?1280:384)*1024*1024;
  const warmPageBudget=192*1024*1024;
  const warmHudBudget=warmPageBudget/4;
  const scriptedEntryBudget=()=>battleResources.budgetBytes-warmHudBudget;
  const rulesForTest=()=>skillTestRules??=actions.json('data/skill_test.json').catch(error=>{skillTestRules=null;throw error;});
  function disposeMenu(menu){
    if(menu?.root===$('battleHud')&&current().battleMenu!==menu){
      const detached=menu.root.ownerDocument.createElement('div');
      if(menu.frame.parentNode===menu.root)detached.append(menu.frame);
      menu.root=detached;
    }
    menu?.dispose();
  }
  function updateBattle(snapshot){
    if(!snapshot||snapshot.phase==='closed')return;
    const {battle,battleView}=current();
    if(battleView?.syncQueuedPrefetches){
      const commands=[];
      for(const {actor_id,skill_id,command_kind,item_instance_id} of pendingCommands(snapshot.scheduler)){
        if(command_kind)continue;
        if(item_instance_id){
          const item=battle.state.inventory.find(row=>row.instance_id===item_instance_id);
          if(item)commands.push({actor_id,item_id:item.id});
        }else commands.push({actor_id,skill_id});
      }
      battleView.syncQueuedPrefetches(commands,snapshot.scheduler?.active_actor_id);
    }
    const entering=['command','charging'].includes(snapshot.phase)&&snapshot.lifecycle_events?.some(event=>event.kind==='entry');
    const phase=entering?'battle-entry':snapshot.phase==='command'?'battle-command':snapshot.phase==='charging'?'battle-charging':snapshot.phase==='action'?'battle-action':snapshot.phase==='interrupted'?'battle-interrupted':'battle-result';
    if(!current().battleEntryPending&&host.phase!==phase)host.setPhase(phase);
    const node=$('battleCommands');node.dataset.phase=snapshot.phase;node.dataset.round=snapshot.round;
    node.dataset.mode=current().skillTestSession?'skill-test':'battle';
    const impacted=snapshot.last_impact;
    node.dataset.impactFrame=impacted?.source_frame??'';
    node.dataset.impactActor=impacted?.actor_id??'';
    node.dataset.impactCount=snapshot.impact_count;
    $('battleMessage').textContent=entering?'正在入场':snapshot.phase==='victory'?'战斗胜利':snapshot.phase==='defeat'?'队伍已经倒下':snapshot.phase==='escaped'?'已经逃离战斗':snapshot.phase==='interrupted'?snapshot.error:snapshot.phase==='action'?'正在行动':snapshot.phase==='command'?'选择行动':'行动槽充能中';
    current().battleMenu?.update(snapshot);
    if(snapshot.phase==='escaped'){
      const frame=current(),battle=frame.battle;
      queueMicrotask(actions.guarded(()=>{
        if(current()===frame&&current().battle===battle)return returnFromBattle();
      }));
    }else if(current().scriptedBattleSession){
      if(snapshot.phase==='defeat'&&!current().scriptedBattleSession.returnPending)queueMicrotask(actions.guarded(returnFromBattle));
    }else if(!current().skillTestSession&&snapshot.phase==='defeat'&&!current().battleSampleMode)queueMicrotask(actions.guarded(returnFromBattle));
  }
  let deferredBattleUpdate=null,batchingBattleUpdates=false;
  function queueBattleUpdate(snapshot){
    if(batchingBattleUpdates){deferredBattleUpdate={battle:current().battle,snapshot};return;}
    updateBattle(snapshot);
  }
  function flushDeferredBattleUpdate(snapshot=null){
    if(!batchingBattleUpdates)return;
    batchingBattleUpdates=false;
    const pending=deferredBattleUpdate;deferredBattleUpdate=null;
    if(pending&&current().battle===pending.battle)updateBattle(snapshot??pending.snapshot);
  }
  function resetDeferredBattleUpdate(){
    batchingBattleUpdates=false;deferredBattleUpdate=null;
  }
  function battleKey(key,repeat=false){if(current().battleEntryPending||host.phase==='battle-entry')return true;return current().battleMenu?.key(key,repeat)??false;}
  function battleKeyUp(key){current().battleMenu?.keyup(key);}
  function updateBattleFrame(now,elapsed=null){
    if(current().battleEntryPending||current().battlePresentationError)return;
    try{
      now=current().battleView?.resourceTime?.()??now;
      if(elapsed===0)return {snapshot:current().battle?.presentationSnapshot(),now};
      // Both fixed steps of a 2x frame still advance the simulation. Defer
      // their notifications and sync the DOM/menu once at render time.
      batchingBattleUpdates=true;
      const waiting=current().battleResourceWaits?.size;
      if(!waiting)current().battle?.advanceClock(now);
      const snapshot=current().battle?.presentationSnapshot();
      if(!waiting&&!current().battleResourceWaits?.size)advanceBattlePresentation(now,snapshot);
      return {snapshot:current().battle?.presentationSnapshot()??snapshot,now};
    }catch(error){failBattleFrame(error);}
  }
  let lastLifecycleJson=null,lastRenderAt=0,lastPerfLogAt=0,gpuRendererLogged=false,frameUploadMs=0,frameUploadCount=0,frameUploadUrgent=false;
  function detectGpuRenderer(){
    const gl=host.engine?.game?.renderer?.gl;
    if(!gl)return 'no-webgl';
    try{
      const ext=gl.getExtension('WEBGL_debug_renderer_info');
      return ext?String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)):String(gl.getParameter(gl.RENDERER));
    }catch{return 'unknown';}
  }
  let cpuPolicySurface=null;
  function ensureCpuReleasePolicy(){
    const surface=host.engine?.battle?.surface;
    if(!surface||surface===cpuPolicySurface||!surface.textures?.setCpuReleasePolicy)return;
    cpuPolicySurface=surface;
    surface.textures.setCpuReleasePolicy({
      canRelease:bitmap=>battleResources.canReleaseCpu(bitmap),
      onReleased:bitmap=>battleResources.markCpuReleased(bitmap),
      onTextureRemoved:bitmap=>battleResources.dropReleasedBitmap(bitmap),
    });
  }
  function attachPerfSampler(){
    ensureCpuReleasePolicy();
    const surface=host.engine?.battle?.surface;
    if(!surface||surface.onUploadSample)return;
    surface.onUploadSample=sample=>{
      frameUploadMs+=sample.elapsed;frameUploadCount++;
      if(sample.urgent)frameUploadUrgent=true;
    };
  }
  function renderBattleFrame(frame){
    if(!frame){flushDeferredBattleUpdate();return;}
    try{
      const started=performance.now(),gapMs=lastRenderAt?started-lastRenderAt:0;
      lastRenderAt=started;
      attachPerfSampler();
      flushDeferredBattleUpdate(frame.snapshot);
      const surface=host.engine?.battle?.surface;
      const removedBefore=surface?.textures?.stats?.removed??0;
      current().battleView?.draw(frame.snapshot,frame.now);
      const afterView=performance.now();
      drawBattleInterface(frame.now);
      const finished=performance.now();
      const renderMs=finished-started,uploadMs=frameUploadMs,uploadCount=frameUploadCount,uploadUrgent=frameUploadUrgent;
      frameUploadMs=0;frameUploadCount=0;frameUploadUrgent=false;
      if((gapMs>28&&gapMs<2000)||renderMs>12||uploadMs>6){
        if(finished-lastPerfLogAt>=250){
          lastPerfLogAt=finished;
          if(!gpuRendererLogged){gpuRendererLogged=true;console.info('[BattlePerf] GPU:',detectGpuRenderer());}
          const tex=surface?.textures?.snapshot?.();
          const res=battleResources.snapshot();
          console.warn('[BattlePerf]',{
            stage:current().battleMenu?.stage??'none',
            gap_ms:+gapMs.toFixed(1),
            render_ms:+renderMs.toFixed(1),
            view_ms:+(afterView-started).toFixed(1),
            hud_end_ms:+(finished-afterView).toFixed(1),
            upload_ms:+uploadMs.toFixed(1),
            upload_slices:uploadCount,
            upload_urgent:uploadUrgent,
            evicted_tex:(surface?.textures?.stats?.removed??0)-removedBefore,
            vram_mb:tex?+(tex.bytes/1048576).toFixed(0):0,
            cpu_mb:+(res.cpu_decoded_bytes/1048576).toFixed(0),
            decoded_mb:+(res.decoded_bytes/1048576).toFixed(0),
            sync_uploads:tex?.sync_uploads??0,
            cpu_released:tex?.cpu_released??0,
            page_decodes:res.page_decodes,
            decode_ms:+res.decode_ms.toFixed(0),
            verify_ms:+res.verify_ms.toFixed(0),
          });
        }
      }
    }catch(error){failBattleFrame(error);}
  }
  function failBattleFrame(error){
    resetDeferredBattleUpdate();
    current().battlePresentationError=error.message;current().battleView?.stop(error.message);
    current().battle?.interrupt(error);actions.status(error.message,true);
  }
  function advanceBattlePresentation(now,snapshot=current().battle?.presentationSnapshot()){
    const battle=current().battle;
    current().battleView?.advance(snapshot,now);
    const completed=current().battleView?.drainLifecycleCompleted()??[];
    if(completed.length&&current().battle===battle){
      for(const event of completed)battle.ackLifecycle(event);
    }
  }
  function drawBattleInterface(now){if(current().battleMenu){current().battleMenu.draw(now,current().battleView?.actorPositions());current().battleMenu.paintTo(host.engine?.battle.surface.canvas);
    const lifecycleJson=JSON.stringify(current().battleView?.lifecycleSnapshot());
    if(lifecycleJson!==lastLifecycleJson){lastLifecycleJson=lifecycleJson;$('battleCommands').dataset.lifecycle=lifecycleJson;}
  }host.engine?.battle.surface.endFrame();}
  function pruneViews(activeView){
    const frame=current(),held=new Set([activeView,frame.battleView,
      frame.scriptedBattleSession?.previous?.battleView,frame.skillTestSession?.previous?.battleView]);
    for(const [key,view]of sessions.views){
      if(sessions.views.size<=4)break;
      if(held.has(view))continue;
      view.destroy();sessions.views.delete(key);
    }
  }
  function createView({newParty,stagePath=null,lifecycle}){
    return new BattleView({canvas:host.engine?.battle.surface.canvas,skillCheckMs:10,
      metadataPath:newParty?'/'+host.catalog.party_battle_view:stagePath?'/'+host.catalog.forest_battle_view:'/data/battle_view.json',
      itemMetadataPath:newParty?'/data/item_presentation.json':null,stageMetadataPath:stagePath,lifecycleMetadataPath:lifecycle?'/data/battle_lifecycle.json':null,statusMetadataPath:'/data/battle_status_view.json'});
  }
  function warmBattleShared(){
    void warmHdAnimationManifest();
    void warmHdImageManifest();
    if(sharedWarm)return sharedWarm.ready;
    const signal=new AbortController(),scope=battleResources.createScope('battle-hud-warm');
    const warm=sharedWarm={signal,scope,ready:null};
    const hud=battleResources.manifest('data/battle_ui.json').then(async manifest=>{
      const corePaths=await battleResources.pathsWithinBudget(battleCoreHudPaths(manifest),warmHudBudget);
      await waitIfBgWarmPaused(signal.signal);
      const coreImages=await scope.preparePaths(corePaths,{upgradeStatic:true,staticImages:hudStaticCache(),concurrency:4,isCurrent:()=>!signal.signal.aborted});
      await prepareEntryImages(coreImages,signal.signal,{textureBudget:warmTextureBudget(),priority:'background',maxPerFrame:1});
      const coreSet=new Set(corePaths);
      const rest=(await battleResources.pathsWithinBudget(battleHudPaths(manifest),warmHudBudget)).filter(p=>!coreSet.has(p));
      for(let i=0;i<rest.length;i+=24){
        await waitIfBgWarmPaused(signal.signal);
        const chunk=await scope.preparePaths(rest.slice(i,i+24),{upgradeStatic:true,staticImages:hudStaticCache(),concurrency:2,isCurrent:()=>!signal.signal.aborted});
        await prepareEntryImages(chunk,signal.signal,{textureBudget:warmTextureBudget(),priority:'background',maxPerFrame:1});
      }
    });
    warm.ready=hud.finally(()=>scope.release()).catch(error=>{
      signal.abort(error);
      if(sharedWarm===warm){sharedWarm=null;actions.log({type:'battle-resource-prefetch-failed',error:error.message});}
    });
    return warm.ready;
  }
  function releaseBattleWarm(){
    lookahead?.controller?.abort();lookahead?.scope?.release();lookahead=null;
    sharedWarm?.signal.abort();sharedWarm?.scope.release();sharedWarm=null;
  }
  function applyGiantBossBudget(enabled){
    giantAtlasExpanded=Boolean(enabled);
    // Giant bosses use 2K sheets even in original art. The baseline 640 MiB
    // atlas only fits the idle battle; a multi-part combo pushes the working
    // set past it, evicting still-needed pages that drawImage must then
    // re-upload synchronously. The decoded-pixel budget needs the same room.
    battleResources.budgetBytes=enabled?3072*1024*1024:defaultResourceBudget;
    host.engine?.battle?.surface?.setAtlasBudgetOverride?.(enabled?2688*1024*1024:null);
    if(enabled)partyWheelWarm?.warm?.setBudget?.(1024*1024*1024);
  }
  function syncWarmRetainer(){
    host.engine?.battle?.surface?.setWarmRetainer?.(bitmap=>{
      if(scriptedBattleWarm?.enemy?.hasBitmap?.(bitmap)||partyWheelWarm?.warm.hasBitmap(bitmap))return 2;
      if(fieldEnemyWarm?.warm.hasBitmap(bitmap))return 1;
      return 0;
    });
  }
  function trimBattleCache({keepLookahead=false}={}){
    const previous=lookahead?.stage?{key:lookahead.key,stage:lookahead.stage,roles:lookahead.roles}:null;
    releaseBattleWarm();
    if(keepLookahead&&previous)lookahead={...previous,ready:Promise.resolve()};
    if(!scriptedBattleWarm)applyGiantBossBudget(false);
    battleResources.prune();
    host.engine?.battle?.surface?.clearFrame?.(warmTextureBudget(),bitmap=>
      Boolean(partyWheelWarm?.warm.hasBitmap(bitmap)||fieldEnemyWarm?.warm.hasBitmap(bitmap)));
  }
  function startEnemyWarm(label,partyIds,enemyIds,budget,priority,{after,signal}={}){
    const field=label==='field-enemy';
    const upload=field
      ?(images,uploadSignal)=>prepareEntryImages(images,uploadSignal,{textureBudget:warmTextureBudget(),priority:'background',maxPerFrame:1,releaseCpu:true})
      :(images,uploadSignal)=>prepareEntryImages(images,uploadSignal,{priority:'enemy',maxPerFrame:2,sliceHeight:512,releaseCpu:true});
    const warm=createEnemyWarm({pool:battleResources,label,budget,upload,batchSize:field?1:2,reserveEntry:label==='scripted-enemy',
      reserveHeadroom:field?fieldEnemyBudget:0,waitIfPaused:field?waitIfBgWarmPaused:null,
      onReady:stats=>actions.log({type:'battle-enemy-prefetch-ready',owner:label,...stats,cpu_decoded_bytes:battleResources.snapshot().cpu_decoded_bytes,gpu_textures:host.engine?.battle?.surface?.textures?.snapshot?.()??null}),
      onError:error=>actions.log({type:'battle-resource-prefetch-failed',owner:label,error:error.message})});
    const input=Promise.resolve(after).then(()=>{
      signal?.throwIfAborted();
      return actions.readConfiguredData({shared:true});
    }).then(({ai})=>{
      signal?.throwIfAborted();
      const view=sharedView??=createView({newParty:true,lifecycle:true});
      return view.enemyWarmPaths(partyIds,enemyIds,ai,priority);
    });
    void warm.prepare(input);
    return warm;
  }
  function releasePartyWheelWarm(){
    partyWheelWarm?.warm.release();partyWheelWarm=null;
    syncWarmRetainer();
  }
  function warmPartyWheel({world=host.world}={}){
    const value=world?.value;
    if(!value?.party?.length||!host.partyCombat||!host.partySkills)return null;
    const partyIds=value.party.map(role=>role.id);
    const bindingSource=effectiveBattleSkillRoles(host.partySkills,value);
    const slotsByRole=partyIds.map(id=>[id,techniqueSlots(value,bindingSource,id)]);
    const assetKey=JSON.stringify([hdImagesEnabled(),partyIds,slotsByRole,value.technique_combinations??null]);
    const wheelBudget=giantAtlasExpanded?1024*1024*1024:partyWheelBudget;
    // Budget expansion only raises the warm ceiling; never tear down and
    // synchronously re-run createPartySample for the same party build.
    if(partyWheelWarm?.assetKey===assetKey){
      partyWheelWarm.warm.setBudget?.(wheelBudget);
      return partyWheelWarm.warm;
    }
    partyWheelWarm?.warm.release({evict:true});partyWheelWarm=null;
    const upload=(images,uploadSignal)=>prepareEntryImages(images,uploadSignal,{textureBudget:warmTextureBudget(),priority:'party',maxPerFrame:3,sliceHeight:512,releaseCpu:true});
    const warm=createEnemyWarm({pool:battleResources,label:'party-wheel',budget:wheelBudget,upload,batchSize:1,reserveHeadroom:fieldEnemyBudget,
      waitIfPaused:waitIfBgWarmPaused,
      onReady:stats=>actions.log({type:'battle-party-wheel-prefetch-ready',owner:'party-wheel',...stats,cpu_decoded_bytes:battleResources.snapshot().cpu_decoded_bytes,gpu_textures:host.engine?.battle?.surface?.textures?.snapshot?.()??null}),
      onError:error=>actions.log({type:'battle-resource-prefetch-failed',owner:'party-wheel',error:error.message})});
    partyWheelWarm={key:assetKey,assetKey,warm};
    syncWarmRetainer();
    const input=(async()=>{
      await waitForEntryFrame();
      if(partyWheelWarm?.warm!==warm)return {base:new Set(),commands:[]};
      const configured=await actions.readConfiguredData({shared:true});
      if(partyWheelWarm?.warm!==warm)return {base:new Set(),commands:[]};
      const sample=createPartySample(value,host.partyCombat,host.partySkills,configured,configured.items,host.menu.nameCharset);
      // Sort party actors by base speed descending so fastest actors (e.g. Wadi) warm first.
      const orderedActors=[...sample.actors].sort((a,b)=>(b.raw_by_address?.['0x0524a729']??0)-(a.raw_by_address?.['0x0524a729']??0));
      const slotMap=new Map(slotsByRole);
      const commands=[],seen=new Set();
      for(const actor of orderedActors){
        const actorSkills=Object.values(sample.skills).filter(skill=>skill.actor_id===actor.id);
        let added=0;
        for(const slot of slotMap.get(actor.id)??[]){
          let skill=null;
          if(slot.type===0)skill=actorSkills.find(row=>row.original_skill_index===slot.index_one_based-1);
          else if(slot.type===1)skill=sample.skills[battleTechniqueId(actor.id,slot.index_one_based)];
          if(!skill)continue;
          const cmdKey=`${actor.id}:${skill.id}`;
          if(seen.has(cmdKey))continue;
          seen.add(cmdKey);commands.push({actor_id:actor.id,skill_id:skill.id});added++;
        }
        if(!added){
          for(const skillId of (sample.source.player_command_order?.[actor.id]??[]).slice(0,2)){
            const cmdKey=`${actor.id}:${skillId}`;
            if(sample.skills[skillId]&&!seen.has(cmdKey)){seen.add(cmdKey);commands.push({actor_id:actor.id,skill_id:skillId});}
          }
        }
      }
      const view=sharedView??=createView({newParty:true,lifecycle:true});
      host.audio?.warmBattleClips?.({roleIds:partyIds,skills:commands.map(c=>sample.skills[c.skill_id]).filter(Boolean)});
      return view.partyWheelWarmPaths(sample.actors,sample.skills,commands);
    })();
    void warm.prepare(input);
    return warm;
  }
  const scriptedWarmKey=group=>JSON.stringify([group.map_id,group.source?.record_id,group.stage,group.members.map(member=>member.id)]);
  function warmScriptedBattle({group,party,signal,prefetch=true,deferEnemy=false,deferParty=false}){
    if(signal?.aborted)return null;
    const key=scriptedWarmKey(group),partyIds=party.map(role=>role.id);
    const roster=JSON.stringify([...partyIds].sort());
    const previous=scriptedBattleWarm;
    const sameBattle=previous?.key===key&&previous.signal===signal;
    if(sameBattle&&(!prefetch||previous.roster===roster))return previous;
    const resources=sameBattle?previous.resources:{staticImages:hudStaticCache(),preparedImages:new Map()};
    previous?.release();

    const controller=new AbortController(),workSignal=controller.signal;
    const entry=battleResources.createScope('scripted-battle-entry');
    const hud=battleResources.createScope('scripted-battle-hud');
    const owner=scriptedBattleWarm={key,roster,signal,resources,startedAt:prefetch?performance.now():null,entryReady:false};
    owner.release=()=>{
      if(scriptedBattleWarm===owner){
        scriptedBattleWarm=null;
        applyGiantBossBudget(false);
      }
      signal?.removeEventListener('abort',owner.release);
      controller.abort();
      entry.release();hud.release();owner.enemy?.release();
      syncWarmRetainer();
    };
    signal?.addEventListener('abort',owner.release,{once:true});
    const enemyIds=[...new Set(group.members.map(member=>member.id))];
    applyGiantBossBudget(enemyIds.some(id=>GIANT_BOSS_IDS.has(id)));
    const priority=group.map_id==='M01050'&&group.source?.record_id===103
      ?['031A1_skill_23','031B2_skill_30','031B2_skill_24','031A1_skill_24','031B2_skill_23']:[];
    const ready=prefetch?(async()=>{
      await waitForEntryFrame(workSignal);
      workSignal.throwIfAborted();
      const view=sharedView??=createView({newParty:true,lifecycle:true});
      const stagePath='/'+battleStage(group.stage).path;
      const prepare=async (paths,scope,budget)=>{
        const selected=await battleResources.pathsWithinBudget(await paths,budget);
        workSignal.throwIfAborted();
        const images=await scope.preparePaths(selected,{staticImages:resources.staticImages});
        for(const [path,image] of images)resources.preparedImages.set('/'+path.replace(/^\/+/,''),image);
        return images;
      };
      const [entryImages,hudImages]=await Promise.all([
        prepare(view.entryPaths([...partyIds,...enemyIds],stagePath),entry,scriptedEntryBudget()),
        prepare(battleResources.manifest('data/battle_ui.json').then(battleHudPaths),hud,warmHudBudget),
        battleResources.manifest('data/battle_result.json'),
      ]);
      await prepareEntryImages(entryImages,workSignal,{textureBudget:warmTextureBudget(),priority:'entry',maxPerFrame:2});
      await prepareEntryImages(hudImages,workSignal,{textureBudget:warmTextureBudget(),priority:'entry',maxPerFrame:2});
      owner.entryReady=true;
    })().catch(error=>{
      entry.release();hud.release();
      if(!workSignal.aborted)actions.log({type:'battle-resource-prefetch-failed',owner:'scripted-entry',error:error.message});
    }):null;
    owner.enemy=null;
    owner.startEnemy=({after=null}={})=>{
      if(owner.enemy||workSignal.aborted)return owner.enemy;
      const gate=ready&&after?Promise.all([ready,after]):(after??ready);
      const enemyBudget=giantAtlasExpanded?1280*1024*1024:scriptedEnemyBudget;
      owner.enemy=startEnemyWarm('scripted-enemy',partyIds,enemyIds,enemyBudget,priority,{after:gate,signal:workSignal});
      syncWarmRetainer();
      return owner.enemy;
    };
    if(!deferEnemy)owner.startEnemy();
    syncWarmRetainer();
    if(!deferParty)void warmPartyWheel();
    return owner;
  }
  function releaseFieldEnemyWarm(){
    fieldEnemyWarm?.warm.release();fieldEnemyWarm=null;
    releasePartyWheelWarm();
  }
  function warmBattleEntry({pool=null,poolId=null,testing=false}={}){
    const targetWorld=testing?host.menu.world():host.world;
    void warmBattleShared();
    void warmPartyWheel({world:targetWorld});
    const roles=targetWorld.value.party.map(role=>role.id);
    const enemies=[...new Set(pool?.members.map(member=>member.id))];
    const key=JSON.stringify([testing,pool?.stage,roles,enemies]);
    if(!testing){
      if(!pool){fieldEnemyWarm?.warm.release();fieldEnemyWarm=null;syncWarmRetainer();}
      else if(fieldEnemyWarm?.key===key&&fieldEnemyWarm.world===host.world){
        // Separate maps can load identical encounter assets from separate native pools.
        fieldEnemyWarm.poolId=poolId;
      }else{
        fieldEnemyWarm?.warm.release();fieldEnemyWarm=null;
        fieldEnemyWarm={key,poolId,world:host.world,warm:startEnemyWarm('field-enemy',roles,enemies.slice(0,6),fieldEnemyBudget)};
        syncWarmRetainer();
      }
    }
    if(lookahead?.key===key)return lookahead.ready;
    lookahead?.controller?.abort();lookahead?.scope?.release();lookahead=null;
    if(!testing&&!pool)return;
    const controller=new AbortController(),scope=battleResources.createScope('battle-entry-warm');
    const signal=controller.signal,warm=lookahead={key,controller,scope,ready:null,stage:null,roles:null};
    warm.ready=(async()=>{
      await waitForEntryFrame(signal);
      const hud=warmBattleShared();
      const rules=testing?await rulesForTest():null;
      const stagePath=rules?.stage.path??'/'+battleStage(pool.stage).path;
      const enemyIds=rules?.enemy_resources??(enemies.length<=4?enemies:[]);
      warm.stage=stagePath;warm.roles=[...new Set([...roles,...enemyIds])];
      const view=sharedView??=createView({newParty:true,lifecycle:true});
      const paths=await view.entryPaths(warm.roles,stagePath);
      signal.throwIfAborted();
      const pageBudget=warmPageBudget-warmHudBudget;
      const selected=await battleResources.pathsWithinBudget(paths,pageBudget);
      signal.throwIfAborted();
      const images=await scope.preparePaths(selected,{upgradeStatic:false});
      await hud;
      await prepareEntryImages(images,signal,{textureBudget:warmTextureBudget(),priority:'background'});
    })().finally(()=>scope.release()).catch(error=>{
      if(lookahead===warm){lookahead=null;actions.log({type:'battle-resource-prefetch-failed',error:error.message});}
    });
    return warm.ready;
  }
  async function prepareView({mode,newParty,stagePath=null,lifecycle=false,fastOpening=false,actors,skills,inventory,onProgress,signal,prefetchedResources}){
    signal?.throwIfAborted();
    mode=`${mode}:${stagePath??''}`;
    if(!sessions.views.has(mode))sessions.views.set(mode,createView({newParty,stagePath,lifecycle}));
    const view=sessions.views.get(mode);sessions.views.delete(mode);sessions.views.set(mode,view);
    view.onResourcesPrepared=prepareEntryImages;
    view.onPageReady=(bitmap,uploadSignal,options)=>prepareBitmap(bitmap,uploadSignal,options);
    view.areResourcesUploaded=images=>host.engine?.battle.surface.imagesPrepared?.(images)??true;
    view.pinResources=images=>host.engine?.battle.surface.pinImages?.(images)??(()=>{});
    view.preloadedEnemyImage=null;
    view.preloadedPartyImage=path=>partyWheelWarm?.warm.image(path)??null;
    syncWarmRetainer();
    view.onResourceError=error=>actions.log({type:'battle-resource-prefetch-failed',error:error.message});
    const cancel=()=>view.cancelPreparation?.('战斗准备已取消');signal?.throwIfAborted();signal?.addEventListener('abort',cancel,{once:true});
    try{
      const actualRoles=actors.map(actor=>actor.resource_id??actor.id);
      const definitionRoles=!prefetchedResources&&lookahead?.stage===stagePath&&actualRoles.every(id=>lookahead.roles?.includes(id))
        ?lookahead.roles:actualRoles;
      await view.prepare({actors,skills,inventory,staged:true,fastOpening,onProgress,definitionRoles,prefetchedResources});
      if(view.meta?.roles?.some(role=>role.frame_width>=1000))applyGiantBossBudget(true);
      // The first draw uploads the pages it uses. Offscreen poses and effects
      // stay decoded until needed, or are uploaded by exploration lookahead.
      signal?.throwIfAborted();return view;
    }finally{signal?.removeEventListener('abort',cancel);pruneViews(view);}
  }
  function waitForEntryFrame(signal){
    const clock=host.engine?.clock;
    return clock&&new Promise((resolve,reject)=>clock.requestFrame(resolve,{signal,onCancel:reject}));
  }
  async function prepareEntryImages(images,signal,options={}){
    ensureCpuReleasePolicy();
    const surface=host.engine?.battle?.surface;
    if(surface?.prepareEntryImages)await surface.prepareEntryImages(images,{signal,clock:host.engine.clock,...options});
    else surface?.prepareImages?.(images);
    signal?.throwIfAborted();
  }
  function prepareBitmap(bitmap,signal,options={}){
    ensureCpuReleasePolicy();
    const surface=host.engine?.battle?.surface;
    if(surface?.prepareBitmap)return surface.prepareBitmap(bitmap,{signal,clock:host.engine.clock,...options});
    return Promise.resolve(false);
  }
  function createCombat(world,newParty,view){
    let battle,waits=0,waitStarted=0,waitTotal=0;
    const log=event=>{
      if(current().battle!==battle||!battle.state)return;
      if(host.lastBattle?.battle!==battle.state){
        if(battle.state?.phase==='closed')return;
        // Cached views can still reference an older controller. Drop its
        // detailed history as well as the old event log when a new fight starts.
        if(host.lastBattle?.battle?.history)host.lastBattle.battle.history.length=0;
        host.lastBattle={result:null,battle:battle.state};host.clearBattleLog();
      }
      actions.log(event);
    };
    const clockTime=()=>host.engine?.battle.clock.time??performance.now();
    const now=()=>(waits?waitStarted:clockTime())-waitTotal;
    const withResources=async(work,wait=true)=>{
      const reason=Symbol('battle-resources'),generation=view.generation,started=performance.now(),resourceWaits=current().battleResourceWaits;
      if(wait){if(!waits++)waitStarted=clockTime();resourceWaits.add(reason);}
      const signal=view.resourceController?.signal;
      try{const result=await playbackTask(work(),signal);if(current().battle!==battle||view.destroyed||view.generation!==generation){result?.release?.();throw new Error('战斗资源会话已失效');}if(wait)log({type:'battle-resource-wait-complete',elapsed_ms:performance.now()-started,cache:battleResources.snapshot()});return result;}
      finally{if(wait){if(!--waits)waitTotal+=clockTime()-waitStarted;resourceWaits.delete(reason);}}
    };
    view.withResources=withResources;view.resourceTime=now;
    const play=async(method,result,options)=>{
      let lease;
      try{
        if(view.prepareAction)lease=await withResources(()=>view.prepareAction(result),!view.actionResourcesReady(result));
        const owner=fieldEnemyWarm;
        if(lease&&current().battleNatural&&owner&&battle.actor(result.actor_id)?.side==='enemy'){
          owner.warm.remember(lease.images);
        }
        const playback=view[method](result,options);
        if(view.run)view.run.resourceLease=lease;else lease?.release();
        return await playback;
      }catch(error){lease?.release();throw error;}
    };
    const actionSound=(result,step)=>host.audio?.playAction({...step,sound_inhibited:step.sound_inhibited??Boolean(battle.actor(step.actor_id).immune_raw)},`${result.action_id}:${step.channel_id}:${step.plan_record_index}:${step.logical_frame}`);
    const effectSound=(result,step)=>host.audio?.playEffect(step.asset_id,`${result.action_id}:${step.channel_id}:${step.effect_index}`,step.logical_frame);
    const present=method=>async(result,options)=>{const played=await play(method,result,{...options,onFrame:step=>actionSound(result,step),onEffectFrame:step=>effectSound(result,step)});log({type:'battle-presentation',action_id:result.action_id,actor_id:result.actor_id,skill_id:result.skill_id,observations:played.observations});return played;};
    battle=new BattleController({world,resolveAction,applyDamage:applyNativeDamage,playAction:present('playAction'),playSequence:present('playSequence'),
      now,playTime:()=>actions.currentPlayTime(),
      onPeriodicFeedback:(targetId,feedback,at)=>{
        if(current().battle===battle)view.showBattleFeedback(targetId,feedback,at);
      },
      resourcesForWorld:newParty?partyResourcesForWorld:resourcesForWorld,consumeResources:newParty?consumePartyMp:consumeBattleMp,
      notify:snapshot=>{if(current().battle===battle)queueBattleUpdate(snapshot);},log,itemData:newParty?current().itemData:null,
      playItem:async(event,hooks)=>{actions.status(`${event.name} → ${battle.actor(event.target_id).name}`);const played=await play('playItem',event,{...hooks,onFrame:step=>actionSound(event,step),onEffectFrame:step=>effectSound(event,step)});log({type:'battle-item-presentation',action_id:event.action_id,item_id:event.item_id,observations:played.observations});}});
    view.nativeControl=battle;
    view.nativeControlIsCurrent=()=>current().battle===battle;
    view.onLifecycleFrame=step=>{if(current().battle===battle)actionSound({action_id:`${step.battle_id}:${step.lifecycle_token}`},{...step,channel_id:'lifecycle'});};
    view.onVictoryFrame=step=>{if(current().battle===battle)actionSound({action_id:step.battle_id},{...step,channel_id:`victory:${step.actor_id}:${step.cycle}`});};
    return battle;
  }
  async function prepareHud(newParty,{showResultReport=true,coreOnly=false,partyIds=null,wheelSlots=null,onProgress,world=host.world,battle=current().battle,owner=null,signal,prefetchedResources}={}){
    const frame=current();
    const check=()=>{signal?.throwIfAborted();if(current()!==frame||owner&&!sessions.owns(owner))throw new Error('战斗界面会话已失效');};
    if(!owner)current().battleMenu?.dispose();
    const [uiManifest,resultManifest]=await playbackTask(Promise.all([battleResources.manifest('data/battle_ui.json'),showResultReport?battleResources.manifest('data/battle_result.json'):null]),signal);check();
    const bindingSource=newParty?effectiveBattleSkillRoles(host.partySkills,world.value):null;
    // Bindings and names stay fixed for this battle. Building them per draw
    // repeatedly cloned the combination table and dominated action frames.
    const bindingsCache=new Map();
    const bindingsFor=id=>{
      let rows=bindingsCache.get(id);
      if(!rows){
        rows=techniqueSlots(world.value,bindingSource,id).map(slot=>({...slot,name:slot.type===1?battle.skills[battleTechniqueId(id,slot.index_one_based)]?.name:techniqueSlotName(bindingSource,id,slot)}));
        bindingsCache.set(id,rows);
      }
      return rows;
    };
    const hud=$('battleHud'),root=owner?hud.ownerDocument.createElement('div'):hud,view=current().battleView;
    const menu=new BattleMenuView({root,manifest:uiManifest,battle,gpu:Boolean(host.engine?.battle.surface),autoReturnOnDefeat:Boolean(owner)||!current().skillTestSession&&!current().battleSampleMode,
      getCursorHeight:id=>view.actorCursorHeight(id),
      getSettings:()=>host.menu.settings(),getBindings:newParty?bindingsFor:null,
      playCue:(...args)=>host.audio?.playCue(...args),onReturn:actions.guarded(returnFromBattle),onStage:stage=>{if(current().battle===battle)battle.setCommandStage?.(stage);},textRenderer:host.menu.textRenderer,memory:current().battleCursorMemory,resultManifest,onResultEvent:actions.log,
      now:view.resourceTime??(()=>host.engine?.battle.clock.time??performance.now()),deferResult:true,
      prepareResources:work=>view.withResources(work,false),onResourcesPrepared:()=>{},
      prefetchCommand:command=>{void view.prefetchCommand?.(command);},
      onResourceError:error=>{if(current().battle===battle){battle.interrupt(error);actions.status(error.message,true);}}});
    if(owner)owner.menu=menu;else current().battleMenu=menu;
    try{
      const hudPrefetch=prefetchedResources?{...prefetchedResources,staticImages:prefetchedResources.staticImages??hudStaticCache()}:{staticImages:hudStaticCache()};
      const resolvedPartyIds=partyIds??world?.value?.party?.map(role=>role.id)??null;
      const resolvedSlots=wheelSlots??(newParty&&resolvedPartyIds?resolvedPartyIds.flatMap(id=>techniqueSlots(world.value,bindingSource,id)):null);
      await playbackTask(menu.prepare({onProgress,prefetchedResources:hudPrefetch,coreOnly,partyIds:resolvedPartyIds,wheelSlots:resolvedSlots}),signal);check();
      menu.onResourcesPrepared=(images,options)=>view.onResourcesPrepared(images,view.resourceController?.signal,{priority:'entry',maxPerFrame:2,...options});
      if(owner){
        owner.hudChildren=[...hud.childNodes];owner.hudDataset={...hud.dataset};hud.replaceChildren(...root.childNodes);menu.root=hud;
        menu.resizeObserver.unobserve?.(root);menu.resizeObserver.observe(hud);menu.fit();current().battleMenu=menu;
      }
      return menu;
    }catch(error){disposeMenu(menu);throw error;}
  }
  function showBattle(){
    host.presentation.show({scripted: Boolean(current().scriptedBattleSession)});
    current().battleMenu.fit();
  }
  async function prepareBattleResources(mode,work){
    const started=performance.now();
    // Battle preparation never exposes the generic map loading artwork.
    const stages={};
    const measure=async(name,prepare)=>{
      const begin=performance.now();
      try{return await prepare();}
      finally{stages[name]=(stages[name]??0)+performance.now()-begin;}
    };
    const result=await work(()=>{},measure);
    actions.log({type:'battle-resources-ready',mode,elapsed_ms:performance.now()-started,stages_ms:stages,cache:battleResources.snapshot()});
    return result;
  }
  async function revealBattle(before,start,transitionOptions={},isCurrent=()=>true){
    current().battleEntryPending=true;
    setBackgroundWarmPaused(true);
    try{
      const paintBattle=async signal=>{
        signal?.throwIfAborted();if(!isCurrent())throw new Error('剧情战斗入场会话已失效');
        await start(signal);signal?.throwIfAborted();
        if(!isCurrent())throw new Error('剧情战斗入场会话已失效');
        const previewStarted=performance.now();
        const snapshot=current().battle.presentationSnapshot(),now=current().battleView.resourceTime?.()??0;
        const previewPages=current().battleView?.entryPreviewPages?.(snapshot)??new Set();
        const menuPages=new Set();
        const menuImages=current().battleMenu?.images;
        if(menuImages)for(const img of menuImages.values()){
          if(img?.packed)for(const r of img.regions){const e=img.pool?.pages?.get(r[4]);if(e?.bitmap)menuPages.add(e.bitmap);}
          else if(img)menuPages.add(img);
        }
        const uploadTasks=[];
        if(previewPages.size)uploadTasks.push(prepareEntryImages(previewPages,signal,{priority:'entry',maxPerFrame:4,sliceHeight:512}));
        if(menuPages.size)uploadTasks.push(prepareEntryImages(menuPages,signal,{priority:'entry',maxPerFrame:32,sliceHeight:512}));
        if(uploadTasks.length)await Promise.all(uploadTasks);
        signal?.throwIfAborted();if(!isCurrent())throw new Error('剧情战斗入场会话已失效');
        showBattle();
        current().battleView.draw(snapshot,now,{entryPreview:true});
        current().battleMenu.draw(now,current().battleView.actorPositions());current().battleMenu.paintTo(host.engine?.battle.surface.canvas);
        host.engine?.battle.surface.endFrame();
        actions.log({type:'battle-entry-preview-painted',pages:previewPages.size,hud_pages:menuPages.size,elapsed_ms:performance.now()-previewStarted});
        // Start Stage 1 (selected entry animation frames + idle) immediately so
        // it streams across the remaining ~500-600ms of the 1s transition!
        const stream=current().battleView?.startEntryStream?.(snapshot);
        if(stream){
          const streamStarted=performance.now();
          void stream.then(()=>{
            if(isCurrent())actions.log({type:'battle-entry-stream-ready',elapsed_ms:Math.round(performance.now()-streamStarted)});
          });
        }
        return captureTransition('battle');
      };
      if(host.battleTransition&&before)await host.battleTransition.run(before,paintBattle,transitionOptions);
      else{
        transitionOptions.signal?.throwIfAborted();
        if(!isCurrent())throw new Error('战斗入场会话已失效');
        transitionOptions.onCovered?.();
        await start(transitionOptions.signal);
        if(isCurrent()){
          showBattle();
          void current().battleView?.startEntryStream?.(current().battle.presentationSnapshot());
        }
      }
    }finally{
      setBackgroundWarmPaused(false);
      if(isCurrent())current().battleEntryPending=false;
    }
    if(isCurrent())updateBattle(current().battle.presentationSnapshot());
  }
  // Field encounters and technique tests share resource preparation, transition,
  // HUD creation and entry. Only sample rules and the owning world differ.
  async function enterBattle({before,startedAt,group=null,encounterState=null,sampleMode=false,testSession=null}){
    const frame=current(),testing=Boolean(testSession),mapWorld=host.world;
    const sourceWorld=testSession?.menuWorld??mapWorld,revision=sourceWorld.value.revision;
    const isCurrent=()=>current()===frame&&host.world===mapWorld&&(!testing||current().skillTestSession===testSession);
    current().battlePresentationError=null;host.setPhase('battle-loading');
    await revealBattle(before,async signal=>{
      let sample,rules,world=sourceWorld;
      if(host.engine?.clock)void warmBattleShared();
      const newParty=!sampleMode;
      await prepareBattleResources(testing?'skill-test':'battle',async(progress,measure)=>{
        const combatData=host.loadCombatData(signal);if(combatData)await measure('combat_input',()=>combatData);
        const [configured,loadedRules]=await measure('configuration',()=>playbackTask(Promise.all([
          actions.readConfiguredData({sample:sampleMode,shared:true}),testing?rulesForTest():null]),signal));
        signal?.throwIfAborted();rules=loadedRules;current().itemData=configured.items;
        if(!isCurrent()||sourceWorld.value.revision!==revision)throw new Error('资源加载期间世界状态已变化');
        if(testing)world=new WorldStore(sourceWorld.snapshot(),sourceWorld.mapIds);
        else{current().battleSampleMode=sampleMode;if(newParty&&!group)throw new Error('请在野外行走遇敌。');}
        progress({completed:10,total:100});
        const scheduler=fieldSchedulerFor(configured.scheduler);
        // Factories read the world synchronously and build isolated combat data.
        sample=await measure('assembly',()=>testing?createSkillTestSample(world.value,host.partyCombat,host.partySkills,configured,current().itemData,rules,host.partyReactions,host.statusData,host.menu.nameCharset)
          :newParty?assembleForestSample(createPartySample(world.value,host.partyCombat,host.partySkills,configured,current().itemData,host.menu.nameCharset),configured.forest,group,scheduler,configured.ai,configured.rewards,host.partyReactions,host.statusData)
          :group?createForestSample(world.value,configured.combat,configured.forest,group,null,scheduler,configured.ai,configured.rewards,host.reactionData,host.statusData):createBattleSample(world.value,configured.combat));
        if(!testing&&sample.actors.filter(actor=>actor.side==='player').every(actor=>actor.hp.current===0))throw new Error('队伍已经倒下，请载入进度后继续。');
        const mode=testing?'skill-test':newParty?'party':group?'forest':'sample',stagePath=testing?rules.stage.path:group?'/'+battleStage(group.stage).path:null;
        const view=await measure('view_assets',()=>playbackTask(prepareView({mode,newParty,stagePath,lifecycle:testing||Boolean(group),fastOpening:true,actors:sample.actors,skills:sample.skills,inventory:world.value.inventory,signal,
          onProgress:p=>progress({completed:10+75*p.completed/p.total,total:100})}),signal));
        signal?.throwIfAborted();
        if(!isCurrent())throw new Error('战斗准备会话已失效');
        current().battleView=view;if(testing)testSession.view=view;
        const enemyWarm=fieldEnemyWarm;
        if(!testing&&group&&enemyWarm?.poolId===group.pool_source_map_id)view.preloadedEnemyImage=path=>enemyWarm.warm.image(path);
        view.setRoster(sample.actors,sample.skills);current().battle=createCombat(world,newParty,view);
        if(testing)testSession.battle=current().battle;
        host.audio?.setScene({mapId:sourceWorld.location.map_id,battle:true,stageId:testing?rules.stage.music_stage_id??'stage13.scn':group?.stage??null});
        await measure('hud_assets',()=>prepareHud(newParty,{world,signal,showResultReport:!testing,coreOnly:true,
          onProgress:p=>progress({completed:(p.stage==='result'?95:85)+5*p.completed/p.total,total:100})}));
        signal?.throwIfAborted();progress({completed:100,total:100});
      });
      signal?.throwIfAborted();
      if(!isCurrent()||sourceWorld.value.revision!==revision)throw new Error('资源加载期间世界状态已变化');
      if(!testing&&group)mapWorld.setEncounterState(encounterState);
      const rngSeed=testing?world.value.encounters?.rng_state??0x20261020:group?encounterState.rng_state:0x20261011;
      current().battleRng=createNativeRng(rngSeed);current().battleNatural=!testing&&Boolean(group);
      current().battle.start({...sample,lifecycle_enabled:Boolean(current().battleView.lifecycle),side_priority:host.sidePriority,rng:current().battleRng,
        source:{...sample.source,rng_seed:rngSeed,rng_seed_policy:testing?'separate-technique-test-stream':group?'persistent-development-global-stream':'controlled-development-seed'}});
      if(testing)testSession.rules=rules;
    },{startedAt,onCovered:testing?()=>host.menu.cover(testSession.ticket):undefined},isCurrent);
    if(isCurrent()){
      const entryGate=current().battleView?.entryStreamPromise;
      void current().battleView?.warmDeferredBase?.({afterEntry:entryGate});
      void Promise.resolve(entryGate).then(()=>{
        if(isCurrent())return current().battleMenu?.prepareDeferred?.({prefetchedResources:{staticImages:hudStaticCache()},signal:current().battleView?.resourceController?.signal});
      }).catch(()=>{});
    }
  }
  async function startBattle(group=null,encounterState=null,{sample:sampleMode=false}={}){
    if(host.phase!=='map')return;
    const startedAt=performance.now(),before=(host.battleTransition?captureTransition():null);
    const session=sessions.enter('field',{returnView:host.presentation.captureReturn()});
    current().returnView=session.returnView;
    try{
      await enterBattle({before,startedAt,group,encounterState,sampleMode});
      if(group)actions.log({type:'field-encounter',group,location:host.world.location,counter_after:host.world.value.encounters.counters[host.selectedRole]});
      actions.status('先选中人物，按空格进入该人物的战斗轮盘；蓄力时即可选择招式和目标，确认后等待满槽行动。行动结束可输入下一轮，受击不打断选择；Esc 从轮盘退回选人并保留开放样式，方向键或 Tab / X / Z 切换人物。');
    }catch(error){
      before?.destroy?.();
      if(sessions.owns(session)){
        current().battleView?.stop('战斗启动失败');current().battleMenu?.dispose();
        trimBattleCache();
        host.presentation.hide();sessions.leave(session);session.returnView.restore();
      }
      throw error;
    }
  }
  async function startScriptedBattle({group,draft,playback,signal=playback?.signal}){
    if(current().scriptedBattleSession||current().skillTestSession||host.phase!=='event')throw new Error('剧情战斗入口状态无效');
    const simulation=beginScriptedBattle(draft,host.world.mapIds),revision=host.world.value.revision;
    const session=sessions.enter('scripted',{
      simulation,returnPending:false,returnView:host.presentation.captureReturn(),
      previousPriority:host.sidePriority,
    });
    const finished=new Promise((resolve,reject)=>Object.assign(session,{resolve,reject}));finished.catch(()=>{});
    const abort=()=>session.reject(signal.reason??new Error('剧情战斗已取消'));
    signal?.addEventListener('abort',abort,{once:true});
    const isCurrent=()=>current().scriptedBattleSession===session&&!signal?.aborted;
    const check=()=>{signal?.throwIfAborted();playback?.check();if(current().scriptedBattleSession!==session)throw new Error('剧情战斗会话已失效');if(host.world.value.revision!==revision)throw new Error('战斗期间世界状态已变化');};
    let before,warm;
    try{
      signal?.throwIfAborted();
      warm=warmScriptedBattle({group,party:draft.party,signal,prefetch:false,deferEnemy:true,deferParty:true});
      const {resources:prefetchedResources,startedAt,entryReady}=warm;
      const prefetch=startedAt===null?null:{lead_ms:performance.now()-startedAt,entry_ready:entryReady};
      const preparationMs={};
      before=host.battleTransition?captureTransition():null;
      host.setPhase('battle-loading');
      await playbackTask(revealBattle(before,async transitionSignal=>{
        const entrySignal=transitionSignal??signal,entryCheck=()=>{entrySignal?.throwIfAborted();check();};
        let stageStarted=performance.now();
        const mark=stage=>{
          const now=performance.now();preparationMs[stage]=now-stageStarted;stageStarted=now;
        };
        const stagePath='/'+battleStage(group.stage).path;
        const partyIds=draft.party.map(r=>r.id);
        const roleIds=[...new Set([...partyIds,...group.members.map(m=>m.id)])];
        const scriptedViewMode=`scripted:${stagePath}`;
        if(!sessions.views.has(scriptedViewMode))sessions.views.set(scriptedViewMode,createView({newParty:true,stagePath,lifecycle:true}));
        const targetView=sessions.views.get(scriptedViewMode);
        const defPreload=Promise.all([targetView.loadDefinition?.(roleIds),targetView.loadStage?.(stagePath)]).catch(()=>null);
        const wheelSlots=partyWheelSlotsFor(simulation.world.value);
        const hudWarmScope=battleResources.createScope('scripted-hud-parallel');
        const hudResultWarm=battleResources.manifest('data/battle_result.json').catch(()=>null);
        const hudWarm=battleResources.manifest('data/battle_ui.json').then(manifest=>{
          const streamedHud=new Set();
          const onPageReady=bitmap=>{
            if(entrySignal?.aborted||!isCurrent()||streamedHud.has(bitmap))return;
            streamedHud.add(bitmap);
            void prepareBitmap(bitmap,entrySignal,{priority:'entry',maxPerFrame:32,sliceHeight:512}).catch(()=>{});
          };
          return hudWarmScope.preparePaths(battleCoreHudPaths(manifest,{partyIds,wheelSlots}),{staticImages:prefetchedResources?.staticImages??hudStaticCache(),concurrency:8,onPageReady,isCurrent:()=>!entrySignal?.aborted&&isCurrent()});
        }).catch(()=>null);
        entryCheck();await host.loadCombatData(entrySignal);entryCheck();
        const configured=await playbackTask(actions.readConfiguredData({shared:true}),entrySignal);entryCheck();current().itemData=configured.items;mark('configuration');
        const sample=assembleForestSample(createPartySample(simulation.world.value,host.partyCombat,host.partySkills,configured,current().itemData,host.menu.nameCharset),
          configured.forest,group,configured.scheduler,configured.ai,configured.rewards,host.partyReactions,host.statusData);
        if(sample.actors.filter(actor=>actor.side==='player').every(actor=>actor.hp.current===0))throw new Error('队伍已经倒下，无法进入剧情战斗');
        mark('assembly');
        await defPreload;
        const resBefore={...battleResources.stats};
        const preparedView=await playbackTask(prepareView({mode:'scripted',newParty:true,stagePath,lifecycle:true,fastOpening:true,actors:sample.actors,skills:sample.skills,inventory:simulation.world.value.inventory,signal:entrySignal,prefetchedResources}),entrySignal);entryCheck();
        mark('view');
        preparationMs.view_resources={
          ...preparedView.lastPrepareBreakdown,
          page_requests:battleResources.stats.page_requests-resBefore.page_requests,
          page_decodes:battleResources.stats.page_decodes-resBefore.page_decodes,
          page_hits:battleResources.stats.page_hits-resBefore.page_hits,
          request_ms:Math.round(battleResources.stats.request_ms-resBefore.request_ms),
          verify_ms:Math.round(battleResources.stats.verify_ms-resBefore.verify_ms),
          decode_ms:Math.round(battleResources.stats.decode_ms-resBefore.decode_ms),
        };
        session.view=current().battleView=preparedView;
        session.view.preloadedEnemyImage=path=>warm.enemy?.image(path)??null;
        session.view.setRoster(sample.actors,sample.skills);
        session.battle=current().battle=createCombat(simulation.world,true,session.view);current().battleRng=simulation.rng;
        host.audio?.setScene({mapId:draft.location.map_id,battle:true,stageId:group.stage});
        try{
          const [warmedHud]=await Promise.all([hudWarm,hudResultWarm]);
          const hudPrefetched=warmedHud?{...prefetchedResources,staticImages:prefetchedResources?.staticImages??hudStaticCache(),
            preparedImages:new Map([...(prefetchedResources?.preparedImages??[]),...[...warmedHud].map(([p,img])=>['/'+p.replace(/^\/+/,''),img])])}:prefetchedResources;
          await prepareHud(true,{world:simulation.world,battle:session.battle,owner:session,signal:entrySignal,prefetchedResources:hudPrefetched,coreOnly:true,partyIds,wheelSlots});
        }finally{hudWarmScope.release();}
        entryCheck();mark('hud');
        current().battle.start({...sample,lifecycle_enabled:true,rng:simulation.rng,side_priority:host.sidePriority,
          source:{...sample.source,scripted_battle:true,record:group.source,rng_seed:simulation.encounters.rng_state,
            rng_seed_policy:'persistent-development-global-stream',transition_draw:simulation.transitionRaw,
            transition_visual_rng_policy:'Source kind uses CRT; existing pixel-transition adapter uses its separate presentation random source.'}});
        mark('battle_start');
      },{kind:simulation.transitionKind,signal},isCurrent),signal);check();
      const entryGate=session.view?.entryStreamPromise;
      const enemyWarm=warm.startEnemy?.({after:entryGate});
      void session.view?.warmDeferredBase?.({afterEntry:entryGate,afterDeaths:enemyWarm?.ready});
      void Promise.resolve(entryGate).then(()=>{
        if(isCurrent())return session.menu?.prepareDeferred?.({prefetchedResources:{staticImages:prefetchedResources?.staticImages??hudStaticCache()},signal:session.view?.resourceController?.signal});
      }).catch(()=>{});
      void warmPartyWheel();
      actions.log({type:'scripted-battle-enter',group,revision,party:draft.party.map(role=>role.id),prefetch,preparation_ms:preparationMs});
      actions.status('剧情战斗：选择招式和目标，战斗结束后继续剧情。');
      const result=await finished;check();
      commitScriptedBattle(draft,simulation,result);
      session.committed=true;
      actions.log({type:'scripted-battle-return',source:group.source,outcome:result.outcome,world_committed:false});
      return result;
    }finally{
      before?.destroy?.();signal?.removeEventListener('abort',abort);
      warm?.release();
      const ownsState=current().scriptedBattleSession===session;if(ownsState)host.battleTransition?.cancel();
      if(session.battle?.state&&session.battle.state.phase!=='closed')session.battle.interrupt(new Error('剧情战斗会话结束'));
      if(ownsState||current().battleView!==session.view)session.view?.stop('已返回剧情');
      disposeMenu(session.menu);
      if(ownsState){
        trimBattleCache();
        host.presentation.hide();
        sessions.leave(session);
        host.sidePriority=session.committed&&session.sidePriority!==undefined?session.sidePriority:session.previousPriority;
        if(session.hudChildren){
          const hud=$('battleHud');hud.replaceChildren(...session.hudChildren);
          for(const key of Object.keys(hud.dataset))delete hud.dataset[key];Object.assign(hud.dataset,session.hudDataset);
        }
        session.returnView.restore();
      }
    }
  }
  async function startTechniqueTest(){
    if(current().skillTestSession||!host.menu.canTest())return;
    const startedAt=performance.now(),mapWorld=host.world,menuWorld=host.menu.world();
    const before=host.battleTransition?(host.presentation.captureMenu()??captureTransition()):null;
    let ticket;
    try{ticket=host.menu.begin();}catch(error){before?.destroy?.();throw error;}
    const session=sessions.enter('skill-test',{
      ticket,mapWorld,menuWorld,revision:menuWorld.value.revision,
      returnView:host.presentation.captureReturn({mapId:menuWorld.location.map_id}),view:null,battle:null,returnPending:false,
    });
    try{
      await enterBattle({before,startedAt,testSession:session});
      host.presentation.label('技巧测试');
      actions.status('技巧测试：目标不主动攻击，技能不消耗HP／MP；道具照常消耗。Esc 逐层取消，在选人或等待界面按 Esc 返回技巧页面。');
      const rules=session.rules;
      actions.log({type:'technique-test-opened',battle_id:current().battle.state.id,stage_id:rules.stage.stage_id,enemy_resources:rules.enemy_resources,world_revision:session.revision});
    }catch(error){before?.destroy?.();restoreTechniqueTest(session,'测试启动失败');throw error;}
  }
  function restoreTechniqueTest(session,reason){
    if(current().skillTestSession!==session)return;
    resetDeferredBattleUpdate();
    if(session.view)session.view.stop(reason);
    if(current().battleMenu!==session.previous.battleMenu)current().battleMenu?.dispose();
    trimBattleCache();
    host.presentation.hide();sessions.leave(session);session.returnView.restore();
    host.menu.resume(session.ticket);
  }
  // Retain one completed fight; a new fight replaces it without cloning
  // or appending to a multi-battle archive.
  async function returnFromBattle(){
    if(!host.phase.startsWith('battle-')||!current().battle)return;
    if(current().battleMenu?.resultPreparing||current().battleMenu?.resultView?.active&&!current().battleMenu.resultView.complete)return;
    resetDeferredBattleUpdate();
    if(current().scriptedBattleSession){
      const session=current().scriptedBattleSession;if(session.returnPending)return;session.returnPending=true;
      try{
        const result=current().battle.finish(),snapshot=current().battle.state;
        host.lastBattle={result,battle:snapshot};
        if(result.outcome==='defeat'){
          const error=new Error('剧情战斗全队败北');error.gameOverPolicy=planPartyDefeat({battle:snapshot});throw error;
        }
        if(!['victory','escaped'].includes(result.outcome))throw new Error('剧情战斗已中止，进度未提交');
        session.sidePriority=snapshot.scheduler?.side_priority;
        session.resolve(result);
      }catch(error){session.reject(error);}
      return;
    }
    if(current().skillTestSession){
      const session=current().skillTestSession;
      if(current().battle.state?.phase==='interrupted'){restoreTechniqueTest(session,'测试已中止');actions.status('测试已中止，未提交测试中的变化。');return;}
      try{
        const world=session.menuWorld??session.mapWorld;
        if(host.world!==session.mapWorld||world.value.revision!==session.revision)throw new Error('测试期间队伍进度已变化，测试结果未覆盖新进度');
        const result=current().battle.finish(),snapshot=current().battle.state,commit=commitSkillTestResources(world,snapshot,result,session.revision);
        host.lastBattle={result,battle:snapshot};
        actions.log({type:'technique-test-returned',battle_id:result.battle_id,outcome:result.outcome,...commit});
        restoreTechniqueTest(session,'已返回技巧测试');
        if(commit.changed){
          if(world===session.mapWorld)host.presentation.refreshExploration();
          actions.refreshPartyMenu();
        }
        actions.status(world!==session.mapWorld?'已返回战前整备。按 Esc 退出队伍菜单后进入最终战。':
          commit.changed?'已返回技巧测试，道具消耗和恢复效果已保存。':'已返回技巧测试，地图进度保持原样。');return;
      }catch(error){restoreTechniqueTest(session,'测试已结束');throw error;}
    }
    const result=current().battle.finish(),snapshot=current().battle.state;
    const defeatPolicy=result.outcome==='defeat'&&!current().battleSampleMode?planPartyDefeat({battle:snapshot}):null;
    if(snapshot.scheduler)host.sidePriority=snapshot.scheduler.side_priority;
    if(current().battleNatural){
      const encounterState=structuredClone(host.world.value.encounters);
      encounterState.rng_state=current().battleRng.state;
      host.world.setEncounterState(encounterState);
    }
    host.lastBattle={result,battle:snapshot};current().battleView.stop('已返回地图');current().battleMenu?.dispose();current().battleMenu=null;
    trimBattleCache({keepLookahead:true});
    host.presentation.hide();
    current().returnView.restore({refresh:true});
    if(defeatPolicy){await actions.presentGameOver(defeatPolicy);return;}
    actions.status(result.outcome==='victory'?`战斗胜利，队伍HP / MP${result.rewards_applied?'和奖励':''}已保存到当前进度；可以保存存档。`:result.outcome==='defeat'?'队伍倒下，结果已保留；可载入存档。':'已经返回地图，队伍HP / MP变化已保留。');
  }
  function battleMenuState({inventory=false}={}){
    const {battle,itemData}=current();
    return battle?{
      canCommand:battle.canCommand(),actorId:battle.state?.player_id,
      actors:battle.players().map(({id,name,level,hp,mp})=>({id,name,level,hp:{...hp},mp:{...mp}})),
      ...(inventory?{inventory:structuredClone(battle.state?.inventory??[])}:{}),items:itemData,
    }:null;
  }
  function chooseBattleItem(instanceId,targetId){
    const battle=current().battle;
    if(!battle)throw new Error('当前没有可操作的战斗');
    return battle.chooseItem(instanceId,targetId);
  }
  function focusBattleMenu(){current().battleMenu?.frame.focus();}
  function disposeBattles(){
    resetDeferredBattleUpdate();
    setBackgroundWarmPaused(false);
    const frame=current(),reason=new Error('战斗会话已结束');
    scriptedBattleWarm?.release();releaseFieldEnemyWarm();releasePartyWheelWarm();
    frame.scriptedBattleSession?.reject(reason);
    frame.battle?.interrupt(reason);frame.battleMenu?.dispose();
    sessions.reset();host.battleTransition?.cancel();
    for(const view of sessions.views.values())view.destroy();
    sessions.views.clear();
    trimBattleCache();
    sharedView?.destroy();sharedView=null;skillTestRules=null;
  }
  return {warmBattleShared,warmBattleEntry,warmScriptedBattle,releaseFieldEnemyWarm,updateBattle,startBattle,startScriptedBattle,startTechniqueTest,returnFromBattle,battleKey,battleKeyUp,drawBattleInterface,advanceBattlePresentation,updateBattleFrame,renderBattleFrame,disposeBattles,battleMenuState,chooseBattleItem,focusBattleMenu};
}
