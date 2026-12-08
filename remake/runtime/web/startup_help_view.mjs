import {drawImageRegion} from './core/resources/image_regions.mjs';
import {hdImagesEnabled,hdImagesPreference} from './core/resources/hd_images.mjs';
import {createMenuTextRenderer} from './core/ui/menu_text.mjs';

export const helpSections=['重制说明','游戏操作','游戏设置'];
const settingsIndex=helpSections.length-1;
const settingInk={font:'requested_black19_mnu',foreground:'#fff87a',shadow:'#000'};
const hintInk={font:'dialogue13',foreground:'#dfd3af',shadow:null};
const plaquePatchWidth=78,plaquePatchHeight=24;

function paintInk(node,text,renderer,style){
  if(!renderer?.supports(text,style.font))return;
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

export async function loadStartupHelpText(json){
  const [dialogue,menu]=await Promise.all([json('data/dialogue_ui.json'),json('data/menu_fonts.json')]);
  const {fonts}=await json(dialogue.font_manifest);
  const {font_key,ascii_font_key,character_step}=dialogue.ordinary;
  const textRenderer=await createMenuTextRenderer({fonts:{
    [font_key]:fonts[font_key],
    [ascii_font_key]:fonts[ascii_font_key],
    dialogue13:fonts.dialogue13,
    requested_black19_mnu:menu.fonts.requested_black19_mnu,
  }});
  const ink={...dialogue.colors.party,advanceOverride:character_step,hdShadow:null,shadowOffsets:[[1,1]]};
  return {textRenderer,bodyInk:{...ink,font:font_key},keyInk:{...ink,font:ascii_font_key}};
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
  const checkbox=system.widgets.find(widget=>widget.name==='CBTN01');
  const [board,systemBase,checked]=await Promise.all([
    image(dialogue.resources.board.frames[0].image),
    image(system.composed),
    image(checkbox.active_images.at(-1)),
  ]);
  return {board,systemBase,checked,checkbox:checkbox.rect};
}

export class StartupHelpView {
  constructor({$,loadText,getMenuTextRenderer,onChangeHd,onClose}){
    this.root=$('startupHelp');
    this.pages=[$('startupRemake'),$('startupControls'),$('startupSettings')];
    this.hdButton=$('startupHelpHd');
    this.hdMark=$('startupHelpHdMark');
    this.hdState=$('startupHelpHdState');
    this.hdHint=$('startupHelpHdHint');
    this.back=$('startupHelpBack');
    this.loadText=loadText;this.getMenuTextRenderer=getMenuTextRenderer;this.onChangeHd=onChangeHd;
    this.hdButton.onclick=()=>this.onChangeHd(!hdImagesPreference());
    this.back.onclick=onClose;
  }
  prepareText(){
    if(!this.loadText)return;
    this.textReady??=this.loadText().then(({textRenderer,bodyInk,keyInk})=>{
      const styles={body:bodyInk,key:keyInk,setting:settingInk,hint:hintInk};
      for(const node of this.root.querySelectorAll('[data-help-ink]')){
        paintInk(node,node.textContent,textRenderer,styles[node.dataset.helpInk]);
      }
      this.textRenderer=textRenderer;
    }).catch(error=>{this.textReady=null;throw error;});
    return this.textReady;
  }
  paintResume(node,text,selected){
    paintInk(node,text,this.getMenuTextRenderer?.(),{
      font:selected?'requested_black19_mnu':'requested_black14_mnu',advanceOverride:selected?18:15,
      foreground:selected?'#fff':'#eee',shadow:'#080e09',
    });
  }
  show(index){
    this.root.hidden=index===null;
    this.pages.forEach((page,pageIndex)=>{page.hidden=pageIndex!==index;});
    if(index===settingsIndex)this.refreshSettings();
    if(index!==null)paintInk(this.back,'返回 Esc',this.textRenderer,{...hintInk,foreground:index===settingsIndex?'#f3dfb1':'#5b2417'});
  }
  focus(index){
    const target=index===settingsIndex?this.hdButton:this.root;
    target.focus({preventScroll:true});
  }
  drawBoard(context,x,index){
    if(index===settingsIndex)return;
    const {board}=this.resources,{width,height}=board;
    // Keep the parchment's top and bottom borders at their original height.
    const top=22,bottom=18,y=55,tall=260;
    drawImageRegion(context,board,0,0,width,top,x,y,width,top);
    drawImageRegion(context,board,0,top,width,height-top-bottom,x,y+top,width,tall-top-bottom);
    drawImageRegion(context,board,0,height-bottom,width,bottom,x,y+tall-bottom,width,bottom);
  }
  settingsKey(key){
    if(key==='ArrowLeft')this.onChangeHd(false);
    else if(key==='ArrowRight')this.onChangeHd(true);
    else if(key===' ')this.onChangeHd(!hdImagesPreference());
    else return false;
    return true;
  }
  refreshSettings(){
    if(!this.resources||this.pages[settingsIndex].hidden)return;
    const enabled=hdImagesPreference();
    this.hdButton.setAttribute('aria-checked',String(enabled));
    const text=enabled?'开':'关';
    if(this.textRenderer)paintInk(this.hdState,text,this.textRenderer,{...settingInk,foreground:enabled?'#fff87a':'#fff'});
    else this.hdState.textContent=text;
    this.hdHint.hidden=enabled===hdImagesEnabled();
    const {systemBase,checked,checkbox}=this.resources;
    const size=checkbox.bottom-checkbox.top+1,image=enabled?checked:systemBase;
    const scale=image.pixelScale??1,pixels=size*scale;
    this.hdMark.width=this.hdMark.height=pixels;
    const context=this.hdMark.getContext('2d');context.imageSmoothingEnabled=false;
    drawImageRegion(context,image,enabled?0:checkbox.left-2,enabled?0:checkbox.top,size,size,0,0,pixels,pixels);
  }
}
