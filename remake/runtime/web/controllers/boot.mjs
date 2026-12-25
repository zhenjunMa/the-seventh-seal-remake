// boot adapters. Persistent state belongs to the shared runtime context.
import {freezeDefinition} from '../core/content/immutable_definition.mjs';
import {WorldStore} from "../core/world/world.mjs";
import {SceneController} from "../core/exploration/scene_controller.mjs";
import {WorldMapController} from "../core/exploration/world_map.mjs";
import {validateEncounterData} from "../core/exploration/encounters.mjs";
import {createPartyActors} from "../core/party/party_attributes.mjs";
import {validateForestReactionsData} from "../core/battle/battle_reactions.mjs";
import {validateForestStatusData} from "../core/battle/battle_status.mjs";
import {ChapterRunner} from "../core/story/chapter_runner.mjs";
import {createAudioController,readAudioChannels} from "../core/resources/audio.mjs";
import {createMenuFeedback,operationFeedbackState} from "../core/ui/menu_feedback.mjs";
import {OperationMenuView} from "../operation_menu_view.mjs";
import {createMenuTextRenderer} from "../core/ui/menu_text.mjs";
import {createMenuSettings} from "../core/ui/menu_settings.mjs";
import {StartupView} from "../startup_view.mjs";
import {loadStartupHelpResources,loadStartupHelpText} from '../startup_help_view.mjs';
import {CaptionView} from "../caption_view.mjs";
import {LoadingView} from "../loading_view.mjs";
import {BattleTransitionView} from "../battle_transition_view.mjs";
import {DialogueView} from "../dialogue_view.mjs";
import {RewardNoticeView} from '../reward_notice_view.mjs';
import {MapNameNoticeView} from '../map_name_notice_view.mjs';
import {nativeNpcActionBindings} from '../core/exploration/map_npcs.mjs';
import {loadMapMovementConfig} from '../core/exploration/map_locomotion.mjs';
import {WorldMapView} from "../world_map_view.mjs";
import {SceneMinimapView} from "../scene_minimap_view.mjs";
import {runtimeContent,runtimeContentDefinition,validateContentRegistration} from "../core/content/content_registry.mjs";
import {StoryRepository} from "../core/story/story_repository.mjs";
import {worldMapEntry} from "../core/exploration/map_connections.mjs";
import {createSaveStorage} from "../core/world/save_storage.mjs";
import {SaveMenuView} from "../save_menu_view.mjs";
import {imageDescriptor,loadImageCatalog} from '../core/resources/image_catalog.mjs';
import {configureHdImages,hdImagesPreference,warmHdImageManifest} from '../core/resources/hd_images.mjs';
import {warmHdAnimationManifest} from '../core/resources/hd_animations.mjs';
import {battleResources} from '../core/battle/battle_resources.mjs';
import {QuestGuideView} from '../quest_guide_view.mjs';
import {saveWindowedModePreference} from '../core/ui/window_mode.mjs';

function loadConfiguration(catalog,manifests,signal){
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const worker=new Worker(new URL('../core/config/runtime_config_worker.mjs',import.meta.url),{type:'module'});
    const finish=(complete,value)=>{
      signal.removeEventListener('abort',abort);
      worker.terminate();
      complete(value);
    };
    const abort=()=>finish(reject,signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    worker.onmessage=({data})=>data.error===undefined?finish(resolve,data.value):finish(reject,new Error(data.error));
    worker.onerror=event=>{
      event.preventDefault();
      finish(reject,new Error(event.message||'无法启动规则加载线程'));
    };
    worker.onmessageerror=()=>finish(reject,new Error('无法接收规则加载结果'));
    const paths=Object.fromEntries(['combat_sample','forest_combat','party_skills','party_rewards','source_skills','source_magic','runtime_config']
      .map(key=>[key,catalog[key]]));
    try{worker.postMessage({catalog:paths,manifests});}catch(error){finish(reject,error);}
  });
}

export function createBootController({state, actions, $, canvas, focusTarget=canvas}) {
  let gameReady, gamePrepared=false;
  async function ensureGameReady(){
    if(gamePrepared)return;
    actions.status('正在准备游戏资源…');
    await gameReady;
  }
  async function boot(startEngine,signal){
    actions.busy('boot');
    configureHdImages(hdImagesPreference());
    if(globalThis.seventhSealDesktop?.getWindowedMode){
      globalThis.seventhSealDesktop.getWindowedMode().then(windowed=>{
        saveWindowedModePreference(Boolean(windowed));
        state.startupView?.helpView?.refreshSettings();
      }).catch(()=>{});
    }
    state.questGuideView=new QuestGuideView({root:$('questGuide'),screen:$('screen')});
    state.saveStorage=createSaveStorage();
    const startupMedia=await actions.json('data/startup_media.json');
    signal.throwIfAborted();
    let phase='boot';
    let fullCatalog;
    const loadFullCatalog=()=>fullCatalog??=loadImageCatalog();
    let finishIntro;
    const introReady=new Promise(resolve=>{finishIntro=resolve;});
    const view=state.startupView=new StartupView({media:startupMedia,$,image:actions.image,
      initialAudioChannels:readAudioChannels({storage:localStorage}),
      onStage:stage=>{
        if(stage!=='gametitle')finishIntro();
        phase=stage==='menu'?'menu':stage==='menu-loading'?'boot':'startup';
        if(state.scenes)state.scenes.setPhase(phase);else actions.busy(phase);
      },
      onNew:()=>actions.beginOpening(),onLoad:(_summary,slot)=>actions.loadProgress(slot),onQuit:()=>actions.quitGame(),
      loadHelpResources:async()=>{await pictures;await loadFullCatalog();return loadStartupHelpResources(actions.json,actions.image);},
      loadHelpText:async()=>loadStartupHelpText(actions.json,await fontReady),
      onChangeHd:enabled=>actions.guarded(()=>actions.setHdPreference(enabled))(),
      onChangeQuestGuide:enabled=>actions.guarded(()=>actions.setQuestGuidePreference(enabled))(),
      onChangeWindowedMode:enabled=>actions.guarded(()=>actions.setWindowedModePreference(enabled))(),
      getSaveLocation:()=>state.saveLocation??null,
      onChooseSaveLocation:actions.guarded(()=>actions.chooseSaveLocation()),
      onResetSaveLocation:actions.guarded(()=>actions.resetSaveLocation()),
      refreshSaveLocation:()=>actions.refreshSaveLocation(),
      getSaves:()=>actions.saveEntries().filter(row=>row.summary),
      refreshSaves:()=>actions.refreshSaveSlots(),isBusy:()=>Boolean(state.saveOperation),status:actions.status,log:actions.log});
    actions.wireStartupInput();
    actions.status('片头按 Esc 跳过；提示画面按空格进入主菜单。');
    view.start();
    const fontReady=actions.json('data/game_font.json').then(createMenuTextRenderer);
    // Let the video submit a frame before WebGL initialization competes for
    // the main thread. Skip and failed/slow media must also release boot.
    const video=view.video;
    const frame=video.requestVideoFrameCallback?.(()=>setTimeout(finishIntro,0));
    const timeout=setTimeout(finishIntro,300);
    const afterIntro=introReady.then(()=>{
      clearTimeout(timeout);
      if(frame!==undefined)video.cancelVideoFrameCallback(frame);
      signal.throwIfAborted();
    });

    const earlyAudio=new AbortController();
    let interacted=false;
    const rememberGesture=event=>{if(event.isTrusted)interacted=true;};
    for(const type of ['pointerdown','keydown'])document.addEventListener(type,rememberGesture,{capture:true,signal:earlyAudio.signal});
    const pictures=afterIntro.then(async()=>{
      if(!await loadImageCatalog(undefined,{startup:true}))await loadFullCatalog();
      await fullCatalog;
    });
    const audioReady=Promise.all([
      actions.json('data/audio.json'),pictures.then(()=>actions.json('data/startup_menu.json')),
      actions.json('data/map_ambience.json',{optional:true}),
    ]).then(([audioManifest,startupManifest,mapAmbience])=>{
      signal.throwIfAborted();
      state.audio=createAudioController({...audioManifest,clips:{...audioManifest.clips,...startupManifest.audio.clips}},
        {storage:localStorage,mapAmbience,getBattleEffectRate:()=>state.engine?.gameSpeed??1});
      state.audio.attachUnlock(document);
      if(interacted)state.audio.unlock();
      view.audio=state.audio;view.syncVideoAudio();
      $('audioMuted').checked=state.audio.snapshot().muted;$('audioVolume').value=String(Math.round(state.audio.snapshot().volume*100));
      $('audioMuted').onchange=()=>state.audio.setMuted($('audioMuted').checked);
      $('audioVolume').oninput=()=>state.audio.setVolume(Number($('audioVolume').value)/100);
      return {audioManifest,startupManifest};
    }).finally(()=>earlyAudio.abort());
    const engineReady=afterIntro.then(startEngine).then(()=>{
      signal.throwIfAborted();
      state.engine.start({phase,interface:actions.updateInterface,
        exploration:(now,elapsed)=>actions.updateExploration(now,elapsed,{draw:false}),
        battle:actions.updateBattleFrame,
        render:{exploration:actions.renderExploration,battle:actions.renderBattleFrame},
        fastForward:actions.isGameFastForwarding,suspend:actions.releaseGameInput,setPageHidden:actions.setPlayTimeHidden});
      actions.wire();actions.resize();
    });
    const loadingReady=pictures.then(async()=>{
      const path='data/prologue_presentation.json';
      let presentation=await actions.json(path);
      if(!imageDescriptor(presentation.loading.frame)){
        if(await loadFullCatalog())presentation=await actions.json(path);
      }
      state.prologuePresentation=presentation;
      state.loadingView=await LoadingView.create({manifest:state.prologuePresentation.loading,
        image:actions.image,root:$('sceneLoading'),log:actions.log});
    });
    const menuReady=Promise.all([engineReady,audioReady,loadingReady,fontReady]).then(([,audio,,textRenderer])=>{
      view.textRenderer=textRenderer;
      return view.prepareMenu(audio.startupManifest);
    });
    void actions.refreshSaveSlots({quiet:true});
    void actions.refreshSaveLocation({quiet:true});

    const catalogReady=menuReady.then(async()=>{
      // The opening rotation also blocks menu input. Give it time to finish
      // before processing the exploration index when the intro was skipped.
      const introRotation=view.rotation;
      while(introRotation&&view.rotation===introRotation&&!signal.aborted)await new Promise(resolve=>requestAnimationFrame(resolve));
      await new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)));
      signal.throwIfAborted();
      const [imageCatalog,catalog]=await Promise.all([loadFullCatalog(),actions.json('data/catalog.json')]);
      if(catalog.schema!=='seventh-seal-runtime-catalog'||catalog.version!==1)throw new Error('运行清单版本不兼容');
      return {catalog,manifests:imageCatalog?.manifests};
    });
    const rules=catalogReady.then(({catalog,manifests})=>loadConfiguration(catalog,manifests,signal));
    rules.catch(()=>{});
    gameReady=Promise.all([menuReady,catalogReady,audioReady]).then(async ([,{catalog},{audioManifest}])=>{
      signal.throwIfAborted();
      state.catalog=catalog;
      await prepareGame({audioManifest,rules,textRenderer:await fontReady,phase:()=>phase});
      gamePrepared=true;
    });
    gameReady.catch(()=>{});
    await menuReady;
  }
  async function prepareGame({audioManifest,rules,textRenderer,phase}){
    const registration=await actions.json(state.catalog.runtime_content??'data/runtime_content.json');
    validateContentRegistration(runtimeContent);
    if(JSON.stringify(registration)!==JSON.stringify(runtimeContentDefinition))throw new Error('内容登记已变化，请执行 build_runtime.py --target content --run 并刷新页面');
    state.world=new WorldStore(await actions.json(state.catalog.seed),state.catalog.maps.map(m=>m.id));
    const [openingResources,storyIndex,movementConfig]=await Promise.all([
      actions.json(state.catalog.opening_resources),actions.json(state.catalog.story??'data/story/index.json'),
      loadMapMovementConfig(actions.json),
    ]);
    state.playerRunSpeed=movementConfig.runSpeed;
    state.rails=movementConfig.rails;
    state.npcInteractionHint=movementConfig.npcInteractionHint;
    state.npcGroundAnchors=movementConfig.npcGroundAnchors;
    state.npcGroundPositions=movementConfig.npcGroundPositions;
    state.storyRepository=await StoryRepository.create({read:actions.json,index:storyIndex,content:runtimeContent,definition:runtimeContentDefinition,currentMap:()=>state.scenes?.current?.data.id});
    state.openingResources=openingResources;state.chapterResources=state.storyRepository.resources;state.chapterStory=state.storyRepository.story;
    state.events=state.storyRepository.events;state.routeEvents=state.storyRepository.routes;
    state.openingResources.roles={...state.openingResources.roles,...state.chapterResources.roles};
    for(const [id,binding]of Object.entries(runtimeContent.roles))if(binding.side==='player'){
      const role=state.openingResources.roles[id];role.native_action_bindings=nativeNpcActionBindings(role);
    }
    state.mapEffects=await actions.json(state.catalog.map_effects);
    if(state.mapEffects.schema!=='seventh-seal-map-effects'||state.mapEffects.version!==1)throw new Error('地图光效清单版本不兼容');
    for(const [id,resource] of Object.entries(state.mapEffects.roles)){
      const role=state.openingResources.roles[id];
      for(const source of resource.actions){const action=role?.actions.find(action=>action.index===source.index);
        if(!action)throw new Error('地图光效动作未准备');action.intrinsic_sheet=source.intrinsic_sheet;}
    }
    const shadows=await actions.json(state.catalog.map_shadows??'data/map_shadows.json');
    if(shadows.schema!=='seventh-seal-map-shadows'||shadows.version!==1)throw new Error('地图阴影清单版本不兼容');
    state.mapShadows=shadows;
    for(const [id,resource] of Object.entries(shadows.roles)){
      const role=state.openingResources.roles[id],catalogRole=state.catalog.roles.find(role=>role.id===id);
      if(!role&&!resource.event_only)throw new Error('地图阴影人物未准备');
      for(const target of [role,catalogRole].filter(Boolean)){
        if(target.frame_width!==resource.frame_width||target.frame_height!==resource.frame_height)throw new Error('地图阴影尺寸不匹配');
        for(const source of resource.actions){
          const action=target.actions.find(action=>action.index===source.index);
          if(!action){if(target===catalogRole)continue;throw new Error('地图阴影动作未准备');}
          if((action.frame_count??action.frames_per_direction)!==source.frame_count||action.directions!==source.directions||action.first_frame!==source.first_frame)throw new Error('地图阴影帧分组不匹配');
          action.shadow_sheet=source.shadow_sheet;action.shadow_geometry=source.shadow_geometry;
        }
      }
    }
    const readReactions=path=>actions.json(path).then(freezeDefinition).then(validateForestReactionsData);
    const [worldMapData,loadedEncounters,reactionData,statusData,partyCombat,partyReactions]=await Promise.all([
      actions.json(state.catalog.world_map),actions.json(state.catalog.encounters),readReactions('data/enemy_reactions.json'),
      actions.json('data/forest_status.json').then(validateForestStatusData),actions.json(state.catalog.party_combat),readReactions(state.catalog.party_reactions),
    ]);
    Object.assign(state,{encounterData:validateEncounterData(loadedEncounters),reactionData,
      statusData:freezeDefinition(statusData),partyCombat,partyReactions});
    const operationManifest=await actions.json('data/operation_menu.json');
    state.saveMenu=await SaveMenuView.create({manifest:await actions.json('data/save_menu.json'),textRenderer,root:$('saveMenu'),image:actions.image,onConfirm:actions.selectSaveSlot,onClose:actions.closeSaveMenu,log:actions.log});
    await Promise.all(['assets/menu/main.png',...['game001d','game001a','game001a_2','game002a','game002_1','game003a','game003_1','game005'].map(id=>operationManifest.menus.find(menu=>menu.id===id).composed)].map(actions.image));
    state.captionView=await CaptionView.create({manifest:state.prologuePresentation,
      textRenderer,image:actions.image,
      root:$('storyCaption'),clock:state.engine?.exploration.clock,onAdvance:()=>actions.advanceDialogue(),log:actions.log});
    state.battleTransition=new BattleTransitionView({renderer:state.engine.transitions,log:actions.log});
    const dialogueManifest=await actions.json('data/dialogue_ui.json');state.dialogueManifest=dialogueManifest;
    state.dialogueView=await DialogueView.create({manifest:dialogueManifest,textRenderer,
      image:actions.image,root:$('dialogue'),clock:state.engine?.exploration.clock,onAdvance:actions.advanceDialogue,onChoose:actions.chooseDialogue,log:actions.log});
    state.rewardNoticeView=new RewardNoticeView({root:$('rewardNotice'),resource:state.dialogueView.resources.reward,
      textRenderer,clock:state.engine.exploration.clock,log:actions.log});
    state.mapNameNoticeView=new MapNameNoticeView({root:$('mapNameNotice'),resource:state.dialogueView.resources.map_name,
      textRenderer:state.dialogueView.textRenderer,clock:state.engine.exploration.clock});
    state.menuSettings=createMenuSettings({storage:localStorage});
    const menuTransaction=fn=>state.menuFeedback?state.menuFeedback.transaction(fn):fn();
    state.operationMenu=new OperationMenuView({manifest:operationManifest,textRenderer,techniquesSupplement:await actions.json('data/operation_techniques.json'),root:$('partyMenu'),onPage:actions.showOperationPage,
      onTechniqueSection:section=>{if(section==='test'&&state.menuContext&&!state.menuContext.combat)void actions.warmBattleEntry?.({testing:true});},
      onTechniqueActor:(roleId,confirmed)=>{if(!state.menuContext)return;$('menuActor').value=roleId;if(confirmed)actions.refreshPartyMenu();},
      onTechniqueSlot:request=>menuTransaction(()=>actions.setTechniqueSlot(request)),onTechniqueCast:request=>menuTransaction(()=>actions.useFieldTechnique(request)),
      onTechniqueTest:request=>menuTransaction(()=>actions.startTechniqueTest(request)),
      onTechniqueCreate:request=>menuTransaction(()=>actions.editTechniqueCombination('create',request)),onTechniqueRename:request=>menuTransaction(()=>actions.editTechniqueCombination('rename',request)),onTechniqueDelete:request=>menuTransaction(()=>actions.editTechniqueCombination('delete',request)),
      onTechniqueNameConfirm:()=>state.menuFeedback?.confirm(),
      onTechniqueMessage:(message,error=false)=>{state.operationMenu.info(message);$('menuMessage').classList.toggle('error',error);if(error)state.menuFeedback?.reject();},
      onEquipmentSelect:instanceId=>{$('menuEquipment').value=instanceId;},
      onEquipmentConfirm:async(instanceId)=>{$('menuEquipment').value=instanceId;await $('menuEquip').onclick();},
      onEquipmentUnequip:async()=>{await $('menuUnequip').onclick();},
      onWeaponSocket:(index,confirmed)=>{if(!state.menuContext)return;state.menuContext.socketIndex=index;if(confirmed)state.operationMenu.weaponView.openPicker();},
      onWeaponSelect:instanceId=>{if(state.menuContext)state.menuContext.crystalInstanceId=instanceId;},
      onWeaponConfirm:(instanceId,index)=>actions.changeWeaponSocket(index,instanceId),
      onWeaponUnequip:index=>actions.changeWeaponSocket(index,null),
      onWeaponActorChange:direction=>{if(!state.menuContext)return;const roles=actions.menuWorld().value.party,index=roles.findIndex(role=>role.id===$('menuActor').value);$('menuActor').value=roles[(index+direction+roles.length)%roles.length].id;state.menuContext.socketIndex=0;state.menuContext.crystalInstanceId=null;actions.refreshPartyMenu();state.operationMenu.weaponView.focused=true;state.operationMenu.weaponView.paintSockets();state.operationMenu.weaponView.infoSocket();state.operationMenu.focusGroup('content');},
      onFormationExchange:(first,second)=>menuTransaction(()=>actions.changePartyFormation(first,second)),
      onSystemSetting:(kind,channel,value)=>{if(kind==='cursor')state.menuSettings.setBattleCursor(value);else if(kind==='volume')state.audio.setChannelVolume(channel,value);else state.audio.setChannelMuted(channel,value);$('audioMuted').checked=state.audio.snapshot().muted;$('audioVolume').value=String(Math.round(state.audio.snapshot().volume*100));state.operationMenu.system.render(state.audio.snapshot().channels,state.menuSettings.snapshot().battleCursor);},
      onSystemExit:actions.guarded(actions.exitOperationMenu),
      onActor:(roleId,confirm)=>{if(!state.menuContext)return;$('menuActor').value=roleId;state.operationMenu.mainCommitted=true;state.operationMenu.subCommitted=true;if(!confirm&&state.menuContext.page==='roster'&&!state.menuContext.selectionPage)actions.showOperationPage('choose-status');else if(!confirm&&state.menuContext.page!=='roster')actions.refreshPartyMenu();if(confirm){const page=state.menuContext.selectionPage??'status';actions.showOperationPage(page);state.operationMenu.frame.focus();state.operationMenu.mode='content';if(['equipment','weapon'].includes(page))state.operationMenu.focusGroup('content');}},
      onItemSelect:instanceId=>actions.selectMenuItem(instanceId,{showInfo:true}),
      onItemConfirm:()=>{if(!state.menuContext)return;if($('menuUseItem').disabled){$('menuMessage').textContent='此物品当前无法使用。';state.menuFeedback?.reject();return;}const actors=state.menuContext.combat?actions.battleMenuState().actors:createPartyActors(actions.menuWorld().value,state.partyCombat,{},state.itemData);state.operationMenu.itemTargets(actors,$('menuActor').value);},
      onItemTarget:async roleId=>{
        if(!state.menuContext)return;const context=state.menuContext;
        $('menuActor').value=roleId;actions.refreshPartyMenu();await $('menuUseItem').onclick();
        if(state.menuContext!==context)return;
        if(!context.combat&&!$('menuUseItem').disabled){
          state.operationMenu.itemTargets(createPartyActors(actions.menuWorld().value,state.partyCombat,{},state.itemData),roleId);
        }else{$('menuItemTargets').hidden=true;state.operationMenu.focusGroup('content');}
      },
      onSlot:actions.selectEquipmentSlot,
      onItemFilter:(type,subtype)=>{state.menuContext.itemFilter=[type,subtype];$('menuMessage').textContent='';actions.refreshPartyMenu();}});
    state.menuFeedback=createMenuFeedback({playCue:(name,key)=>state.audio.playCue(name,key),getState:()=>operationFeedbackState(state.operationMenu)});
    state.menuFeedback.attach($('partyMenu'));
    state.selectedRole=state.world.value.leader_id;
    state.scenes=new SceneController({world: state.world,prepare:actions.prepareMap,validateEntry:actions.validateEntry,
      prepareView:actions.prepareMapView,commitView:actions.commitView,enter:actions.enterMap,onPhase:actions.busy,
      afterCommit:()=>actions.finishStoryCompletion?.(),
      captureView:()=>({view:{...state.view},name:$('mapName').textContent,probes:Array.from($('probe').children,child=>child.cloneNode(true)),nearest: state.nearest,lastExit:state.lastExit,resetHidden:$('resetEventSample').hidden}),
      rollbackView:checkpoint=>{state.mapNameNoticeView.close();Object.assign(state.view,checkpoint.view);$('mapName').textContent=checkpoint.name;$('probe').replaceChildren(...checkpoint.probes);$('resetEventSample').hidden=checkpoint.resetHidden;state.nearest=checkpoint.nearest;state.lastExit=checkpoint.lastExit;state.audio?.setScene({mapId:state.world.location.map_id,battle:false});}});
    state.chapterRunner=new ChapterRunner({world: state.world,data:state.chapterStory,objectData:state.chapterResources.interactive_objects,
      worldMapState:()=>state.worldMap.initialState(),
      choose:actions.chooseChapter,service:actions.openNativeService,
      sound:({token,signal})=>{signal?.throwIfAborted();return state.audio.playClip(audioManifest.native_sound_tokens[token]);},
      say:({mapId,record,signal})=>actions.say(actions.chapterSpeaker(mapId,record),record.text_raw,record.style,{mapId,record,signal}),
      animate:actions.animateChapter,transfer:actions.transferChapter,battle:actions.chapterBattle,prefetchBattle:actions.warmScriptedBattle,
      objectInteraction:actions.animateObjectInteraction,objectAnimation:actions.animateChapterObject,log: actions.log,setPhase:phase=>state.scenes.setPhase(phase)});
    state.worldMap=new WorldMapController({world: state.world,data:worldMapData,
      prepare:async (destination,{onProgress}={})=>{const draft=state.world.snapshot();delete draft.map_npc_state;const scene=await actions.prepareMap(destination.map_id,{world:draft,onProgress}),location=worldMapEntry(scene,destination,state.chapterStory);
        actions.validateEntry(scene,location);await actions.prepareMapView(scene,{...draft,location});return {scene,location};},
      load:(prepared,location)=>{actions.commitView(prepared.scene,location);state.scenes.current=prepared.scene;},
      enter:async(prepared,draft,reason,onReady)=>{const played=await actions.enterMap(prepared.scene,draft,reason,onReady);if(played)prepared.scene=state.scenes.current;return played;},
      captureView:()=>({scene:state.scenes.current,view:state.scenes.captureView()}),rollbackView:checkpoint=>{state.scenes.current=checkpoint.scene;state.scenes.rollbackView(checkpoint.view);},
      onPhase:phase=>state.scenes.setPhase(phase==='open'?'world-map':phase==='loading'?'loading':'map'),notify:actions.renderWorldMap});
    state.worldMapView=await WorldMapView.create({manifest:await actions.json('data/world_map_ui.json'),
      root:$('worldMapPanel'),image:actions.image,select:actions.selectWorldMapDestination,
      close:actions.closeWorldMap,status:actions.status,cue:name=>state.audio?.playCue(name)});
    state.minimapIndex=await actions.json('content/minimaps/index.json',{optional:true});
    state.minimapView=new SceneMinimapView({root:$('sceneMinimap'),onClose:actions.closeMinimap});
    $('boundaries').textContent=state.catalog.boundaries;$('scopeText').textContent=state.catalog.introduction;
    state.itemData=(await actions.initializeRuntimeConfiguration({shared:true},async()=>{
      const {menu,battle,sampleBattle,partySkills,partyRewards,initialMoney}=await rules;
      freezeDefinition({menu,battle,sampleBattle,partySkills,partyRewards});
      Object.assign(state,{partySkills,partyRewards,battleData:sampleBattle.combat,rewardData:{initial_money:initialMoney}});
      const select=({sample=false}={})=>sample?sampleBattle:battle;
      return {menu:()=>menu,battle:select,snapshot:options=>structuredClone(select(options))};
    })).items;
    state.scenes.setPhase(phase());
    // Pre-warm battle pack index, HUD manifests & HD manifests in the background
    // once boot is settled so the first battle never stalls parsing them.
    void battleResources.catalog().then(()=>{
      void battleResources.manifest('data/battle_ui.json').catch(()=>{});
      void battleResources.manifest('data/battle_result.json').catch(()=>{});
    }).catch(()=>{});
    void warmHdAnimationManifest();
    void warmHdImageManifest();
    actions.log({type:'boot',map_id:state.world.location.map_id,source:state.world.value.source,engine:'Phaser 3.90.0'});
  }
  return {boot,ensureGameReady};
}
