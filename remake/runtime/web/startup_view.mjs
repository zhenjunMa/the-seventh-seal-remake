import {drawImageRegion} from './core/resources/image_regions.mjs';
import {mixAudioVolume} from './core/resources/audio.mjs';
import {drawingContext} from './phaser/rendering/recorded_surface.mjs';
import {StartupSequence} from './core/ui/startup.mjs';
import {appendSavePreview} from './save_preview_view.mjs';
import {renderSaveSlotText} from './save_slot_view.mjs';
import {bakeHelpWheelFrame} from './startup_help_label.mjs';
import {bakeStartupPlaque,helpSections,loadHelpArtwork,StartupHelpView} from './startup_help_view.mjs';

const labels=['游戏读取','开始游戏','特典','系统'];
const buttonIds=['menuLoad','menuNew','menuExtras','menuHelp'];
const quitPlaqueIndex=helpSections.length;
const visibleSaveRows=3;
const extras=[
  {key:'music',label:'音乐欣赏',frame:0,selected:'menuspecial00',normal:'menuspecial01'},
  {key:'showcase',label:'精彩画面',frame:1,selected:'menuspecial10',normal:'menuspecial11'},
  {key:'animation',label:'动画欣赏',frame:2,selected:'menuspecial20',normal:'menuspecial21'},
];
const extraRows={x:3,y:117,width:419,height:35,stepY:39,count:7};

// The view owns media, menu focus and transient animation. World replacement
// remains in the session controller and only happens after an explicit confirm.
export class StartupView {
  static async create(options) {
    const view=new StartupView(options);
    await view.prepareMenu(options.manifest);
    return view;
  }
  async prepareMenu(manifest) {
    const notice=this.$('startupReleaseNotice');
    if(notice){
      const ink=notice.ownerDocument.createElement('canvas');
      const {width,height}=this.textRenderer.paint(ink,notice.textContent,{fontSize:10,bold:true,foreground:'#fff4d6',shadow:'#1a0d04',composite:false});
      const scale=ink.gpuPixelScale??1,padX=10,padY=2,boxW=width+padX*2,boxH=height+padY*2;
      const banner=notice.ownerDocument.createElement('canvas');
      banner.width=boxW*scale;banner.height=boxH*scale;banner.gpuPixelScale=scale;banner.gpuRasterRevision=1;
      const ctx=banner.getContext('2d');
      ctx.scale(scale,scale);
      ctx.fillStyle='rgba(12,8,6,0.62)';
      ctx.beginPath();ctx.roundRect(0.5,0.5,boxW-1,boxH-1,3);ctx.fill();
      ctx.strokeStyle='rgba(255,232,176,0.28)';ctx.lineWidth=1;ctx.stroke();
      ctx.drawImage(ink,padX,padY,width,height);
      this.releaseNotice={ink:banner,x:Math.round((this.canvas.width-boxW)/2),y:86-padY};
    }
    this.manifest=manifest;
    const assets=manifest.assets;
    this.backgroundIndex=Math.floor(Math.random()*assets.menuback.frames.length);
    const frames=Object.entries(assets).flatMap(([key,asset])=>key==='menuback'?[asset.frames[this.backgroundIndex]]:asset.frames);
    await Promise.all(frames.map(async frame=>this.images.set(frame.path,await this.image(frame.path))));
    const sourceFor=frame=>this.images.get(frame.path);
    const hintSource=sourceFor(assets.menuhlp30.frames[0]);
    const helpPlaqueKeys=['menusub2','menusub22'];
    const helpPlaqueSources={
      menusub2:[...assets.menusub2.frames,assets.menusub3.frames[0]],
      menusub22:[...assets.menusub22.frames,assets.menusub32.frames[0]],
    };
    // 图集前五行是选中态，后五行按相同顺序排列未选中态。
    const menuPlaques=['menusub0','menusub1','menusub2','menusub02','menusub12','menusub22'].flatMap(key=>assets[key].frames);
    const [wheelFace,helpPatches,menuPatches,hintArtwork]=await Promise.all([
      loadHelpArtwork(this.image,assets.menubtn.frames.map(sourceFor),'help-wheel-label-1x.png','help-wheel-label.png'),
      loadHelpArtwork(this.image,helpPlaqueKeys.flatMap(key=>helpPlaqueSources[key].map(sourceFor)),'help-plaques.png','help-plaques-2x.png'),
      menuPlaques.some(frame=>sourceFor(frame).pixelScale>1)?this.image('/content/startup/menu-plaques-2x.png').catch(()=>null):null,
      loadHelpArtwork(this.image,[hintSource],'help-hint.png','help-hint-2x.png'),
    ]);
    this.helpHint=hintArtwork(hintSource);
    this.helpHint.gpuPixelScale=this.helpHint.width/hintSource.width;
    for(const [index,frame] of assets.menubtn.frames.entries()){
      const source=sourceFor(frame);
      this.images.set(frame.path,bakeHelpWheelFrame(source,wheelFace(source),index));
    }
    this.helpPlaques={};
    const helpRowCount=helpSections.length+1;
    for(const [state,key] of helpPlaqueKeys.entries()){
      this.helpPlaques[key]=helpPlaqueSources[key].map((frame,index)=>{
        const source=sourceFor(frame);
        return bakeStartupPlaque(source,helpPatches(source),index+state*helpRowCount);
      });
    }
    if(menuPatches){
      for(const [row,frame] of menuPlaques.entries()){
        const source=sourceFor(frame);
        if(source.pixelScale>1)this.images.set(frame.path,bakeStartupPlaque(source,menuPatches,row));
      }
    }
    this.ctx??=drawingContext(this.canvas);
    if(this.sequence.stage==='menu')this.changeStage(this.sequence.snapshot());
  }
  constructor({manifest,media,$,image,audio,initialAudioChannels,onNew,onLoad,onQuit,onStage,getSave,getSaves,refreshSaves,loadHelpResources,loadHelpText,onChangeHd,onChangeQuestGuide,onChangeWindowedMode,getSaveLocation,onChooseSaveLocation,onResetSaveLocation,refreshSaveLocation,isBusy=()=>false,status,log}) {
    Object.assign(this,{manifest,media,$,image,audio,initialAudioChannels,onNew,onLoad,onQuit,onStage,refreshSaves,loadHelpResources,isBusy,status,log});
    this.readSaves=getSaves??(()=>{const summary=getSave?.();return summary?[{slot:'manual',label:'普通存档',summary}]:[];});
    this.root=$('startMenu');this.canvas=$('startupCanvas');this.ctx=manifest?drawingContext(this.canvas):null;
    this.video=$('startupVideo');this.pressVideo=$('startupPressVideo');
    this.videoCanvas=$('startupVideoCanvas');
    this.videoCtx=this.videoCanvas?.getContext?.('2d',{alpha:false})??null;
    this.videoFrameCancel=null;
    this.bonusVideo=$('startupBonusVideo');
    this.helpView=new StartupHelpView({$,loadText:loadHelpText,onChangeHd,onChangeQuestGuide,onChangeWindowedMode,getSaveLocation,onChooseSaveLocation,onResetSaveLocation,refreshSaveLocation});
    this.extraCategories=extras.filter(({key})=>key==='music'||media.extras?.[key]?.length);
    this.images=new Map();this.pending=false;
    this.sequence=new StartupSequence(snapshot=>this.changeStage(snapshot));
    this.root.addEventListener('pointerdown',event=>{
      if(this.sequence.stage==='menu')return;
      if(this.sequence.pointer(event.button)){event.preventDefault();event.stopPropagation();}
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
    this.resizeObserver=new ResizeObserver(()=>this.resize());this.resizeObserver.observe(this.root);
  }
  assetImage(key,index){
    const frame=this.manifest.assets[key]?.frames[index];
    return frame&&this.images.get(frame.path);
  }
  asset(key,index=0,x=0,y=0){
    const image=this.assetImage(key,index);if(image)drawImageRegion(this.ctx,image,x,y);
  }
  announce(text){this.$('startupAnnouncement').textContent=text;}
  resize(){const rect=this.root.getBoundingClientRect();this.root.style.setProperty('--startup-scale',String(Math.min(rect.width/640,rect.height/480)));}
  start(){this.sequence.start();}
  showMenu(){this.sequence.enter('menu');}
  hide(){this.sequence.close();}
  get activeVideo(){return this.bonusPlayback?this.bonusVideo:this.sequence.stage==='openpress'?this.pressVideo:this.video;}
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
  cancelVideoPresentation(){
    if(this.videoFrameCancel){this.videoFrameCancel();this.videoFrameCancel=null;}
  }
  clearVideoCanvas(){
    if(!this.videoCtx)return;
    this.videoCtx.fillStyle='#000';
    this.videoCtx.fillRect(0,0,640,480);
  }
  drawVideoFrame(video){
    const ctx=this.videoCtx;
    if(!ctx||!video)return false;
    const width=video.videoWidth,height=video.videoHeight;
    if(!width||!height)return false;
    const scale=Math.min(640/width,480/height);
    const drawWidth=Math.round(width*scale),drawHeight=Math.round(height*scale);
    const x=Math.round((640-drawWidth)/2),y=Math.round((480-drawHeight)/2);
    if(x>0||y>0||drawWidth<640||drawHeight<480){ctx.fillStyle='#000';ctx.fillRect(0,0,640,480);}
    ctx.drawImage(video,0,0,width,height,x,y,drawWidth,drawHeight);
    return true;
  }
  presentVideo(video,epoch,{onFirstFrame=null}={}){
    this.cancelVideoPresentation();
    if(!video)return;
    let active=true,presented=false;
    let rvfcHandle=null,rafHandle=null;
    const finishFirst=()=>{
      if(presented)return;
      presented=true;
      onFirstFrame?.();
    };
    const stop=()=>{
      active=false;
      if(rvfcHandle!==null&&typeof video.cancelVideoFrameCallback==='function'){
        video.cancelVideoFrameCallback(rvfcHandle);
        rvfcHandle=null;
      }
      if(rafHandle!==null&&typeof cancelAnimationFrame==='function'){
        cancelAnimationFrame(rafHandle);
        rafHandle=null;
      }
    };
    this.videoFrameCancel=stop;
    const paint=()=>{
      if(!active||this.sequence.epoch!==epoch)return false;
      if(!this.drawVideoFrame(video))return false;
      finishFirst();
      return true;
    };
    if(typeof video.requestVideoFrameCallback==='function'){
      const onFrame=()=>{
        rvfcHandle=null;
        if(!active||this.sequence.epoch!==epoch)return;
        paint();
        if(active&&this.sequence.epoch===epoch)rvfcHandle=video.requestVideoFrameCallback(onFrame);
      };
      rvfcHandle=video.requestVideoFrameCallback(onFrame);
    }else if(typeof requestAnimationFrame==='function'){
      const onRaf=()=>{
        rafHandle=null;
        if(!active||this.sequence.epoch!==epoch)return;
        if(video.readyState>=(video.HAVE_CURRENT_DATA??2))paint();
        if(active&&this.sequence.epoch===epoch)rafHandle=requestAnimationFrame(onRaf);
      };
      rafHandle=requestAnimationFrame(onRaf);
    }else if(onFirstFrame){
      const reveal=()=>{
        if(!active||this.sequence.epoch!==epoch)return;
        video.onloadeddata=null;
        paint();
        finishFirst();
      };
      video.onloadeddata=reveal;
      if(video.readyState>=(video.HAVE_CURRENT_DATA??2))reveal();
    }
  }
  changeStage({stage,epoch}) {
    if(this.bonusPlayback){this.bonusPlayback=null;this.stopMedia(this.bonusVideo);}
    this.cancelVideoPresentation();
    if(stage!=='openpress'){
      this.stopMedia(this.video);
      this.stopMedia(this.pressVideo);
    }
    const waitingForMenu=stage==='menu'&&!this.ctx;
    this.pending=false;this.rotation=null;this.root.hidden=stage==='closed'||waitingForMenu;
    this.root.dataset.stage=waitingForMenu?'menu-loading':stage;
    if(stage==='closed'){if(this.videoCanvas)this.videoCanvas.hidden=true;return;}
    if(waitingForMenu){if(this.videoCanvas)this.videoCanvas.hidden=true;this.onStage('menu-loading');return;}
    this.onStage(stage);
    this.resize();this.root.focus({preventScroll:true});
    const isMenu=stage==='menu';this.canvas.hidden=!isMenu;
    if(this.videoCanvas)this.videoCanvas.hidden=isMenu;
    this.$('startupButtons').hidden=!isMenu;this.$('startupOptions').hidden=true;
    this.helpView.show(null);
    if(isMenu){
      this.selected=0;this.frame=0;this.plaqueIndex=0;this.submenu=null;this.subIndex=0;this.listTop=0;
      this.extra=extras[0];this.panelX=-432;this.panelType=null;this.helpX=-432;this.plaqueX=[640,690,740,790];this.lastTick=performance.now();
      this.rotation={from:0,to:1,started:performance.now(),direction:1};
      this.menuTrack=this.manifest.audio.music;this.audio.setMusic(this.menuTrack);
      this.announce(labels[0]);this.draw();this.renderOptions();this.updateButtons();
      this.log({type:'startup-main-menu',background:this.backgroundIndex});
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
      // Keep the final preopenpress frame on the shared canvas until openpress
      // presents its first live frame, avoiding both black drops and Windows
      // hardware video overlay switches.
      this.drawVideoFrame(this.video);
      if(!video.src)video.src=clip.url;
      if(video.error){video.onerror();return;}
      this.presentVideo(video,epoch,{onFirstFrame:()=>this.stopMedia(this.video)});
    }else{
      this.clearVideoCanvas();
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
      this.presentVideo(video,epoch);
    }
    this.announce(stage==='gametitle'?'片头电影，Esc跳过':stage==='preopenpress'?'启动提示过渡':'按空格进入主菜单');
    this.log({type:'startup-media-enter',stage,source:clip.source,url:clip.url,loop:video.loop});
    video.play().catch(error=>{if(error.name!=='AbortError')this.sequence.fail(epoch);});
  }
  syncVideoAudio(){
    const video=this.activeVideo,channels=this.audio?.snapshot().channels??this.initialAudioChannels;
    if(channels){
      video.muted=channels.master.muted||channels.music.muted;
      video.volume=mixAudioVolume(channels,'music');
    }
  }
  cue(name){const id=this.manifest.audio.cues[name];if(id)this.audio.playClip(id);}
  closeSubmenu(){
    if(!this.submenu)return;
    this.cue('cancel');this.submenu=null;
    this.draw();this.renderOptions();this.updateButtons();
    this.announce(labels[this.selected]);
    this.root.focus({preventScroll:true});
  }
  showHelpPage(index){
    this.plaqueIndex=index;this.submenu='help';this.panelType='help';
    this.draw();this.renderOptions();this.updateButtons();
    this.helpView.focus(index);
    this.announce(helpSections[index]+'，按 Esc 返回。');
  }
  select(index){
    if(this.submenu||this.rotation||index===this.selected)return;
    this.cue('rotate');this.rotation={from:this.frame,to:1+index*9,started:performance.now(),direction:(index-this.selected+4)%4<=2?1:-1};
    this.selected=index;this.plaqueIndex=0;this.helpX=-432;this.plaqueX=[640,690,740,790];this.lastTick=performance.now();
    this.announce(labels[index]);this.renderOptions();this.updateButtons();
  }
  key(key,repeat=false){
    if(this.sequence.stage==='closed')return false;
    if(this.bonusPlayback){
      if(key==='Escape'&&!repeat)this.finishBonus(this.bonusPlayback);
      return true;
    }
    if(this.sequence.stage!=='menu')return this.sequence.key(key,repeat);
    if(!this.ctx||repeat||this.pending||this.isBusy()||this.rotation)return true;
    if(key==='Escape'){
      if(this.submenu==='help'&&this.plaqueIndex===helpSections.length-1&&this.helpView.exitSettings()){
        this.cue('cancel');
        return true;
      }
      this.closeSubmenu();return true;
    }
    if(this.submenu){
      if(this.submenu==='help'){
        const settingsResult=this.plaqueIndex===helpSections.length-1?this.helpView.settingsKey(key):false;
        if(settingsResult){
          if(settingsResult==='move'||settingsResult==='confirm'||settingsResult==='cancel')this.cue(settingsResult);
        }else if(key==='ArrowUp'||key==='ArrowDown'){
          const next=Math.max(0,Math.min(helpSections.length-1,this.plaqueIndex+(key==='ArrowUp'?-1:1)));
          if(next!==this.plaqueIndex){this.cue('move');this.showHelpPage(next);}
        }else if(key===' '&&this.helpView.advanceNotes()){
          // 重制说明还有下一页时，空格只翻页，不关闭面板。
        }else if(key===' '){
          this.closeSubmenu();
        }
        return true;
      }
      if(this.submenu==='read'&&['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(key)){
        const next={ArrowUp:this.subIndex-1,ArrowDown:this.subIndex+1,PageUp:this.subIndex-visibleSaveRows,PageDown:this.subIndex+visibleSaveRows,Home:0,End:this.optionCount()-1}[key];
        this.selectRead(next);
      }
      else if(this.submenu==='extras'&&['ArrowUp','ArrowDown'].includes(key)){
        const next=Math.max(0,Math.min(this.optionCount()-1,this.subIndex+(key==='ArrowUp'?-1:1)));
        if(next!==this.subIndex){
          this.subIndex=next;
          if(this.extra.key==='music')this.listTop=this.galleryTop(next);
          this.cue('move');this.draw();this.renderOptions();
        }
      }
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
    // Transparent hit targets follow the visible plaques after each rotation.
    const spots=[{x:440,y:380,w:95,h:85},{x:540,y:367,w:80,h:75},{x:525,y:333,w:65,h:35},{x:465,y:340,w:62,h:35}];
    buttonIds.forEach((id,index)=>{const button=this.$(id),spot=spots[(index-this.selected+4)%4];
      Object.assign(button.style,{left:spot.x+'px',top:spot.y+'px',width:spot.w+'px',height:spot.h+'px'});
      button.tabIndex=-1;button.disabled=this.pending||this.isBusy()||Boolean(this.rotation)||Boolean(this.submenu);
      button.setAttribute('aria-pressed',String(index===this.selected));
      if(id==='menuHelp')button.setAttribute('aria-expanded',String(this.submenu==='help'));
    });
  }
  draw(){
    const c=this.ctx;c.clearRect(0,0,640,480);c.fillStyle='#000';c.fillRect(0,0,640,480);
    this.asset('menuback',this.backgroundIndex);
    if(this.releaseNotice)drawImageRegion(c,this.releaseNotice.ink,this.releaseNotice.x,this.releaseNotice.y);
    this.asset('menubtn',this.frame,420,320);
    for(let i=0;i<this.plaqueCount();i++){
      const x=this.plaqueX?.[i]??450,y=100+50*i;
      if(this.selected===3){
        const key=i===this.plaqueIndex?'menusub2':'menusub22';
        const image=this.helpPlaques?.[key]?.[i];
        if(image)drawImageRegion(c,image,x,y);
        continue;
      }
      const frame=this.selected===2?this.extraCategories[i].frame:i;
      this.asset('menusub'+this.selected+(i===this.plaqueIndex?'':'2'),frame,x,y);
    }
    const helpFrame=this.selected===2?this.extraCategories[this.plaqueIndex].frame:this.plaqueIndex;
    const hint=this.selected===3
      ?(this.plaqueIndex===quitPlaqueIndex?this.assetImage('menuhlp30',0):this.helpHint)
      :this.assetImage('menuhlp'+this.selected+helpFrame,0);
    if(hint)drawImageRegion(c,hint,this.helpX??0,400);
    if(this.submenu==='help')this.helpView.drawBoard(c,this.panelX);
    if(this.panelType==='read'&&this.panelX>-432){
      this.asset('menulbk',0,this.panelX-8,60);
      const row=this.subIndex-this.listTop,layout=this.manifest.layout?.read;
      const y=layout?.selection_y?.[row];
      if(this.submenu==='read'&&y!==undefined&&this.visibleSaves()[row])
        this.asset('menulbx',0,this.panelX+layout.selection_x,y);
    }
    if(this.panelType==='extras'&&this.panelX>-432){
      this.asset('specialback',0,this.panelX-8,70);
      if(this.extra.key==='music')this.asset('menuspecial30',this.subIndex<18?0:1,this.panelX+16,60);
      this.visibleExtraEntries().forEach((_,row)=>{
        const index=this.listTop+row;
        this.asset(index===this.subIndex?this.extra.selected:this.extra.normal,index,this.panelX+extraRows.x,extraRows.y+extraRows.stepY*row);
      });
    }
    this.root.dataset.selection=['read','start','special','help'][this.selected];
    this.root.dataset.submenu=this.submenu??'';this.root.dataset.frame=String(this.frame);
  }
  plaqueCount(){
    if(this.selected===2)return this.extraCategories.length;
    if(this.selected===3)return helpSections.length+1;
    return 1;
  }
  galleryTop(index){return index<18?Math.max(0,Math.min(11,index-3)):Math.max(18,Math.min(23,index-3));}
  extraEntries(){
    const {key}=this.extra;
    return key==='music'?this.manifest.audio.gallery??[]:this.media.extras[key];
  }
  visibleExtraEntries(){return this.extraEntries().slice(this.listTop,this.listTop+extraRows.count);}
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
  optionCount(){return this.submenu==='read'?this.saveEntries().length:this.submenu==='extras'?this.extraEntries().length:0;}
  renderOptions(){
    const holder=this.$('startupOptions');holder.replaceChildren();holder.hidden=false;
    this.helpView.show(this.submenu==='help'?this.plaqueIndex:null);
    const add=(x,y,w,h,index,handler)=>{const button=document.createElement('button');button.type='button';button.tabIndex=-1;
      button.setAttribute('aria-current',String(index===this.subIndex));Object.assign(button.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
      button.onclick=handler;holder.append(button);return button;};
    const help=this.selected===3;
    const captions=this.selected===2?this.extraCategories.map(({label})=>label):help?[...helpSections,'离开游戏']:[labels[this.selected]];
    for(let i=0;i<this.plaqueCount();i++){
      const helpTab=help&&i<quitPlaqueIndex;
      const button=add(450,100+50*i,184,51,i,()=>{
        if(this.submenu==='help'&&helpTab){
          if(this.plaqueIndex!==i){this.cue('move');this.showHelpPage(i);}
          return;
        }
        if(this.submenu)return;
        if(this.plaqueIndex!==i)this.helpX=-432;
        this.plaqueIndex=i;this.confirm();
      });
      button.setAttribute('aria-current',String(i===this.plaqueIndex));
      button.setAttribute('aria-label','确认'+captions[i]);button.className=helpTab?'startup-plaque startup-help-plaque':'startup-plaque';button.dataset.row=String(i);
    }
    if(this.submenu==='read'){
      const entries=this.saveEntries();
      const selectionY=this.manifest.layout?.read?.selection_y;
      for(const [row,entry] of this.visibleSaves().entries()){const index=this.listTop+row,summary=entry.summary;
        const selected=index===this.subIndex;
        const frameTop=selectionY?.[row]??81+107*row;
        // 两种边框的内框同高，选中边框的内框上移了 1 像素。
        const textTop=frameTop+(selected?16:17);
        const button=add(147,textTop,265,76,index,()=>{this.subIndex=index;this.draw();this.renderOptions();this.confirm();});button.className='startup-save panel-row';
        renderSaveSlotText(button,{label:entry.label,summary,textRenderer:this.textRenderer,foreground:selected?'#ffff60':'#fff'});
        appendSavePreview(holder,summary,17,97+108*row);
      }
      if(!entries.length)this.announce('尚无重制存档，Esc返回');
    }else if(this.submenu==='extras'){
      this.visibleExtraEntries().forEach((entry,row)=>{
        const index=this.listTop+row;
        const button=add(extraRows.x,extraRows.y+extraRows.stepY*row,extraRows.width,extraRows.height,index,()=>{
          this.subIndex=index;this.draw();this.renderOptions();this.confirm();
        });
        button.className='startup-gallery panel-row';
        button.setAttribute('aria-label',this.extra.key==='music'?'播放音乐 '+(index+1):'播放 '+entry.title);
      });
    }
    this.updateOptionPositions();
  }
  updateOptionPositions(){
    this.helpView.root.style.transform=`translateX(${this.panelX}px)`;
    for(const node of this.$('startupOptions').children??[]){
      const plaque=node.classList.contains('startup-plaque');
      node.style.transform=`translateX(${plaque?(this.plaqueX[Number(node.dataset.row)]??450)-450:this.panelX}px)`;
      const helpTab=this.submenu==='help'&&node.classList.contains('startup-help-plaque');
      if(node.tagName==='BUTTON')node.disabled=this.pending||this.isBusy()||Boolean(this.rotation)||(plaque?Boolean(this.submenu)&&!helpTab:this.panelX!==0);
    }
  }
  async confirm(){
    if(!this.ctx||this.pending||this.isBusy()||this.rotation||this.sequence.stage!=='menu')return;
    if(!this.submenu){
      if(this.selected===1){this.cue('confirm');await this.run(this.onNew);return;}
      if(this.selected===3){
        if(this.plaqueIndex===quitPlaqueIndex){
          this.cue('confirm');
          if(this.onQuit)await this.run(this.onQuit);
          return;
        }
        const epoch=this.sequence.epoch;
        if(!this.helpView.resources)await this.run(async()=>{
          const [resources]=await Promise.all([this.loadHelpResources(),this.helpView.prepareText()]);
          this.helpView.resources=resources;
        });
        if(this.sequence.epoch!==epoch||!this.helpView.resources)return;
        this.cue('open');this.showHelpPage(this.plaqueIndex);return;
      }
      this.submenu=['read',null,'extras'][this.selected];this.subIndex=0;this.listTop=0;this.panelType=this.submenu;this.cue('open');
      if(this.submenu==='extras')this.extra=this.extraCategories[this.plaqueIndex];
      let refreshErrors;
      if(this.submenu==='read'&&this.refreshSaves){await this.run(async()=>{refreshErrors=await this.refreshSaves();});if(this.sequence.stage!=='menu'||this.submenu!=='read')return;}
      this.draw();this.renderOptions();this.updateButtons();
      if(this.submenu==='extras')this.status(this.extra.key==='music'?'上下选择音乐，空格播放，Esc返回主菜单。':'上下选择影片，空格播放，Esc返回主菜单。');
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
      if(this.extra.key==='music'){
        this.menuTrack=entry.clip??entry;this.audio.setMusic(this.menuTrack);
        this.log({type:'startup-gallery-play',index:this.subIndex,clip:this.menuTrack});
      }else this.playBonus(entry);
    }
  }
  playBonus(clip){
    const playback=Symbol();
    const video=this.bonusVideo;
    this.bonusPlayback=playback;this.pending=true;
    this.audio.setMusic(null);
    this.$('startupButtons').hidden=true;
    this.$('startupOptions').hidden=true;
    this.root.focus({preventScroll:true});
    this.announce(clip.title+'，Esc返回列表');
    video.hidden=false;video.src=clip.url;
    this.syncVideoAudio();
    video.onended=()=>this.finishBonus(playback);
    video.onerror=()=>this.finishBonus(playback,'影片加载失败');
    this.log({type:'startup-bonus-play',category:this.extra.key,url:clip.url});
    video.play()?.catch(error=>{if(error.name!=='AbortError')this.finishBonus(playback,'影片播放失败');});
  }
  finishBonus(playback,message){
    if(this.bonusPlayback!==playback)return;
    this.bonusPlayback=null;this.pending=false;
    this.stopMedia(this.bonusVideo);
    this.audio.setMusic(this.menuTrack);
    this.$('startupButtons').hidden=false;
    this.draw();this.renderOptions();this.updateButtons();
    this.root.focus({preventScroll:true});
    if(message)this.status(message,true);
  }
  async run(action){
    const epoch=this.sequence.epoch;this.pending=true;this.updateButtons();this.updateOptionPositions();
    try{await action();}catch(error){this.status(error.message,true);this.log({type:'startup-action-failed',error:error.message});}
    finally{if(this.sequence.epoch===epoch){this.pending=false;this.updateButtons();this.updateOptionPositions();}}
  }
}
