import {drawImageRegion} from './core/resources/image_regions.mjs';
import {drawingContext} from './phaser/rendering/recorded_surface.mjs';
import {battleViewport,battleActorPositions,battleBallState} from './core/battle/battle_layout.mjs';
import {commandForActor} from './core/battle/battle_scheduler.mjs';
import {operationMnuTextOptions,techniqueDescription,techniqueDisplayName,techniqueMpCostText} from './core/ui/menu_presentation.mjs';
import {TECHNIQUE_CATEGORIES,TECHNIQUE_WHEEL_NAVIGATION} from './core/ui/menu_techniques.mjs';
import {BattleResultView} from './battle_result_view.mjs';
import {battleResources,drawBattleImage} from './core/battle/battle_resources.mjs';

const clamp=n=>Math.max(0,Math.min(1,n));
const terminal=phase=>['victory','defeat','escaped','interrupted','closed'].includes(phase);
const originalSlots=[[5,386],[55,334],[205,396],[255,344]];
const listMenuIds={skills:'fight001',items:'fight002'};
// Fight002 (0x42C710): battle-enabled item type 5, with subtypes 1, 3, 4 in icon order.
const itemCategories=[
  {subtype:1,label:'回复道具'},
  {subtype:3,label:'战斗道具'},
  {subtype:4,label:'辅助道具'},
];
const categoryWidget=(menu,index)=>menu.widgets.find(w=>w.name===String(index+1).padStart(3,'0'));
const skillCategory=skill=>{
  if(skill?.battle_handler==='combination')return 0;
  const type=(skill?.type_flags_u32_0x32??skill?.type_raw??parseInt(skill?.fixed_raw_hex?.slice(0x64,0x66),16))&15;
  return {2:1,1:2,3:3}[type]??2;
};
function techniqueHpCost(skill){
  const hex=skill?.fixed_raw_hex?.slice(0x14b*2,0x14f*2);
  if(hex?.length!==8)return 0;
  const bytes=Uint8Array.from(hex.match(/../g),value=>parseInt(value,16));
  return Math.max(0,-new DataView(bytes.buffer).getInt32(0,true));
}
export function battleHudPaths(manifest){
  const paths=new Set();
  for(const menu of manifest.menus)for(const image of menu.images)paths.add(image.image);
  for(const asset of Object.values(manifest.assets))for(const f of asset.frames){paths.add(f.image);if(f.indexed_image)paths.add(f.indexed_image);if(f.inverse_mask_image)paths.add(f.inverse_mask_image);}
  return [...paths];
}
const CORE_HUD_MENUS=new Set(['fight_stat','fight_info','game002d']);
const CORE_HUD_FULL_ASSETS=new Set(['time_bar','time_glass','other_ball','magic_ball1','fight_board_mask','fight_board_disable','fight_mark']);
export function battleCoreHudPaths(manifest,{partyIds=null,wheelSlots=null}={}){
  const paths=new Set();
  const addFrame=f=>{
    if(!f)return;
    paths.add(f.image);
    if(f.indexed_image)paths.add(f.indexed_image);
    if(f.inverse_mask_image)paths.add(f.inverse_mask_image);
  };
  for(const menu of manifest.menus){
    if(CORE_HUD_MENUS.has(menu.id))for(const image of menu.images)paths.add(image.image);
  }
  for(const id of CORE_HUD_FULL_ASSETS){
    const asset=manifest.assets[id];
    if(asset)for(const f of asset.frames)addFrame(f);
  }
  const roleNames=manifest.assets.fight_role_name;
  if(roleNames){
    if(partyIds?.length){
      for(const id of partyIds){const idx=Number(id)-1;if(roleNames.frames[idx])addFrame(roleNames.frames[idx]);}
    }else for(const f of roleNames.frames)addFrame(f);
  }
  // Include frame 0 of battle cursors & highlight so actors/wheel are ready
  // the instant entry completes; remaining animation frames stream in deferred.
  for(const id of ['fight_cursor1','fight_cursor2','board_bright']){
    const asset=manifest.assets[id];
    if(asset?.frames?.[0])addFrame(asset.frames[0]);
  }
  // Only include the specific name_ball / magic_ball1_num icons bound on the
  // party's current command wheels (avoids 176+42 upfront HD static fetches).
  if(wheelSlots?.length){
    const nameBall=manifest.assets.name_ball,numAsset=manifest.assets.magic_ball1_num;
    for(const slot of wheelSlots){
      if(!slot)continue;
      const icon=slot.icon,units=slot.color;
      if(slot.type===1&&nameBall&&Number.isInteger(icon)){
        addFrame(nameBall.frames[icon]);
        addFrame(nameBall.frames[icon+88]);
      }
      if(numAsset&&units>0&&Number.isInteger(icon)){
        const numIdx=Math.min(41,(slot.type===1?Math.floor(icon/11):icon)*7+units-1);
        addFrame(numAsset.frames[numIdx]);
      }
    }
  }
  return [...paths];
}
// Stable transparent controls over the original source pixels. No world writes.
export class BattleMenuView{
  constructor({root,manifest,battle,getSettings,getBindings=null,getCursorHeight,playCue,onReturn,onStage=()=>{},textRenderer=null,gpu=false,memory=null,autoReturnOnDefeat=false,resultManifest=null,onResultEvent=()=>{},now=()=>performance.now(),deferResult=false,prepareResources=work=>work(),onResourcesPrepared=()=>{},prefetchCommand=()=>{},onResourceError=()=>{}}){
    Object.assign(this,{deferResult,prepareResources,onResourcesPrepared,prefetchCommand,onResourceError});
    this.resourceScope=battleResources.createScope('battle-hud');
    Object.assign(this,{root,manifest,battle,getSettings,getBindings,getCursorHeight,playCue,onReturn,onStage,textRenderer,autoReturnOnDefeat});
    this.doc=root.ownerDocument;this.images=new Map();this.players=new Map();this.targets=new Map();this.memory=memory??new Map();this.textCache=new Map();this.ballCache=new Map();this.fontOptions=new WeakMap();this.stage='waiting';this.focusIndex=0;this.listIndex=0;this.listOffset=0;this.draft=null;this.message='';this.epoch=0;this.cueSequence=0;
    this.menus=new Map(manifest.menus.map(m=>[m.id,m]));
    this.frame=this.doc.createElement('div');this.frame.className='battle-interface-frame';this.frame.tabIndex=-1;this.root.replaceChildren(this.frame);
    const context=canvas=>gpu?drawingContext(canvas,{embedded:true}):canvas.getContext('2d');
    this.canvas=this.doc.createElement('canvas');this.canvas.width=640;this.canvas.height=480;this.canvas.className='battle-interface-pixels';this.canvas.setAttribute('aria-hidden','true');this.frame.append(this.canvas);this.ctx=context(this.canvas);
    this.glowCanvas=this.doc.createElement('canvas');this.glowCanvas.width=640;this.glowCanvas.height=480;this.glowCanvas.className='battle-interface-glow';this.glowCanvas.setAttribute('aria-hidden','true');this.frame.append(this.glowCanvas);this.glowCtx=context(this.glowCanvas);
    this.actorLayer=this.doc.createElement('div');this.frame.append(this.actorLayer);
    this.targetLayer=this.doc.createElement('div');this.frame.append(this.targetLayer);
    this.wheelButtons=Array.from({length:7},(_,i)=>{
      const widget=this.menus.get('game002d')?.widgets.find(w=>w.name===String(i+1).padStart(3,'0'));
      const rect=widget?.rect??[{left:50,top:5,right:73,bottom:29},{left:9,top:30,right:32,bottom:53},{left:9,top:76,right:32,bottom:99},{left:50,top:99,right:73,bottom:122},{left:89,top:76,right:112,bottom:99},{left:89,top:30,right:112,bottom:53},{left:49,top:53,right:76,bottom:80}][i];
      const b=this.button('battle-wheel-hit',()=>this.activateWheel(i));b.dataset.slot=String(i);this.place(b,490+rect.left,340+rect.top,rect.right-rect.left+1,rect.bottom-rect.top+1);
      b.onfocus=()=>{
        this.focusIndex=i;this.remember();this.syncInfo();
      };
      this.frame.append(b);return b;
    });
    this.skillCategory=this.itemCategory=0;
    const labels={skills:TECHNIQUE_CATEGORIES.slice(0,4),items:itemCategories.map(category=>category.label)};
    this.categoryButtons={};
    for(const [stage,names] of Object.entries(labels))this.categoryButtons[stage]=names.map((name,index)=>{
      const {rect:r}=categoryWidget(this.menus.get(listMenuIds[stage]),index);
      const b=this.button('battle-category-hit',()=>{
        if(this.stage===stage)this.selectListCategory(index);
      });
      b.hidden=true;b.setAttribute('aria-label',name);b.dataset.category=String(index);
      this.place(b,467+r.left,274+r.top,r.right-r.left+1,r.bottom-r.top+1);
      this.frame.append(b);return b;
    });
    this.listButtons=Array.from({length:6},(_,i)=>{
      const b=this.button('battle-list-hit',()=>this.selectEntry(this.listOffset+i));
      b.onfocus=()=>{
        this.listIndex=this.listOffset+i;this.remember();this.syncInfo();
      };
      this.frame.append(b);return b;
    });
    this.previous=this.button('battle-scroll-hit',()=>this.moveList(-6));this.previous.setAttribute('aria-label','上一页');this.place(this.previous,467+152,274+40,12,16);this.frame.append(this.previous);
    this.next=this.button('battle-scroll-hit',()=>this.moveList(6));this.next.setAttribute('aria-label','下一页');this.place(this.next,467+152,274+186,12,16);this.frame.append(this.next);
    this.resultContinue=this.button('battle-result-continue',()=>this.onReturn());
    this.resultContinue.hidden=true;
    this.resultContinue.setAttribute('aria-label','继续并离开战斗');
    const infoPanel=this.menus.get('fight_info');
    this.place(this.resultContinue,0,this.canvas.height-infoPanel.height,infoPanel.width,infoPanel.height);
    this.frame.append(this.resultContinue);
    this.info=this.doc.createElement('span');this.info.className='sr-only';this.info.setAttribute('role','status');this.frame.append(this.info);
    this.resultView=resultManifest?new BattleResultView({root:this.frame,manifest:resultManifest,onComplete:onReturn,onEvent:onResultEvent,textRenderer,now}):null;
    this.resizeObserver=new ResizeObserver(()=>this.fit());this.resizeObserver.observe(root);this.fit();
  }
  button(className,action){const b=this.doc.createElement('button');b.type='button';b.className=className;b.onclick=()=>{if(b.getAttribute('aria-disabled')==='true'){this.reject('当前无法执行此操作。');return;}action();};return b;}
  place(node,x,y,w,h){
    const lx=x+'px',ty=y+'px',wd=w+'px',ht=h+'px';
    if(node.style.left!==lx)node.style.left=lx;
    if(node.style.top!==ty)node.style.top=ty;
    if(node.style.width!==wd)node.style.width=wd;
    if(node.style.height!==ht)node.style.height=ht;
  }
  fit(){const box=this.root.getBoundingClientRect(),v=battleViewport(box.width,box.height);Object.assign(this.frame.style,{left:v.x+'px',top:v.y+'px',transform:`scale(${v.scale})`});}
  async prepare({onProgress=()=>{},prefetchedResources,coreOnly=false,partyIds=null,wheelSlots=null}={}){
    const paths=coreOnly?battleCoreHudPaths(this.manifest,{partyIds,wheelSlots}):battleHudPaths(this.manifest);
    this.coreHudPaths=new Set(paths);
    this.images=await this.resourceScope.preparePaths(paths,{...prefetchedResources,concurrency:8,onProgress:p=>onProgress({...p,stage:'hud'})});
    await this.onResourcesPrepared(this.images);
    if(!this.deferResult)await this.resultView?.prepare({onProgress:p=>onProgress({...p,stage:'result'})});
  }
  async prepareDeferred({prefetchedResources,signal}={}){
    if(this.disposed||signal?.aborted)return;
    const loaded=this.coreHudPaths??new Set();
    const remaining=battleHudPaths(this.manifest).filter(p=>!loaded.has(p));
    if(!remaining.length)return;
    this.deferredScope??=battleResources.createScope('battle-hud-deferred');
    const images=await this.deferredScope.preparePaths(remaining,{...prefetchedResources,concurrency:4,isCurrent:()=>!this.disposed&&!signal?.aborted});
    if(this.disposed||signal?.aborted)return;
    for(const [path,image] of images)this.images.set(path,image);
    void this.onResourcesPrepared(images,{priority:'background',maxPerFrame:1});
  }
  cue(name){this.playCue?.(name,`battle-menu:${this.epoch}:${++this.cueSequence}`);}
  setInfo(message){this.message=message;this.info.textContent=message;}
  reject(message){this.setInfo(message);this.cue('menuError');}
  skillInfo(name,skill){
    if(!skill)return name;
    const wheel=this.stage==='wheel';
    const combination=skill.battle_handler==='combination';
    const detail=combination?skill.component_names?.map(techniqueDisplayName).join(' + '):techniqueDescription(skill);
    // Game.exe 0x429340 and 0x42B990 use different separators for single skills.
    const separator=combination?'=':wheel?':':'-';
    const label=detail?`${name}${separator}${detail}`:name;
    const mp=wheel?techniqueMpCostText(skill.mp_cost):'';
    if(!mp)return label;
    const hp=combination?(skill.component_skill_ids??[]).reduce((sum,id)=>sum+techniqueHpCost(this.battle.skills[id]),0):techniqueHpCost(skill);
    return label+mp+(hp>0?` Hp/${hp}`:'');
  }
  syncInfo(){
    if(this.stage==='result')return;
    let message='';
    if(this.stage==='actors')message=this.snapshot?.actors.find(a=>a.id===this.snapshot.player_id)?.name??'';
    else if(this.stage==='wheel'){
      const slot=this.commandSlots?.[this.focusIndex];
      message=this.skillInfo(slot?.name??'',slot?.skill);
    }
    else if(this.stage==='skills'){
      const entry=this.entries?.[this.listIndex];
      message=entry?this.skillInfo(entry.name,entry.skill):'此分类没有招式。';
    }
    else if(this.stage==='items'){
      const entry=this.entries?.[this.listIndex];
      if(!entry)message='此分类没有可用的道具。';
      // GAME.exe 0x49C1E0 appends a full stop to the item description.
      else if(entry.description)message=`${entry.description}。`;
    }
    else if(this.stage==='target'){
      const preview=this.targetPreview();
      message=preview.group&&preview.actors.length?(preview.actors[0].side==='player'?'我方全体':'敌方全体'):preview.actors[0]?.name??'';
    }
    this.setInfo(message);
  }
  setStage(stage){if(this.stage===stage)return;this.stage=stage;this.root.dataset.focusLayer=stage;this.syncInfo();this.onStage(stage);}
  ready(){return this.battle.readyPlayerIds?.()??(this.snapshot?.phase==='command'?[this.snapshot.player_id]:[]);}
  available(id=this.snapshot?.player_id){return this.battle?.canCommand?.(id)??this.snapshot?.phase==='command';}
  skills(){const id=this.snapshot.player_id,order=this.snapshot.source.player_command_order?.[id]??[];return Object.values(this.battle.skills).filter(s=>s.actor_id===id).sort((a,b)=>(order.indexOf(a.id)<0?999:order.indexOf(a.id))-(order.indexOf(b.id)<0?999:order.indexOf(b.id)));}
  slots(){const skills=this.skills(),bindings=this.getBindings?.(this.snapshot.player_id);return (bindings??[...Array.from({length:3},(_,i)=>({type:0,index_one_based:(skills[i]?.original_skill_index??i)+1})),...[1,2,3,4].map(n=>({type:2,index_one_based:n,icon:n-1,color:0}))]).map((slot,i)=>{const skill=slot.type===0?(bindings?skills.find(s=>s.original_skill_index===slot.index_one_based-1):skills[i]):slot.type===1?skills.find(s=>s.technique_index_one_based===slot.index_one_based):null;return {...slot,skill,name:slot.type===2?['使用招式','使用物品','防御','逃跑'][slot.index_one_based-1]:techniqueDisplayName(skill?.name??slot.name??(slot.type===1?'编成技巧':'当前不可用'))};});}
  remember(){
    if(!this.snapshot)return;
    const previous=this.memory.get(this.snapshot.player_id)??{};
    const list=this.stage==='skills'?{list:this.listIndex,skillCategory:this.skillCategory}:
      this.stage==='items'?{itemList:this.listIndex,itemCategory:this.itemCategory}:{};
    this.memory.set(this.snapshot.player_id,{...previous,wheel:this.focusIndex,target:this.targetId,...list});
  }
  update(snapshot){
    if(this.disposed)return;const previous=this.snapshot;this.snapshot=snapshot;this.root.dataset.phase=snapshot.phase;this.root.dataset.actorId=snapshot.player_id;this.root.dataset.ticks=String(snapshot.scheduler?.ticks??0);this.root.dataset.readyIds=this.ready().join(',');
    const changed=previous?.player_id!==snapshot.player_id;
    if(changed){this.draft=null;this.entries=null;this.listIndex=0;this.listOffset=0;this.setStage(this.available()?'actors':'waiting');const memory=this.getSettings?.().battleCursor==='memory'?this.memory.get(snapshot.player_id):null;this.focusIndex=memory?.wheel??0;this.targetId=memory?.target??null;this.syncInfo();}
    if(terminal(snapshot.phase)){this.draft=null;this.setStage('result');this.openResult(snapshot);}
    else if(!this.available()){this.draft=null;if(this.stage!=='waiting')this.setStage('waiting');this.setInfo(snapshot.test_exit_requested?'正在返回技巧测试…':'');}
    else if(this.stage==='waiting'){this.focusIndex=this.getSettings?.().battleCursor==='memory'?(this.memory.get(snapshot.player_id)?.wheel??0):0;this.setStage('actors');this.needsFocus=true;this.syncInfo();}
    if(this.stage==='items')this.refreshItems();
    if(this.stage==='skills')for(const entry of this.entries??[])entry.available=this.battle.canChoose(entry.id);
    if(this.stage==='target'){
      const candidates=this.targetActors();if(!candidates.length){this.draft=null;this.setStage(this.returnStage??'wheel');this.setInfo('没有可选择的目标。');}
      else if(!candidates.some(a=>a.id===this.targetId)){this.targetId=candidates[0].id;this.syncInfo();}
    }
    this.syncPlayers();this.syncWheel();this.syncList();this.syncTargets();
    this.actorLayer.hidden=this.targetLayer.hidden=Boolean(this.resultView?.active);
    this.syncResultContinue(snapshot);
    if((changed||this.needsFocus)&&this.available()){this.needsFocus=false;(this.stage==='actors'?this.players.get(snapshot.player_id):this.wheelButtons[this.focusIndex])?.focus({preventScroll:true});}
  }
  syncResultContinue(snapshot){
    const show=this.stage==='result'&&snapshot.phase!=='escaped'&&!this.resultView?.active&&!this.resultPreparing&&
      !(snapshot.phase==='defeat'&&this.autoReturnOnDefeat);
    const wasHidden=this.resultContinue.hidden;
    this.resultContinue.hidden=!show;
    if(this.stage==='result'){
      const message=snapshot.phase==='victory'?'战斗胜利':snapshot.phase==='defeat'?'队伍已经倒下':
        snapshot.phase==='escaped'?'已经逃离战斗':snapshot.phase==='interrupted'?'战斗已中止':'战斗结束';
      this.setInfo(show?`空格或点击此处继续 · ${message}`:message);
    }
    if(show&&wasHidden)this.resultContinue.focus({preventScroll:true});
  }
  openResult(snapshot){
    if(!this.resultView)return;
    if(!this.deferResult||this.resultView.ready){this.resultView.open(snapshot);return;}
    if(snapshot.phase!=='victory'||!snapshot.rewards||this.resultPreparing)return;
    this.resultPreparing=true;
    this.prepareResources(async()=>{await this.resultView.prepare();await this.onResourcesPrepared(this.resultView.images);})
      .then(()=>{if(!this.disposed){this.resultPreparing=false;this.update(this.battle.presentationSnapshot());}})
      .catch(error=>{if(!this.disposed){this.resultPreparing=false;this.onResourceError(error);}});
  }
  syncPlayers(){
    const party=this.snapshot.actors.filter(a=>a.side==='player');const ready=this.ready();
    party.forEach((a,index)=>{let b=this.players.get(a.id);if(!b){b=this.button('battle-actor-hit',()=>this.selectActor(a.id));b.dataset.actorId=a.id;this.players.set(a.id,b);this.actorLayer.append(b);}b.hidden=a.escaped||a.state_raw===11;const [x,y]=originalSlots[a.party_slot_zero_based??index]??originalSlots[0];this.place(b,x,y,203,53);const queued=Boolean(commandForActor(this.snapshot.scheduler,a.id));b.setAttribute('aria-label',`${a.name}，HP ${a.hp.current}/${a.hp.maximum}，MP ${a.mp.current}/${a.mp.maximum}，${queued?'指令已确认':ready.includes(a.id)?'行动槽已满':'充能中'}`);b.setAttribute('aria-pressed',String(a.id===this.snapshot.player_id&&this.available(a.id)));b.setAttribute('aria-disabled',String(!this.available(a.id)));});
  }
  syncWheel(){
    const slots=this.slots();this.commandSlots=slots;
    const available=this.available(),wheel=this.stage==='wheel';
    let hasSkills=null,hasItems=null;
    this.wheelButtons.forEach((b,i)=>{
      const slot=slots[i],skill=slot?.skill;
      b.hidden=!wheel;b.setAttribute('aria-label',slot?.name??'空快捷栏');b.dataset.skill=skill?.id??'';
      let supported=false;
      if([0,1].includes(slot?.type))supported=Boolean(skill)&&this.battle.canChoose(skill.id);
      else if(slot?.type===2){
        if(slot.index_one_based===1)supported=hasSkills??=(this.skills().length>0);
        else if(slot.index_one_based===2)supported=hasItems??=Boolean(this.battle.itemData&&this.battle.items().length);
        else if(slot.index_one_based===3)supported=typeof this.battle.chooseDefend==='function';
        else if(slot.index_one_based===4)supported=typeof this.battle.chooseEscape==='function';
      }
      b.setAttribute('aria-disabled',String(!available||!supported));
    });
  }
  selectActor(id){if(!this.available(id)){this.reject('此角色尚不能输入新指令。');return;}if(id===this.snapshot.player_id)return;this.remember();this.battle.selectPlayer(id);this.cue('menuSelect');}
  cycleActor(direction=1){const ids=this.snapshot.actors.filter(actor=>actor.side==='player'&&this.available(actor.id)).map(actor=>actor.id);if(!ids.length)return;const current=ids.indexOf(this.snapshot.player_id);this.selectActor(ids[current<0?(direction<0?ids.length-1:0):(current+direction+ids.length)%ids.length]);}
  moveActor(key){const slot={ArrowLeft:0,ArrowUp:1,ArrowDown:2,ArrowRight:3}[key],party=this.snapshot.actors.filter(a=>a.side==='player'),actor=party.find((a,index)=>(a.party_slot_zero_based??index)===slot);if(actor&&this.available(actor.id))this.selectActor(actor.id);}
  activateWheel(index){
    if(this.stage!=='wheel')return;
    if(!this.available()){this.reject('角色正在行动或当前不能输入指令。');return;}this.focusIndex=index;this.remember();
    const slot=this.commandSlots[index];
    if([0,1].includes(slot?.type)){const skill=slot.skill;if(!skill||!this.battle.canChoose(skill.id)){this.reject(this.battle.skillUnavailableReason?.(skill?.id)||'资源不足或招式当前不可用。');return;}this.chooseSkill(skill,'wheel');}
    else if(slot?.type===2&&slot.index_one_based===2)this.openItems();
    else if(slot?.type===2&&slot.index_one_based===1)this.openSkills();
    else if(slot?.type===2&&slot.index_one_based===3&&this.battle.chooseDefend)this.commitFixed('defend');
    else if(slot?.type===2&&slot.index_one_based===4&&this.battle.chooseEscape)this.commitFixed('escape');
    else this.reject('当前无法执行此指令。');
  }
  skillEntries(){return this.skills().filter(s=>skillCategory(s)===this.skillCategory).map(s=>({id:s.id,name:techniqueDisplayName(s.name),available:this.battle.canChoose(s.id),skill:s}));}
  openSkills(){const memory=this.getSettings?.().battleCursor==='memory'?this.memory.get(this.snapshot.player_id):null;this.skillCategory=memory?.skillCategory??0;this.entries=this.skillEntries();this.openList('skills');}
  listCategory(){return this.stage==='items'?(this.itemCategory??0):this.skillCategory;}
  selectListCategory(index){
    if(index===this.listCategory()){
      this.focusListEntry();
      return;
    }
    this.listIndex=this.listOffset=0;
    if(this.stage==='skills'){
      this.skillCategory=index;this.entries=this.skillEntries();
    }else{
      this.itemCategory=index;this.refreshItems();
    }
    this.remember();this.syncList();this.focusListEntry();this.cue('menuSelect');
  }
  focusListEntry(){
    this.syncInfo();
    const button=this.listButtons[this.listIndex-this.listOffset];
    if(this.entries?.length){
      button?.focus({preventScroll:true});
    }else{
      this.categoryButtons[this.stage][this.listCategory()].focus({preventScroll:true});
    }
  }
  refreshItems(items=this.battle.items()){
    const previous=this.entries?.[this.listIndex],subtype=itemCategories[this.itemCategory].subtype;
    const definitions=this.battle.itemData.definitions;
    this.entries=items.filter(item=>{
      const definition=definitions[item.id];
      return definition?.type_raw_24===5&&definition.subtype_raw_25===subtype;
    }).map(item=>({id:item.instance_id,name:item.name,quantity:item.quantity,description:definitions[item.id].description,item,available:true}));
    this.listIndex=Math.min(this.listIndex,Math.max(0,this.entries.length-1));
    this.listOffset=Math.max(0,Math.min(this.listOffset,this.entries.length-6));
    const selected=this.entries[this.listIndex];
    if(this.stage==='items'&&(previous?.id!==selected?.id||previous?.description!==selected?.description))this.syncInfo();
  }
  openItems(){
    const items=this.battle.items();
    if(!items.length){this.reject('没有可用的道具。');return;}
    const memory=this.getSettings?.().battleCursor==='memory'?this.memory.get(this.snapshot.player_id):null;
    this.itemCategory=memory?.itemCategory??0;this.refreshItems(items);this.openList('items');
  }
  openList(stage){
    this.setStage(stage);this.draft=null;
    const memory=this.getSettings?.().battleCursor==='memory'?this.memory.get(this.snapshot.player_id):null;
    const index=stage==='items'?memory?.itemList:memory?.list;
    this.listIndex=Math.min(index??0,Math.max(0,this.entries.length-1));
    this.listOffset=Math.max(0,this.listIndex-5);
    this.cue('menuOpen');this.syncWheel();this.syncList();
    this.focusListEntry();
  }
  syncList(){
    const show=['skills','items'].includes(this.stage),menu=this.menus.get(listMenuIds[this.stage]),available=this.available();
    for(const [stage,buttons] of Object.entries(this.categoryButtons))buttons.forEach((b,index)=>{
      b.hidden=stage!==this.stage;
      b.setAttribute('aria-pressed',String(!b.hidden&&index===this.listCategory()));
      b.setAttribute('aria-disabled',String(!available));
    });
    this.listButtons.forEach((b,i)=>{
      const entry=this.entries?.[this.listOffset+i];b.hidden=!show||!entry;
      if(!show||!entry)return;
      const {rect:r}=menu.widgets.find(w=>w.name.toLowerCase()==='list'+(i+1));
      this.place(b,467+r.left,274+r.top,r.right-r.left+1,r.bottom-r.top+1);
      b.dataset.entryId=entry.id;
      b.setAttribute('aria-label',entry.name+(entry.quantity!==undefined?` ×${entry.quantity}`:''));
      b.setAttribute('aria-disabled',String(!entry.available||!available));
    });
    this.previous.hidden=this.next.hidden=!show;
    this.previous.setAttribute('aria-disabled',String(this.listOffset===0));
    this.next.setAttribute('aria-disabled',String(this.listOffset+6>=(this.entries?.length??0)));
  }
  moveList(amount){if(!this.entries?.length)return;const before=this.listIndex;this.listIndex=Math.max(0,Math.min(this.entries.length-1,this.listIndex+amount));if(before===this.listIndex)return;this.listOffset=Math.max(0,Math.min(this.listOffset,this.listIndex));if(this.listIndex>=this.listOffset+6)this.listOffset=this.listIndex-5;this.syncList();this.remember();this.focusListEntry();this.cue('menuSelect');}
  selectEntry(index){const entry=this.entries?.[index];if(!entry?.available||!this.available()){this.reject(this.stage==='skills'&&this.battle.skillUnavailableReason?.(entry?.id)||'此项当前无法使用。');return;}this.listIndex=index;this.remember();if(this.stage==='skills')this.chooseSkill(entry.skill,'skills');else{this.prefetchCommand({actor_id:this.snapshot.player_id,item_id:entry.item.id});this.draft={kind:'item',instanceId:entry.id,actorId:this.snapshot.player_id,name:entry.name};this.openTarget('items');}}
  chooseSkill(skill,from){this.prefetchCommand({actor_id:this.snapshot.player_id,skill_id:skill.id});this.draft={kind:'skill',skillId:skill.id,actorId:this.snapshot.player_id,name:skill.name};this.openTarget(from);}
  targetActors(){if(this.draft?.kind==='item'&&this.battle.itemTargetIds){const ids=this.battle.itemTargetIds(this.draft.instanceId);return this.snapshot.actors.filter(a=>ids.includes(a.id));}if(this.draft?.kind==='skill'&&this.battle.targetIdsForSkill){const ids=this.battle.targetIdsForSkill(this.draft.skillId);return this.snapshot.actors.filter(a=>ids.includes(a.id));}const side=this.draft?.kind==='item'?'player':'enemy';return this.snapshot.actors.filter(a=>a.side===side&&a.hp.current>0&&!a.escaped&&a.state_raw!==11);}
  targetPreview(){
    const preview=this.battle?.commandTargetPreview?.({skillId:this.draft?.skillId,instanceId:this.draft?.instanceId,targetId:this.targetId});
    const ids=preview?.target_ids??[this.targetId];
    return {group:preview?.group??false,actors:this.snapshot.actors.filter(actor=>ids.includes(actor.id))};
  }
  openTarget(from){this.returnStage=from;this.setStage('target');const actors=this.targetActors();const remembered=this.getSettings?.().battleCursor==='memory'?this.memory.get(this.snapshot.player_id)?.target:null;this.targetId=actors.some(a=>a.id===remembered)?remembered:actors[0]?.id;this.cue('menuConfirm');this.syncInfo();this.syncWheel();this.syncList();this.syncTargets();this.targets.get(this.targetId)?.focus({preventScroll:true});}
  syncTargets(){
    const active=this.stage==='target';
    const candidates=active?this.targetActors():[],preview=active?this.targetPreview():{group:false,actors:[]},positions=this.positions??battleActorPositions(this.snapshot.actors);
    const available=this.available();
    for(const a of this.snapshot.actors){
      let b=this.targets.get(a.id);
      if(!b){b=this.button('battle-target-hit',()=>{this.targetId=a.id;this.commit();});b.dataset.targetId=a.id;b.onfocus=()=>{if(this.stage==='target'){this.targetId=a.id;this.remember();this.syncInfo();}};this.targets.set(a.id,b);this.targetLayer.append(b);}
      const hidden=!active||!candidates.some(c=>c.id===a.id);
      if(b.hidden!==hidden)b.hidden=hidden;
      if(hidden)continue;
      const [x,y]=positions[a.id]??[0,0];
      this.place(b,Math.round(x-35),Math.round(y-95),70,105);
      const label=preview.group?`选择${a.side==='player'?'我方全体':'敌方全体'}`:`选择目标：${a.name}`;
      if(b.getAttribute('aria-label')!==label)b.setAttribute('aria-label',label);
      const pressed=String(preview.actors.some(target=>target.id===a.id));
      if(b.getAttribute('aria-pressed')!==pressed)b.setAttribute('aria-pressed',pressed);
      const disabled=String(!available);
      if(b.getAttribute('aria-disabled')!==disabled)b.setAttribute('aria-disabled',disabled);
    }
  }
  async commitFixed(kind){const epoch=++this.epoch;this.draft=null;this.setStage('waiting');try{await (kind==='defend'?this.battle.chooseDefend():this.battle.chooseEscape());if(!this.disposed&&epoch===this.epoch)this.cue('menuConfirm');}catch(error){if(!this.disposed&&epoch===this.epoch){this.reject(error.message);this.update(this.battle.presentationSnapshot());}}}
  async commit(){
    if(!this.draft||!this.available()){this.reject('当前不能提交行动。');return;}const draft=this.draft,targetId=this.targetId,epoch=++this.epoch;this.remember();this.draft=null;this.setStage('waiting');this.syncTargets();this.cue('menuConfirm');
    try{if(draft.actorId!==this.snapshot.player_id)throw new Error('行动人物已变化，请重新选择。');if(draft.kind==='item')await this.battle.chooseItem(draft.instanceId,targetId);else await this.battle.choose(draft.skillId,targetId);}
    catch(error){if(!this.disposed&&epoch===this.epoch){this.reject(error.message);this.update(this.battle.presentationSnapshot());}}
  }
  escape(){if(this.stage==='target'){this.draft=null;this.setStage(this.returnStage??'wheel');this.syncWheel();if(['skills','items'].includes(this.stage)){this.syncList();this.focusListEntry();}else this.wheelButtons[this.focusIndex]?.focus({preventScroll:true});}else if(['skills','items'].includes(this.stage)){this.entries=null;this.setStage('wheel');this.syncWheel();this.wheelButtons[this.focusIndex]?.focus({preventScroll:true});}else if(this.stage==='wheel'){this.setStage('actors');this.syncWheel();this.players.get(this.snapshot.player_id)?.focus({preventScroll:true});}else return;this.syncTargets();this.syncList();this.cue('menuCancel');this.syncInfo();}
  moveTarget(key){
    const candidates=this.targetActors();
    if(!candidates.length)return;
    let next=candidates[0].id;
    if(candidates.some(actor=>actor.id===this.targetId)){
      const positions=this.positions??battleActorPositions(this.snapshot.actors);
      const origin=positions[this.targetId];
      if(!origin)return;
      const horizontal=key==='ArrowLeft'||key==='ArrowRight';
      const sign=key==='ArrowLeft'||key==='ArrowUp'?-1:1;
      const [x,y]=origin;
      let bestScore=Infinity;
      next=this.targetId;
      for(const {id} of candidates){
        const point=positions[id];
        if(!point)continue;
        const dx=point[0]-x,dy=point[1]-y;
        const along=(horizontal?dx:dy)*sign;
        if(along<=1)continue;
        const across=Math.abs(horizontal?dy:dx);
        // Favor targets close to the same row or column.
        const score=along+across*3;
        if(score<bestScore){bestScore=score;next=id;}
      }
    }
    if(next===this.targetId)return;
    this.targetId=next;
    this.targets.get(next)?.focus({preventScroll:true});
    this.cue('menuSelect');
  }
  moveWheel(key){
    const next=TECHNIQUE_WHEEL_NAVIGATION[key]?.[this.focusIndex];
    if(next===undefined||next===this.focusIndex)return;
    this.focusIndex=next;this.wheelButtons[next].focus({preventScroll:true});this.cue('menuSelect');
  }
  listKey(key){
    if(key==='ArrowLeft'||key==='ArrowRight'){
      const count=this.categoryButtons[this.stage].length;
      const offset=key==='ArrowLeft'?-1:1;
      this.selectListCategory((this.listCategory()+offset+count)%count);
    }else if(key==='ArrowUp'||key==='ArrowDown'){
      this.moveList(key==='ArrowUp'?-1:1);
    }else if(this.entries?.length){
      this.selectEntry(this.listIndex);
    }
  }
  key(key,repeat=false){
    if(this.resultPreparing)return true;
    if(this.resultView?.active)return this.resultView.key(key,repeat);
    if(this.disposed)return false;if(key==='Escape'&&repeat)return true;
    if(this.snapshot?.phase==='escaped'||this.autoReturnOnDefeat&&this.snapshot?.phase==='defeat')return true;
    if(key==='Escape'){
      if(this.snapshot?.test_mode&&this.stage==='result')this.onReturn();
      else if(this.snapshot?.test_mode&&['actors','waiting'].includes(this.stage))this.battle.requestTechniqueTestExit();
      else this.escape();
      return true;
    }
    if(key==='Tab'||key==='x'||key==='z'){this.cycleActor(key==='z'?-1:1);return true;}
    if(!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' '].includes(key))return false;
    if(['skills','items'].includes(this.stage)){this.listKey(key);return true;}
    if(this.stage==='result'){if(key===' '&&!repeat)this.onReturn();return true;}
    if(key===' '){if(this.stage==='actors'&&this.available()){this.setStage('wheel');this.syncWheel();this.wheelButtons[this.focusIndex]?.focus({preventScroll:true});this.cue('menuOpen');}else if(this.stage==='wheel')this.activateWheel(this.focusIndex);else if(this.stage==='target')this.commit();return true;}
    if(this.stage==='actors')this.moveActor(key);
    else if(this.stage==='wheel')this.moveWheel(key);
    else if(this.stage==='target')this.moveTarget(key);
    return true;
  }
  keyup(key){if(key===' ')this.resultView?.release();}
  image(path,x,y,w=null,h=null){const image=this.images.get(path);if(image)drawBattleImage(this.ctx,image,x,y,w??image.width,h??image.height);}
  paintTo(canvas){
    // Add over the actual battle pixels. Blending a transparent DOM child
    // inside a transformed frame first would bake its black coverage into HUD.
    const c=canvas.getContext('2d'),v=battleViewport(canvas.width,canvas.height);
    c.save();c.setTransform(1,0,0,1,0,0);c.imageSmoothingEnabled=false;
    c.globalCompositeOperation='source-over';drawImageRegion(c,this.canvas,v.x,v.y,v.width,v.height);
    c.globalCompositeOperation='lighter';drawImageRegion(c,this.glowCanvas,v.x,v.y,v.width,v.height);c.restore();
    this.root.dataset.compositeMode='webgl-source-over-lighter';
  }
  asset(id,index,x,y,{blend='source-over',mask=false}={}){const a=this.manifest.assets[id];if(!a)return;const f=a.frames[((index%a.frames.length)+a.frames.length)%a.frames.length],c=blend==='lighter'?this.glowCtx:this.ctx,image=this.images.get(mask&&f.inverse_mask_image?f.inverse_mask_image:f.image);c.save();c.globalCompositeOperation=blend;if(image)drawBattleImage(c,image,x,y);if(f.indexed_image){const indexed=this.images.get(f.indexed_image);if(indexed){this.glowCtx.save();this.glowCtx.globalCompositeOperation='lighter';drawBattleImage(this.glowCtx,indexed,x,y);this.glowCtx.restore();}}c.restore();}
  text(value,x,y,{fontSize=12,color='#ffffff',align='left',width=null,widget=null,wrap=false}={}){
    value=String(value);if(!value)return;
    let options;
    if(widget){
      options=this.fontOptions.get(widget);
      if(!options){options={...operationMnuTextOptions(widget),maxLines:1};this.fontOptions.set(widget,options);}
    }else options={fontSize,foreground:color,shadow:'#000000',align,maxWidth:width,maxLines:1};
    if(wrap)options={...options,maxLines:Infinity};
    const key=JSON.stringify([value,options]);let rendered=this.textCache.get(key);
    if(!rendered){
      const canvas=this.doc.createElement('canvas');
      rendered={canvas,...this.textRenderer.paint(canvas,value,{...options,embedded:true})};
      if(this.textCache.size>128)this.textCache.clear();
      this.textCache.set(key,rendered);
    }
    const anchor=!widget&&width===null?(align==='right'?1:align==='center'?.5:0)*this.textRenderer.measure(value,fontSize):0;
    const top=y+rendered.offsetY;
    drawImageRegion(this.ctx,rendered.canvas,x-anchor+rendered.offsetX,wrap?Math.min(top,this.canvas.height-rendered.height):top);
  }
  draw(now,positions=null){
    if(!this.snapshot||this.disposed)return;this.positions=positions;this.syncTargets();const c=this.ctx;c.clearRect(0,0,640,480);this.glowCtx.clearRect(0,0,640,480);c.imageSmoothingEnabled=this.glowCtx.imageSmoothingEnabled=false;
    if(this.resultView?.active){this.resultView.draw(c,this.glowCtx,now);return;}
    const playerId=this.snapshot.player_id,canCommand=this.available();
    const party=this.snapshot.actors.filter(a=>a.side==='player');const stat=this.menus.get('fight_stat');
    party.forEach((actor,i)=>{if(actor.escaped||actor.state_raw===11)return;const [x,y]=originalSlots[actor.party_slot_zero_based??i],g=actor.charge,threshold=this.snapshot.scheduler?.threshold??1,ratio=this.snapshot.scheduler?clamp(g.gauge/threshold):1;
      this.image(stat.images[0].image,x,y);const hp=stat.widgets.find(w=>w.name==='hp_bar'),mp=stat.widgets.find(w=>w.name==='mp_bar');
      for(const [resource,w]of [[actor.hp,hp],[actor.mp,mp]]){const image=this.images.get(w.normal_images[0]),r=w.rect;if(image&&resource.maximum>0){const width=Math.floor(image.width*clamp(resource.current/resource.maximum));if(width)drawBattleImage(c,image,0,0,width,image.height,x+r.left,y+r.top,width,image.height);}}
      this.text(`${actor.hp.current}/${actor.hp.maximum}`,x+70,y+21,{widget:stat.widgets.find(w=>w.name==='HpText')});this.text(`${actor.mp.current}/${actor.mp.maximum}`,x+144,y+21,{widget:stat.widgets.find(w=>w.name==='MpText')});
      // Native name frames are ordered by the one-based role ID.
      const nameIndex=Number(actor.id)-1;
      if(this.manifest.assets.fight_role_name?.frames[nameIndex])this.asset('fight_role_name',nameIndex,x+70,y+3);
      else this.text(actor.name,x+70,y+3);
      // Native 42EAD0 shades time_bar, then draws time_glass. Canvas uses
      // the original alpha silhouette and an 8bit colour adapter.
      const state=this.snapshot.scheduler?(actor.hp.current>0&&!(actor.state_raw>=4&&actor.state_raw<=7)?battleBallState(g,threshold):null):{top:0,color:[0,128,0],phase:'charge',level:23};
      const bar=this.images.get(this.manifest.assets.time_bar.frames[0].image),key=state?`${state.phase}:${state.level}`:null;let ball=this.ballCache.get(key);
      if(state&&state.top<46&&!ball&&bar){
        const scale=bar.pixelScale??1;
        ball=this.doc.createElement('canvas');ball.width=47*scale;ball.height=46*scale;ball.gpuPixelScale=scale;
        const bc=ball.getContext('2d');bc.scale(scale,scale);
        drawBattleImage(bc,bar,0,0);bc.globalCompositeOperation='multiply';bc.fillStyle=`rgb(${state.color.join(',')})`;
        bc.fillRect(0,0,47,46);bc.globalCompositeOperation='destination-in';drawBattleImage(bc,bar,0,0);
        this.ballCache.set(key,ball);
      }
      if(state&&state.top<46&&ball){c.save();c.beginPath();c.rect(x+16,y+1+state.top,47,46-state.top);c.clip();drawImageRegion(c,ball,x+16,y+1);c.restore();}
      this.asset('time_glass',0,x+16,y+1,{mask:true});
      if(actor.id===playerId&&canCommand)this.asset('fight_mark',Math.floor(now/120),x-30,y-16,{blend:'lighter'});
    });
    const info=this.menus.get('fight_info'),infoText=info.widgets.find(w=>w.name==='TEXT');
    const wrap=this.stage==='wheel'?Boolean(this.commandSlots?.[this.focusIndex]?.skill):this.stage==='skills'&&Boolean(this.entries?.[this.listIndex]?.skill);
    this.image(info.images[0].image,0,443);this.text(this.message,infoText.rect.left,443+infoText.rect.top,{widget:infoText,wrap});
    if(this.stage!=='result')this.drawWheel(now);
    if(['skills','items'].includes(this.stage))this.drawList();
    const selected=party.find(a=>a.id===playerId);
    const pointers=!canCommand?[]:this.stage==='target'?this.targetPreview().actors:selected?[selected]:[];
    for(const pointer of pointers){
      const height=this.getCursorHeight?.(pointer.id);
      if(Number.isFinite(height)){
        const [x,y]=(positions??battleActorPositions(this.snapshot.actors))[pointer.id]??[0,0],id=pointer.side==='enemy'?'fight_cursor2':'fight_cursor1',a=this.manifest.assets[id];
        // GAME.exe 0x516AF5..0x516B39 / 0x5189F0: current draw position,
        // minus this actor's DGP height, 64, then the cursor's own anchor.
        this.asset(id,Math.floor(now/(a.actions[0]?.interval_raw??120)),x-a.anchor_raw[0],y-height-64-a.anchor_raw[1]);
      }
    }
    const chain=this.snapshot.chain;
    if(!(chain?.count>1)){this.chainDisplay=null;return;}
    const binding=this.manifest.semantic_bindings.chain,previous=this.chainDisplay;
    if(!previous||previous.count!==chain.count||previous.target_id!==chain.target_id||previous.attacker_side!==chain.attacker_side){
      // Native 504B80 finishes the opening shrink on another contact and
      // restarts the hold. This uses the existing paused battle clock.
      const active=previous&&now-previous.started<previous.duration;
      const frame=active?this.manifest.assets.hit.frame_count-1:0;
      this.chainDisplay={...chain,started:now,frame,duration:(this.manifest.assets.hit.frame_count-1-frame+binding.hold_ticks)*binding.tick_ms};
    }
    const display=this.chainDisplay,ticks=Math.floor((now-display.started)/binding.tick_ms),last=this.manifest.assets.hit.frame_count-1;
    const frame=Math.min(last,display.frame+ticks),hold=Math.max(0,ticks-(last-display.frame));
    if(hold>=binding.hold_ticks)return;
    c.save();this.glowCtx.save();
    c.globalAlpha=this.glowCtx.globalAlpha=1-Math.max(0,hold-binding.fade_after_ticks)*binding.fade_step/255;
    const {x,y}=binding.digit_origin;
    this.asset('hit',frame,x+binding.label_offset_x,y);
    for(const [i,digit]of [...String(chain.count)].reverse().entries())this.asset('h'+digit,frame,x-i*binding.digit_spacing,y);
    c.restore();this.glowCtx.restore();
  }
  drawWheel(now){
    this.image(this.menus.get('game002d').images[0].image,490,340);
    if(commandForActor(this.snapshot?.scheduler,this.snapshot?.player_id)){this.asset('fight_board_mask',0,490,340);return;}
    const slots=this.commandSlots??this.slots();
    this.wheelButtons.forEach((b,i)=>{const x=parseFloat(b.style.left),y=parseFloat(b.style.top),slot=slots[i],active=i===this.focusIndex&&this.stage==='wheel'&&this.available();if(slot){let icon=slot.icon,units=slot.color;if(slot.type===0&&slot.skill&&icon===undefined){const raw=Uint8Array.from(slot.skill.fixed_raw_hex.match(/../g),x=>parseInt(x,16));icon=(raw[0x32]>>4)&15;units=raw[0x36];}this.asset(slot.type===2?'other_ball':slot.type===1?'name_ball':'magic_ball1',(icon??0)+(active?(slot.type===2?4:slot.type===1?88:6):0),x,y);if(units>0)this.asset('magic_ball1_num',Math.min(41,(slot.type===1?Math.floor(icon/11):icon)*7+units-1),x+14,y+12);}
      if(i===this.focusIndex&&this.stage==='wheel'&&this.available())this.asset('board_bright',Math.floor(now/120),x-13,y-13,{blend:'lighter'});
      if(this.available()&&b.getAttribute('aria-disabled')==='true')this.asset('fight_board_disable',0,x,y);
    });
  }
  drawList(){
    const showSkills=this.stage==='skills',menu=this.menus.get(listMenuIds[this.stage]);
    const x=467,y=274,nameFontSize=12;
    this.image(menu.images[0].image,x,y);
    const category=categoryWidget(menu,this.listCategory());
    this.image(category.selected_images.at(-1)??category.active_images.at(-1),x+category.draw_point_raw.x,y+category.draw_point_raw.y);
    this.listButtons.forEach((_,i)=>{
      const entry=this.entries?.[this.listOffset+i];if(!entry)return;
      const row=menu.widgets.find(w=>w.name.toLowerCase()==='list'+(i+1));
      const {rect,draw_point_raw:drawPoint}=row;
      const selected=this.listIndex===this.listOffset+i;
      const rowY=y+rect.top,rowHeight=rect.bottom-rect.top+1;
      if(selected)this.image(row.active_images[0],x+drawPoint.x,showSkills?rowY:y+drawPoint.y);
      const nameY=showSkills?rowY+Math.floor((rowHeight-nameFontSize)/2):rowY;
      this.text(entry.name,x+rect.left+6,nameY,{
        fontSize:nameFontSize,color:entry.available?(selected?'#ffff44':'#fff'):'#777',
        width:entry.quantity===undefined?124:104
      });
      if(entry.quantity!==undefined)this.text(entry.quantity,x+140,rowY,{fontSize:11,align:'right'});
    });
  }
  dispose(){this.resourceScope.release();this.deferredScope?.release();this.disposed=true;this.epoch++;this.draft=null;this.resultView?.dispose();this.resizeObserver.disconnect();this.root.replaceChildren();this.images.clear();this.textCache.clear();this.ballCache.clear();}
}
