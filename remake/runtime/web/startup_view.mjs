import {drawImageRegion} from './core/resources/image_regions.mjs';
import {drawingContext} from './phaser/rendering/recorded_surface.mjs';
import {StartupSequence} from './core/ui/startup.mjs';
import {appendSavePreview} from './save_preview_view.mjs';
import {renderSaveSlotText} from './save_slot_view.mjs';

const labels=['游戏读取','开始游戏','特典','离开'];
const buttonIds=['menuLoad','menuNew','menuExtras','menuExit'];
const visibleSaveRows=3;
const extrasLabels={music:'音乐欣赏',showcase:'精彩画面',animation:'动画欣赏'};
const extrasArtwork={showcase:['menuspecial10','menuspecial11'],animation:['menuspecial20','menuspecial21']};

// The view owns media, menu focus and transient animation. World replacement
// remains in the session controller and only happens after an explicit confirm.
export class StartupView {
  static async create(options) {
    const view=new StartupView(options);
    await view.prepareMenu(options.manifest);
    return view;
  }
  async prepareMenu(manifest) {
    this.manifest=manifest;
    const assets=manifest.assets;
    this.backgroundIndex=Math.floor(Math.random()*assets.menuback.frames.length);
    const frames=Object.entries(assets).flatMap(([key,asset])=>key==='menuback'?[asset.frames[this.backgroundIndex]]:asset.frames);
    await Promise.all(frames.map(async frame=>this.images.set(frame.path,await this.image(frame.path))));
    this.ctx??=drawingContext(this.canvas);
    if(this.sequence.stage==='menu')this.changeStage(this.sequence.snapshot());
  }
  constructor({manifest,media,$,image,audio,onNew,onLoad,onResume,onStage,getSave,getSaves,refreshSaves,isBusy=()=>false,status,log}) {
    Object.assign(this,{manifest,media,$,image,audio,onNew,onLoad,onResume,onStage,refreshSaves,isBusy,status,log});
    this.readSaves=getSaves??(()=>{const summary=getSave?.();return summary?[{slot:'manual',label:'普通存档',summary}]:[];});
    this.root=$('startMenu');this.canvas=$('startupCanvas');this.ctx=manifest?drawingContext(this.canvas):null;
    this.video=$('startupVideo');this.pressVideo=$('startupPressVideo');
    this.bonusPanel=$('startupBonus');this.bonusVideo=$('startupBonusVideo');
    $('startupBonusBack').onclick=()=>this.finishBonus();
    this.images=new Map();this.allowResume=false;this.pending=false;
    this.sequence=new StartupSequence(snapshot=>this.changeStage(snapshot));
    this.root.addEventListener('pointerdown',event=>{
      if(this.sequence.stage==='menu')return;
      this.syncVideoAudio(true);if(this.sequence.pointer(event.button)){event.preventDefault();event.stopPropagation();}
    });
    this.root.addEventListener('contextmenu',event=>event.preventDefault());
    this.root.addEventListener('wheel',event=>{
      if(this.sequence.stage!=='menu'||this.submenu!=='read')return;
      event.preventDefault();event.stopPropagation();
      if(this.pending||this.isBusy()||this.rotation||this.panelX!==0||!event.deltaY)return;
      this.selectRead(this.subIndex+Math.sign(event.deltaY));
    },{passive:false});
    buttonIds.forEach((id,index)=>{
      $(id).onclick=event=>{event.preventDefault();if(this.sequence.stage!=='menu'||this.pending||this.isBusy()||this.rotation)return;
        if(this.selected!==index)this.select(index);else this.confirm();};
    });
    $('menuResume').onclick=()=>{if(this.allowResume)this.onResume();};
    this.resizeObserver=new ResizeObserver(()=>this.resize());this.resizeObserver.observe(this.root);
  }
  asset(key,index=0,x=0,y=0) {
    const frame=this.manifest.assets[key]?.frames[index];if(!frame)return;
    const image=this.images.get(frame.path);if(image)drawImageRegion(this.ctx,image,x,y);
  }
  announce(text){this.$('startupAnnouncement').textContent=text;}
  resize(){const rect=this.root.getBoundingClientRect();this.root.style.setProperty('--startup-scale',String(Math.min(rect.width/640,rect.height/480)));}
  start(){this.allowResume=false;this.sequence.start();}
  showMenu({allowResume=false}={}){this.allowResume=allowResume;this.sequence.enter('menu');}
  hide(){this.sequence.close();}
  get activeVideo(){return this.bonusClip?this.bonusVideo:this.sequence.stage==='openpress'?this.pressVideo:this.video;}
  stopMedia(video){
    video.onended=null;
    video.onerror=null;
    video.onloadedmetadata=null;
    video.onloadeddata=null;
    video.hidden=true;
    video.pause();
    if(video.src){
      video.removeAttribute('src');
      video.load();
    }
  }
  changeStage({stage,epoch}) {
    if(this.bonusClip){this.bonusClip=null;this.stopMedia(this.bonusVideo);this.bonusPanel.hidden=true;}
    if(stage!=='openpress'){
      this.stopMedia(this.video);
      this.stopMedia(this.pressVideo);
    }
    const waitingForMenu=stage==='menu'&&!this.ctx;
    this.pending=false;this.rotation=null;this.root.hidden=stage==='closed'||waitingForMenu;
    this.root.dataset.stage=waitingForMenu?'menu-loading':stage;
    if(stage==='closed')return;
    if(waitingForMenu){this.onStage('menu-loading');return;}
    this.onStage(stage);
    this.resize();this.root.focus({preventScroll:true});
    const isMenu=stage==='menu';this.canvas.hidden=!isMenu;
    this.$('startupButtons').hidden=!isMenu;this.$('startupOptions').hidden=true;
    this.$('menuResume').hidden=!isMenu||!this.allowResume;
    if(isMenu){
      this.selected=0;this.frame=0;this.plaqueIndex=0;this.submenu=null;this.subIndex=0;this.listTop=0;this.extraCategory='music';
      this.panelX=-432;this.panelType=null;this.helpX=-432;this.plaqueX=[640,690];this.lastTick=performance.now();
      this.rotation={from:0,to:1,started:performance.now(),direction:1};
      this.menuTrack=this.manifest.audio.music;
      this.audio.setMusic(this.menuTrack);
      this.announce(labels[0]);this.draw();this.renderOptions();this.updateButtons();
      this.log({type:'startup-main-menu',background:this.backgroundIndex,allow_resume:this.allowResume});
      return;
    }
    this.audio?.suspend();
    const clips=this.media.media;
    const clip=clips[stage],video=this.activeVideo;
    if(!clip){this.sequence.fail(epoch);return;}
    video.hidden=false;
    this.syncVideoAudio();
    video.onended=()=>this.sequence.complete(epoch);
    video.onerror=()=>{if(this.sequence.epoch!==epoch)return;this.log({type:'startup-media-error',stage,error:video.error?.message});this.sequence.fail(epoch);};
    if(stage==='openpress'){
      if(!video.src)video.src=clip.url;
      if(video.error){video.onerror();return;}
      // Keep the ended transition on top until the loop has a decoded frame.
      const reveal=()=>{
        if(this.sequence.epoch!==epoch)return;
        video.onloadeddata=null;
        this.stopMedia(this.video);
      };
      video.onloadeddata=reveal;
      if(video.readyState>=video.HAVE_CURRENT_DATA)reveal();
    }else{
      video.src=clip.url;
      if(stage==='gametitle')video.onloadedmetadata=()=>{
        video.onloadedmetadata=null;
        // 原版片头前约 3 秒全黑且静音，约第 3 秒开始有声音，因此从这里开播。
        if(this.sequence.epoch===epoch)video.currentTime=3;
      };
      if(stage==='preopenpress'&&clips.openpress){
        this.pressVideo.src=clips.openpress.url;
        this.pressVideo.hidden=false;
      }
    }
    this.announce(stage==='gametitle'?'片头电影，Esc跳过':stage==='preopenpress'?'启动提示过渡':'按空格进入主菜单');
    this.log({type:'startup-media-enter',stage,source:clip.source,url:clip.url,loop:video.loop});
    const playback=video.play();
    playback?.catch(error=>{
      if(this.sequence.epoch!==epoch)return;
      if(error.name==='NotAllowedError'){
        // A browser can block sound before a trusted gesture. Keep the source
        // film running silently, then enable its sound on the first gesture.
        video.muted=true;
        video.play().catch(failure=>{if(this.sequence.epoch===epoch){this.status('点击启动画面以播放片头。');this.log({type:'startup-play-blocked',error:failure.message});}});
      }else if(error.name!=='AbortError')this.sequence.fail(epoch);
    });
  }
  syncVideoAudio(retry=false){
    const video=this.activeVideo;
    if(this.audio){
      const settings=this.audio.snapshot(),channels=settings.channels;
      video.muted=!settings.unlocked||channels.master.muted||channels.music.muted;
      video.volume=Math.max(1,Math.min(127,Math.floor(2*Math.round(channels.master.volume*64)*Math.round(channels.music.volume*64)/64)))/127;
    }
    if(retry&&video.paused&&['gametitle','preopenpress','openpress'].includes(this.sequence.stage))video.play().catch(()=>{});
  }
  cue(name){const id=this.manifest.audio.cues[name];if(id)this.audio.playClip(id);}
  select(index){
    if(this.submenu||this.rotation||index===this.selected)return;
    this.cue('rotate');this.rotation={from:this.frame,to:1+index*9,started:performance.now(),direction:(index-this.selected+4)%4<=2?1:-1};
    this.selected=index;this.plaqueIndex=0;this.helpX=-432;this.plaqueX=[640,690];this.lastTick=performance.now();
    this.announce(labels[index]);this.renderOptions();this.updateButtons();
  }
  key(key,repeat=false){
    if(this.sequence.stage==='closed')return false;
    this.syncVideoAudio(true);
    if(this.bonusClip){
      if(key==='Escape'&&!repeat)this.finishBonus();
      return key==='Escape';
    }
    if(this.sequence.stage!=='menu')return this.sequence.key(key,repeat);
    if(!this.ctx||repeat||this.pending||this.isBusy()||this.rotation)return true;
    if(key==='Escape'){if(this.submenu){this.cue('cancel');this.submenu=null;this.draw();this.renderOptions();this.updateButtons();}return true;}
    if(this.submenu){
      if(this.submenu==='read'&&['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(key)){
        const next={ArrowUp:this.subIndex-1,ArrowDown:this.subIndex+1,PageUp:this.subIndex-visibleSaveRows,PageDown:this.subIndex+visibleSaveRows,Home:0,End:this.optionCount()-1}[key];
        this.selectRead(next);
      }
      else if(this.submenu==='extras'&&['ArrowLeft','ArrowRight'].includes(key)){
        const categories=this.extraCategories(),current=categories.indexOf(this.extraCategory);
        this.selectExtra(categories[(current+(key==='ArrowLeft'?-1:1)+categories.length)%categories.length]);
      }
      else if(['ArrowUp','ArrowDown'].includes(key)){const count=this.optionCount();if(count>1){const next=Math.max(0,Math.min(count-1,this.subIndex+(key==='ArrowUp'?-1:1)));if(next!==this.subIndex){this.subIndex=next;if(this.extraCategory==='music')this.listTop=this.galleryTop(next);this.cue('move');this.draw();this.renderOptions();}}}
      else if(key===' ')this.confirm();
      return true;
    }
    if(key==='ArrowLeft')this.select((this.selected+1)%4);
    else if(key==='ArrowRight')this.select((this.selected+3)%4);
    else if(['ArrowUp','ArrowDown'].includes(key)){
      const next=Math.max(0,Math.min(this.plaqueCount()-1,this.plaqueIndex+(key==='ArrowUp'?-1:1)));
      if(next!==this.plaqueIndex){this.plaqueIndex=next;this.helpX=-432;this.cue('move');this.draw();this.renderOptions();}
    }
    else if(key===' ')this.confirm();
    else if(key==='Tab')this.select((this.selected+1)%4);
    return true;
  }
  tick(now){
    if(this.sequence.stage!=='menu'||!this.ctx)return;
    let changed=false;
    if(this.rotation){
      const motion=this.rotation,steps=Math.floor((now-motion.started)/(this.manifest.timing?.button_frame_ms??30));
      const distance=(motion.to-motion.from+36)%36,required=motion.direction===1?distance:(36-distance)%36;
      this.frame=(motion.from+motion.direction*Math.min(steps,required)+36)%36;
      if(steps>=required){this.frame=motion.to;this.rotation=null;this.cue('submenu');}
      changed=true;
    }
    const ticks=Math.max(0,Math.min(60,Math.floor((now-this.lastTick)/10)));this.lastTick+=ticks*10;
    for(let n=0;n<ticks;n++){
      this.plaqueX=this.plaqueX.map(x=>{if(x<=450)return 450;changed=true;return Math.max(450,x-(x>=481?10:x>=461?5:1));});
      if(this.helpX<0){changed=true;const x=this.helpX;this.helpX=Math.min(0,x+(x<-100?32:x<-50?24:x<-20?16:8));}
      const target=this.submenu?0:-432;
      if(this.panelX!==target){changed=true;const step=this.panelX<-100?32:16;this.panelX=target===0?Math.min(0,this.panelX+step):Math.max(-432,this.panelX-step);}
    }
    if(changed){this.draw();this.updateButtons();this.updateOptionPositions();}
  }
  updateButtons(){
    if(!this.ctx||this.sequence.stage!=='menu')return;
    // Native MenuBtn is a single rotating image. Transparent semantic targets
    // follow the four visible plaques, while the canvas retains source pixels.
    const spots=[{x:440,y:380,w:95,h:85},{x:540,y:367,w:80,h:75},{x:525,y:333,w:65,h:35},{x:465,y:340,w:62,h:35}];
    buttonIds.forEach((id,index)=>{const button=this.$(id),spot=spots[(index-this.selected+4)%4];
      Object.assign(button.style,{left:spot.x+'px',top:spot.y+'px',width:spot.w+'px',height:spot.h+'px'});
      button.tabIndex=-1;button.disabled=this.pending||this.isBusy()||Boolean(this.rotation)||Boolean(this.submenu);
      button.setAttribute('aria-pressed',String(index===this.selected));
    });
  }
  draw(){
    const c=this.ctx;c.clearRect(0,0,640,480);c.fillStyle='#000';c.fillRect(0,0,640,480);
    this.asset('menuback',this.backgroundIndex);
    this.asset('menubtn',this.frame,420,320);
    for(let i=0;i<this.plaqueCount();i++)this.asset('menusub'+this.selected+(i===this.plaqueIndex?'':'2'),i,this.plaqueX?.[i]??450,100+50*i);
    this.asset('menuhlp'+this.selected+this.plaqueIndex,0,this.helpX??0,400);
    if(this.panelType==='read'&&this.panelX>-432){
      this.asset('menulbk',0,this.panelX-8,60);
      const row=this.subIndex-this.listTop,layout=this.manifest.layout?.read;
      const y=layout?.selection_y?.[row];
      if(this.submenu==='read'&&y!==undefined&&this.visibleSaves()[row])
        this.asset('menulbx',0,this.panelX+layout.selection_x,y);
    }
    if(this.panelType==='extras'&&this.panelX>-432&&this.extraCategory==='music'){
      this.asset('specialback',0,this.panelX-8,70);
      this.asset('menuspecial30',this.subIndex<18?0:1,this.panelX+16,60);
      for(let i=0;i<7;i++){const index=this.listTop+i;if(index>=this.optionCount())break;this.asset(index===this.subIndex?'menuspecial00':'menuspecial01',index,this.panelX+3,117+39*i);}
    }
    if(this.panelType==='extras'&&this.panelX>-432&&this.extraCategory!=='music'){
      const artwork=extrasArtwork[this.extraCategory];
      this.extraEntries().forEach((_,index)=>{
        const frame=this.manifest.assets[artwork[index===this.subIndex?0:1]]?.frames[index];
        const image=frame&&this.images.get(frame.path);
        if(image)drawImageRegion(c,image,0,0,34,34,this.panelX+25,110+53*index,34,34);
      });
    }
    this.root.dataset.selection=['read','start','special','exit'][this.selected];
    this.root.dataset.submenu=this.submenu??'';this.root.dataset.frame=String(this.frame);
  }
  plaqueCount(){return this.selected===3&&this.allowResume?2:1;}
  galleryTop(index){return index<18?Math.max(0,Math.min(11,index-3)):Math.max(18,Math.min(23,index-3));}
  saveEntries(){
    const entries=this.readSaves().filter(row=>row.slot!=='quick'||row.summary);
    const quick=entries.findIndex(row=>row.slot==='quick');
    return quick>0?[entries[quick],...entries.slice(0,quick),...entries.slice(quick+1)]:entries;
  }
  visibleSaves(){return this.saveEntries().slice(this.listTop,this.listTop+visibleSaveRows);}
  selectRead(index){
    const count=this.optionCount(),next=Math.max(0,Math.min(count-1,index));
    if(!count||next===this.subIndex)return;
    this.subIndex=next;
    if(next<this.listTop)this.listTop=next;
    else if(next>=this.listTop+visibleSaveRows)this.listTop=next-visibleSaveRows+1;
    this.listTop=Math.max(0,Math.min(Math.max(0,count-visibleSaveRows),this.listTop));
    this.cue('move');this.draw();this.renderOptions();
  }
  getSave(){return this.saveEntries()[this.subIndex]?.summary??null;}
  extraCategories(){return ['music',...['showcase','animation'].filter(key=>this.media.extras?.[key]?.length)];}
  extraEntries(){return this.extraCategory==='music'?this.manifest.audio.gallery??[]:this.media.extras[this.extraCategory];}
  selectExtra(category){
    if(this.submenu!=='extras'||this.extraCategory===category||this.panelX!==0)return;
    this.extraCategory=category;this.subIndex=0;this.listTop=0;
    this.cue('move');this.announce(extrasLabels[category]);this.draw();this.renderOptions();
  }
  optionCount(){return this.submenu==='read'?this.saveEntries().length:this.submenu==='extras'?this.extraEntries().length:0;}
  renderOptions(){
    const holder=this.$('startupOptions');holder.replaceChildren();holder.hidden=Boolean(this.bonusClip);
    const add=(text,x,y,w,h,index,handler)=>{const button=document.createElement('button');button.textContent=text;button.type='button';button.tabIndex=-1;
      button.setAttribute('aria-current',String(index===this.subIndex));Object.assign(button.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
      button.onclick=handler;holder.append(button);return button;};
    const captions=this.selected===3?['离开','回到游戏']:[labels[this.selected]];
    for(let i=0;i<this.plaqueCount();i++){
      const button=add('',450,100+50*i,184,51,i,()=>{if(!this.submenu){this.plaqueIndex=i;this.confirm();}});
      button.setAttribute('aria-label','确认'+captions[i]);button.className='startup-plaque';button.dataset.row=String(i);
    }
    if(this.submenu==='read'){
      const entries=this.saveEntries();
      for(const [row,entry] of this.visibleSaves().entries()){const index=this.listTop+row,summary=entry.summary;
        const button=add('',147,99+108*row,265,78,index,()=>{this.subIndex=index;this.draw();this.renderOptions();this.confirm();});button.className='startup-save panel-row';
        renderSaveSlotText(button,{label:entry.label,summary});
        appendSavePreview(holder,summary,17,97+108*row);
      }
      if(!entries.length)this.announce('尚无重制存档，Esc返回');
    }else if(this.submenu==='extras'){
      const categories=this.extraCategories();
      if(categories.length>1)categories.forEach((category,index)=>{
        const button=add(extrasLabels[category],465,164+43*index,148,36,index,()=>this.selectExtra(category));
        button.className='startup-extras-choice';button.setAttribute('aria-current',String(category===this.extraCategory));
      });
      if(this.extraCategory==='music'){
        for(let i=0;i<7;i++){const index=this.listTop+i;if(index>=this.optionCount())break;
          const button=add('',3,117+39*i,419,35,index,()=>{this.subIndex=index;this.draw();this.renderOptions();this.confirm();});
          button.className='startup-gallery panel-row';button.setAttribute('aria-label','播放音乐 '+(index+1));
        }
      }else{
        this.extraEntries().forEach((clip,index)=>{
          const button=add(clip.title,70,105+53*index,350,44,index,()=>{this.subIndex=index;this.confirm();});
          button.className='startup-film-row';button.setAttribute('aria-label','播放'+clip.title);
        });
      }
    }
    this.updateOptionPositions();
  }
  updateOptionPositions(){
    for(const node of this.$('startupOptions').children??[]){
      const plaque=node.classList.contains('startup-plaque');
      node.style.transform=`translateX(${plaque?(this.plaqueX[Number(node.dataset.row)]??450)-450:this.panelX}px)`;
      if(node.tagName==='BUTTON')node.disabled=this.pending||this.isBusy()||Boolean(this.rotation)||(plaque?Boolean(this.submenu):this.panelX!==0);
    }
  }
  async confirm(){
    if(!this.ctx||this.pending||this.isBusy()||this.rotation||this.sequence.stage!=='menu')return;
    if(!this.submenu){
      if(this.selected===1){this.cue('confirm');await this.run(this.onNew);return;}
      if(this.selected===3){
        if(this.plaqueIndex===1&&this.allowResume){this.cue('confirm');this.onResume();}
        else this.status('可关闭此浏览器标签页。Esc可继续留在主菜单。');
        return;
      }
      this.submenu=['read',null,'extras'][this.selected];this.subIndex=0;this.listTop=0;this.panelType=this.submenu;this.cue('open');
      if(this.submenu==='extras')this.extraCategory='music';
      let refreshErrors;
      if(this.submenu==='read'&&this.refreshSaves){await this.run(async()=>{refreshErrors=await this.refreshSaves();});if(this.sequence.stage!=='menu'||this.submenu!=='read')return;}
      this.draw();this.renderOptions();this.updateButtons();
      if(this.submenu==='extras')this.status(this.extraCategories().length>1?'左右切换特典，上下选择，空格播放，Esc返回。':'上下选择音乐，空格播放，Esc返回主菜单。');
      if(this.submenu==='read'&&!this.getSave()&&!refreshErrors?.length)this.status('尚无重制存档；可从侧栏导入重制存档，Esc返回。');
      return;
    }
    if(this.submenu==='read'){
      if(this.panelX!==0)return;
      const save=this.getSave();if(!save){this.cue('cancel');return;}
      this.cue('confirm');await this.run(()=>this.onLoad(save,this.saveEntries()[this.subIndex].slot));
    }else if(this.submenu==='extras'&&this.panelX===0){
      const entry=this.extraEntries()[this.subIndex];
      if(!entry)return;
      this.cue('confirm');
      if(this.extraCategory==='music'){
        this.menuTrack=entry.clip??entry;this.audio.setMusic(this.menuTrack);
        this.log({type:'startup-gallery-play',index:this.subIndex,clip:this.menuTrack});
      }else this.playBonus(entry);
    }
  }
  playBonus(clip){
    if(this.bonusClip)return;
    this.bonusClip=clip;
    this.audio.suspend();
    this.$('startupOptions').hidden=true;
    this.bonusPanel.hidden=false;
    this.$('startupBonusTitle').textContent=clip.title;
    const video=this.bonusVideo;
    video.hidden=false;
    video.src=clip.url;
    this.syncVideoAudio();
    video.onended=()=>this.finishBonus();
    video.onerror=()=>this.finishBonus('影片加载失败');
    this.$('startupBonusBack').focus({preventScroll:true});
    this.log({type:'startup-bonus-play',category:this.extraCategory,url:clip.url});
    video.play()?.catch(error=>{if(this.bonusClip===clip&&error.name!=='AbortError')this.finishBonus('影片播放失败');});
  }
  finishBonus(message){
    if(!this.bonusClip)return;
    this.bonusClip=null;
    this.stopMedia(this.bonusVideo);
    this.bonusPanel.hidden=true;
    this.audio.setMusic(this.menuTrack);
    this.draw();
    this.renderOptions();
    this.root.focus({preventScroll:true});
    if(message)this.status(message,true);
  }
  async run(action){
    const epoch=this.sequence.epoch;this.pending=true;this.updateButtons();this.updateOptionPositions();
    try{await action();}catch(error){this.status(error.message,true);this.log({type:'startup-action-failed',error:error.message});}
    finally{if(this.sequence.epoch===epoch){this.pending=false;this.updateButtons();this.updateOptionPositions();}}
  }
}
