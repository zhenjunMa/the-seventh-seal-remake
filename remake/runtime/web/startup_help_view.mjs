import {drawImageRegion} from './core/resources/image_regions.mjs';
import {hdImagesEnabled,hdImagesPreference} from './core/resources/hd_images.mjs';
import {questGuidePreference} from './core/ui/quest_guide.mjs';
import {windowedModePreference} from './core/ui/window_mode.mjs';
import {dialoguePages,DialoguePlayback} from './core/ui/dialogue.mjs';

export const helpSections=['重制说明','游戏操作','游戏设置'];
const settingsIndex=helpSections.length-1;
const plaquePatchWidth=78,plaquePatchHeight=24;
const boardHeight=260;

export const remakeNotes=[
  '作者：B站 凌风郎少',
  '　　从小时候第一次接触「第七封印：魔神苏醒」到现在，我断断续续玩过好几次，但每次都因为各种各样的游戏问题没能通关。偶然看到有人借助 AI 重制老游戏，我便也想试一试。没想到，这竟让我第一次完整地体验了游戏的全部内容。与此同时，通过分析游戏数据，我也解开了多年来关于这款游戏的种种疑问。',
  '　　这个过程是快乐的，我也希望这份快乐能传递下去，免费分享给每一位喜欢「第七封印：魔神苏醒」的小伙伴。玩家永远是最幸福的。',
  '　　最后，向每一位愿意花时间重制老游戏、并免费分享的人致敬！',
].join('\n');
// 说明板一页放 9 行；超出时像剧情对话一样显示等待光标，按空格逐字显示下一页。
const notesLayout={width:338,height:190,lineHeight:21,hangPunctuation:true};
const notesCanvas={width:410,height:220,pad:2};
const notesInterval=40;

class RemakeNotesPager {
  constructor(node){
    this.node=node;
    this.source=document.createElement('span');this.source.className='sr-only';this.source.textContent=remakeNotes;
    this.canvas=document.createElement('canvas');this.canvas.className='startup-help-ink startup-help-notes';
    this.canvas.setAttribute('aria-hidden','true');
    node.replaceChildren(this.source,this.canvas);
    this.inks=new Map();this.raf=null;
  }
  prepare({textRenderer,bodyInk}){
    Object.assign(this,{textRenderer,bodyInk});
    const scale=hdImagesEnabled()?2:1;this.scale=scale;
    this.canvas.width=notesCanvas.width*scale;this.canvas.height=notesCanvas.height*scale;
    Object.assign(this.canvas.style,{width:notesCanvas.width+'px',height:notesCanvas.height+'px',margin:`-${notesCanvas.pad}px`});
    const measureLatin=word=>textRenderer.measure(word,bodyInk.fontSize);
    this.pages=dialoguePages(remakeNotes,{...notesLayout,fontHeight:bodyInk.fontSize,measureLatin});
  }
  get ready(){return Boolean(this.pages);}
  open(){
    if(!this.ready)return;
    this.playback=new DialoguePlayback(this.pages,{now:performance.now(),interval:notesInterval});
    // 打开时首页直接显示完整，后续页才逐字出现。
    this.playback.advance(performance.now());
    this.started=performance.now();this.loop();
  }
  close(){cancelAnimationFrame(this.raf);this.raf=null;this.playback=null;}
  advance(){
    const playback=this.playback;
    if(!playback||playback.complete&&playback.page===playback.pages.length-1)return false;
    playback.advance(performance.now());
    if(!this.raf)this.loop();
    return true;
  }
  loop(){
    const frame=now=>{
      if(!this.playback){this.raf=null;return;}
      this.draw(now);
      this.raf=requestAnimationFrame(frame);
    };
    this.draw(performance.now());
    this.raf=requestAnimationFrame(frame);
  }
  ink(char){
    let ink=this.inks.get(char);
    if(!ink){
      const canvas=document.createElement('canvas');
      ink={canvas,...this.textRenderer.paint(canvas,char,{...this.bodyInk,composite:false})};
      this.inks.set(char,ink);
    }
    return ink;
  }
  draw(now){
    const playback=this.playback,context=this.canvas.getContext('2d'),pad=notesCanvas.pad;
    context.setTransform(1,0,0,1,0,0);context.clearRect(0,0,this.canvas.width,this.canvas.height);
    context.setTransform(this.scale,0,0,this.scale,0,0);context.imageSmoothingEnabled=false;
    playback.tick(now);
    for(const run of playback.current.runs.slice(0,playback.revealed)){
      if(!run.text)continue;
      const ink=this.ink(run.text);
      drawImageRegion(context,ink.canvas,pad+run.x-1+ink.offsetX,pad+run.y-1+ink.offsetY);
    }
    if(playback.complete&&playback.page<playback.pages.length-1){
      const {bitmaps,interval,height}=this.wait,pen=playback.current.pen;
      const index=Math.floor((now-this.started)/interval)%bitmaps.length;
      drawImageRegion(context,bitmaps[index],pad+pen.x+2,pad+pen.y+this.bodyInk.fontSize-height);
    }
    this.node.dataset.page=String(playback.page);this.node.dataset.pages=String(playback.pages.length);
  }
}

function paintInk(node,text,renderer,style){
  let canvas=node.querySelector('.startup-help-ink');
  if(!canvas){
    canvas=document.createElement('canvas');
    canvas.className='startup-help-ink';
    canvas.setAttribute('aria-hidden','true');
    const source=document.createElement('span');source.className='sr-only';
    node.replaceChildren(source,canvas);
  }
  node.firstElementChild.textContent=text;
  renderer.paint(canvas,text,{...style,composite:false});
}

export async function loadStartupHelpText(json,textRenderer){
  const dialogue=await json('data/dialogue_ui.json');
  const {font_height,character_step}=dialogue.ordinary;
  const bodyInk={...dialogue.colors.party,fontSize:font_height,advanceOverride:character_step,hdShadow:null,shadowOffsets:[[1,1]]};
  return {textRenderer,bodyInk,keyInk:bodyInk};
}

export async function loadHelpArtwork(image,sources,ordinaryFile,hdFile){
  const isHd=source=>(source.pixelScale??1)>1;
  const load=file=>image('/content/startup/'+file);
  // 高清包可以逐帧回退，面板文字应跟随实际载入的底图。
  const hd=sources.some(isHd)?await load(hdFile).catch(()=>null):null;
  const ordinary=!hd||sources.some(source=>!isHd(source))?await load(ordinaryFile):null;
  return source=>isHd(source)&&hd?hd:ordinary;
}

export function bakeStartupPlaque(source,patches,row){
  const pixelScale=source.pixelScale??1;
  const image=document.createElement('canvas');
  image.width=source.width*pixelScale;
  image.height=source.height*pixelScale;
  image.gpuPixelScale=pixelScale;
  const context=image.getContext('2d');
  context.scale(pixelScale,pixelScale);
  context.imageSmoothingEnabled=false;
  drawImageRegion(context,source,0,0);

  const patchScale=patches.width/plaquePatchWidth;
  context.globalCompositeOperation='source-atop';
  drawImageRegion(context,patches,0,row*plaquePatchHeight*patchScale,patches.width,plaquePatchHeight*patchScale,
    52,14,plaquePatchWidth,plaquePatchHeight);
  image.gpuRasterRevision=1;
  return image;
}

export async function loadStartupHelpResources(json,image){
  const [dialogue,operation]=await Promise.all([json('data/dialogue_ui.json'),json('data/operation_menu.json')]);
  const system=operation.menus.find(menu=>menu.id==='game005_2');
  const widget=system.widgets.find(widget=>widget.name==='CBTN01');
  const wait=dialogue.resources.wait1;
  const [board,hdMark,waitBitmaps]=await Promise.all([
    image(dialogue.resources.board.frames[0].image),
    image(widget.active_images.at(-1)),
    Promise.all(wait.frames.map(frame=>image(frame.image))),
  ]);
  return {board,hdMark,wait:{bitmaps:waitBitmaps,interval:wait.interval_ms,height:wait.height}};
}

function formatShortSavePath(fullPath){
  if(!fullPath)return '选择';
  const parts=fullPath.split(/[\\/]+/).filter(Boolean);
  if(parts.length<=1)return fullPath;
  const leaf=parts.at(-1);
  if(parts.length>=2){
    const parent=parts.at(-2);
    const pair=`…/${parent}/${leaf}`;
    if(pair.length<=22)return pair;
  }
  return `…/${leaf}`;
}

export class StartupHelpView {
  constructor({$,loadText,onChangeHd,onChangeQuestGuide,onChangeWindowedMode,getSaveLocation,onChooseSaveLocation,onResetSaveLocation,refreshSaveLocation}){
    this.root=$('startupHelp');
    this.root.style.height=`${boardHeight}px`;
    this.pages=[$('startupRemake'),$('startupControls'),$('startupSettings')];
    this.settingRows=[...this.pages[settingsIndex].querySelectorAll('.startup-setting-row')];
    this.hdButton=$('startupHelpHd');
    this.hdMark=$('startupHelpHdMark');
    this.hdState=$('startupHelpHdState');
    this.questGuideButton=$('startupHelpQuestGuide');
    this.questGuideMark=$('startupHelpQuestGuideMark');
    this.questGuideState=$('startupHelpQuestGuideState');
    this.windowedButton=$('startupHelpWindowed');
    this.windowedMark=$('startupHelpWindowedMark');
    this.windowedState=$('startupHelpWindowedState');
    this.saveDirButton=$('startupHelpSaveDir');
    this.saveDirValue=$('startupHelpSaveDirValue');
    this.notes=new RemakeNotesPager(this.pages[0]);this.visiblePage=null;
    this.settingsActive=false;this.settingIndex=0;
    this.loadText=loadText;this.onChangeHd=onChangeHd;this.onChangeQuestGuide=onChangeQuestGuide;
    this.onChangeWindowedMode=onChangeWindowedMode;
    this.getSaveLocation=getSaveLocation;
    this.onChooseSaveLocation=onChooseSaveLocation;
    this.onResetSaveLocation=onResetSaveLocation;
    this.refreshSaveLocation=refreshSaveLocation;
    this.settingRows.forEach((row,index)=>{
      row.onclick=()=>{
        this.enterSettings(index);
        if(index===0)this.onChangeHd(!hdImagesPreference());
        else if(index===1)this.onChangeQuestGuide?.(!questGuidePreference());
        else if(index===2)this.onChangeWindowedMode?.(!windowedModePreference());
        else this.onChooseSaveLocation?.();
      };
      row.onpointerenter=()=>{
        if(!this.settingsActive||this.settingIndex===index)return;
        this.settingIndex=index;
        this.syncSettingsSelection(true);
      };
    });
  }
  prepareText(){
    if(!this.loadText)return;
    this.textReady??=this.loadText().then(({textRenderer,bodyInk,keyInk})=>{
      const styles={body:bodyInk,key:keyInk};
      for(const node of this.root.querySelectorAll('[data-help-ink]')){
        paintInk(node,node.textContent,textRenderer,styles[node.dataset.helpInk]);
      }
      Object.assign(this,{textRenderer,bodyInk});
      this.notes.prepare({textRenderer,bodyInk});
    }).catch(error=>{this.textReady=null;throw error;});
    return this.textReady;
  }
  show(index){
    this.root.hidden=index===null;
    this.pages.forEach((page,pageIndex)=>{page.hidden=pageIndex!==index;});
    if(index!==this.visiblePage){
      this.visiblePage=index;
      if(index===0&&this.resources){this.notes.wait=this.resources.wait;this.notes.open();}
      else this.notes.close();
    }
    if(index===settingsIndex){
      this.settingsActive=false;this.settingIndex=0;
      this.refreshSettings();
      if(!this.getSaveLocation?.())this.refreshSaveLocation?.();
    }else{
      this.settingsActive=false;
      this.syncSettingsSelection(false);
    }
  }
  // 空格先用于翻阅重制说明；已到最后一页时返回 false，由主菜单关闭面板。
  advanceNotes(){return this.visiblePage===0&&this.notes.advance();}
  activeSettingButton(){
    if(this.settingIndex===0)return this.hdButton;
    if(this.settingIndex===1)return this.questGuideButton;
    if(this.settingIndex===2)return this.windowedButton;
    return this.saveDirButton;
  }
  syncSettingsSelection(moveFocus=false){
    this.settingRows.forEach((row,index)=>{
      row.dataset.selected=String(this.settingsActive&&index===this.settingIndex);
    });
    if(moveFocus){
      (this.settingsActive?this.activeSettingButton():this.root).focus({preventScroll:true});
    }
  }
  enterSettings(index=0){
    this.settingsActive=true;
    this.settingIndex=Math.max(0,Math.min(this.settingRows.length-1,index));
    this.syncSettingsSelection(true);
  }
  exitSettings(){
    if(!this.settingsActive)return false;
    this.settingsActive=false;
    this.syncSettingsSelection(true);
    return true;
  }
  focus(index){
    const target=index===settingsIndex&&this.settingsActive?this.activeSettingButton():this.root;
    target.focus({preventScroll:true});
  }
  drawBoard(context,x){
    const {board}=this.resources,{width,height}=board;
    // Keep the parchment's top and bottom borders at their original height.
    const top=22,bottom=18,y=(context.canvas.height-boardHeight)/2;
    drawImageRegion(context,board,0,0,width,top,x,y,width,top);
    drawImageRegion(context,board,0,top,width,height-top-bottom,x,y+top,width,boardHeight-top-bottom);
    drawImageRegion(context,board,0,height-bottom,width,bottom,x,y+boardHeight-bottom,width,bottom);
  }
  settingsKey(key){
    if(!this.settingsActive){
      if(key===' '){
        this.enterSettings(0);
        return 'confirm';
      }
      return false;
    }
    if(key==='ArrowDown'||key==='ArrowUp'){
      const next=Math.max(0,Math.min(this.settingRows.length-1,this.settingIndex+(key==='ArrowUp'?-1:1)));
      if(next!==this.settingIndex){
        this.settingIndex=next;
        this.syncSettingsSelection(true);
        return 'move';
      }
      return 'handled';
    }
    if(this.settingIndex===0){
      if(key==='ArrowLeft'){this.onChangeHd(false);return 'move';}
      if(key==='ArrowRight'){this.onChangeHd(true);return 'move';}
      if(key===' '){this.onChangeHd(!hdImagesPreference());return 'confirm';}
      return false;
    }
    if(this.settingIndex===1){
      if(key==='ArrowLeft'){this.onChangeQuestGuide?.(false);return 'move';}
      if(key==='ArrowRight'){this.onChangeQuestGuide?.(true);return 'move';}
      if(key===' '){this.onChangeQuestGuide?.(!questGuidePreference());return 'confirm';}
      return false;
    }
    if(this.settingIndex===2){
      if(key==='ArrowLeft'){this.onChangeWindowedMode?.(false);return 'move';}
      if(key==='ArrowRight'){this.onChangeWindowedMode?.(true);return 'move';}
      if(key===' '){this.onChangeWindowedMode?.(!windowedModePreference());return 'confirm';}
      return false;
    }
    if(key===' '){
      this.onChooseSaveLocation?.();
      return 'confirm';
    }
    if(key==='Backspace'||key==='Delete'){
      const location=this.getSaveLocation?.();
      if(location&&!location.is_default){
        this.onResetSaveLocation?.();
        return 'cancel';
      }
      return 'handled';
    }
    return false;
  }
  paintSwitch(button,markCanvas,stateNode,enabled){
    button.setAttribute('aria-checked',String(enabled));
    paintInk(stateNode,enabled?'开':'关',this.textRenderer,this.bodyInk);
    if(enabled){
      const mark=this.resources.hdMark,scale=mark.pixelScale??1;
      const size=mark.height,width=size-2;
      markCanvas.width=markCanvas.height=size*scale;
      const context=markCanvas.getContext('2d');
      context.imageSmoothingEnabled=false;
      // 原素材右侧还有文字，只取左边的红色对勾。
      drawImageRegion(context,mark,0,0,width,size,2*scale,0,width*scale,size*scale);
    }
  }
  refreshSettings(){
    if(!this.resources||this.pages[settingsIndex].hidden)return;
    this.paintSwitch(this.hdButton,this.hdMark,this.hdState,hdImagesPreference());
    if(this.questGuideButton)this.paintSwitch(this.questGuideButton,this.questGuideMark,this.questGuideState,questGuidePreference());
    if(this.windowedButton)this.paintSwitch(this.windowedButton,this.windowedMark,this.windowedState,windowedModePreference());
    const location=this.getSaveLocation?.();
    const isDefault=!location||location.is_default;
    if(isDefault){
      this.saveDirValue.classList.remove('is-path');
      paintInk(this.saveDirValue,'选择',this.textRenderer,this.bodyInk);
      this.saveDirButton.title=location?.path?`默认：${location.path}`:'选择存档位置';
    }else{
      this.saveDirValue.classList.add('is-path');
      this.saveDirValue.replaceChildren(document.createTextNode(formatShortSavePath(location.path)));
      this.saveDirButton.title=location.path;
    }
    this.syncSettingsSelection(false);
  }
}
