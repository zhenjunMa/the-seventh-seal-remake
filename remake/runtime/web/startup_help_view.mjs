import {drawImageRegion} from './core/resources/image_regions.mjs';
import {hdImagesEnabled,hdImagesPreference} from './core/resources/hd_images.mjs';
import {createMenuTextRenderer} from './core/ui/menu_text.mjs';

export const helpSections=['重制说明','游戏操作','游戏设置'];
const settingsIndex=helpSections.length-1;
const hintInk={font:'dialogue13',foreground:'#5b2417',shadow:null};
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
  const dialogue=await json('data/dialogue_ui.json');
  const {fonts}=await json(dialogue.font_manifest);
  const {font_key,ascii_font_key,character_step}=dialogue.ordinary;
  const textRenderer=await createMenuTextRenderer({fonts:{
    [font_key]:fonts[font_key],
    [ascii_font_key]:fonts[ascii_font_key],
    dialogue13:fonts.dialogue13,
  }});
  const ink={...dialogue.colors.party,advanceOverride:character_step,hdShadow:null,shadowOffsets:[[1,1]]};
  return {textRenderer,bodyInk:{...ink,font:font_key},keyInk:{...ink,font:ascii_font_key,proportionalHdAscii:true}};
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
  const [board,base,mark]=await Promise.all([
    image(dialogue.resources.board.frames[0].image),
    image(system.composed),
    image(widget.active_images.at(-1)),
  ]);
  const {left,top,bottom}=widget.rect,size=bottom-top+1;
  const scale=Math.max(base.pixelScale??1,mark.pixelScale??1),pixels=size*scale;
  const unchecked=document.createElement('canvas'),checked=document.createElement('canvas');
  unchecked.width=unchecked.height=checked.width=checked.height=pixels;
  const context=unchecked.getContext('2d');context.imageSmoothingEnabled=false;
  drawImageRegion(context,base,left-2,top,size,size,0,0,pixels,pixels);
  // 保留方框的白色笔画，将原设置页的黑底转为透明。
  const box=context.getImageData(0,0,pixels,pixels),data=box.data;
  for(let i=0;i<data.length;i+=4){
    data[i+3]=Math.round(data[i]*data[i+3]/255);
    data[i]=data[i+1]=data[i+2]=255;
  }
  context.putImageData(box,0,0);
  const marked=checked.getContext('2d');marked.imageSmoothingEnabled=false;
  marked.drawImage(unchecked,0,0);
  drawImageRegion(marked,mark,0,0,size-2,size,2*scale,0,(size-2)*scale,pixels);
  return {board,checkbox:[unchecked,checked]};
}

export class StartupHelpView {
  constructor({$,loadText,getMenuTextRenderer,onChangeHd}){
    this.root=$('startupHelp');
    this.pages=[$('startupRemake'),$('startupControls'),$('startupSettings')];
    this.hdButton=$('startupHelpHd');
    this.hdMark=$('startupHelpHdMark');
    this.hdState=$('startupHelpHdState');
    this.hdHint=$('startupHelpHdHint');
    this.loadText=loadText;this.getMenuTextRenderer=getMenuTextRenderer;this.onChangeHd=onChangeHd;
    this.hdButton.onclick=()=>this.onChangeHd(!hdImagesPreference());
  }
  prepareText(){
    if(!this.loadText)return;
    this.textReady??=this.loadText().then(({textRenderer,bodyInk,keyInk})=>{
      const styles={body:bodyInk,key:keyInk,hint:hintInk};
      for(const node of this.root.querySelectorAll('[data-help-ink]')){
        paintInk(node,node.textContent,textRenderer,styles[node.dataset.helpInk]);
      }
      Object.assign(this,{textRenderer,bodyInk});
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
  }
  focus(index){
    const target=index===settingsIndex?this.hdButton:this.root;
    target.focus({preventScroll:true});
  }
  drawBoard(context,x){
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
    if(this.textRenderer)paintInk(this.hdState,text,this.textRenderer,this.bodyInk);
    else this.hdState.textContent=text;
    this.hdHint.hidden=enabled===hdImagesEnabled();
    const mark=this.resources.checkbox[Number(enabled)];
    this.hdMark.width=mark.width;this.hdMark.height=mark.height;
    this.hdMark.getContext('2d').drawImage(mark,0,0);
  }
}
