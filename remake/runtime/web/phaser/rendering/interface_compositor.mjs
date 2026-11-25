import {BattleSurface} from './battle_surface.mjs';
import {installInterfaceCompositor} from './recorded_surface.mjs';
import {elementImage,maintainDomImages,disposeDomImages} from '../../core/ui/image_dom.mjs';

const canvasSelector='canvas[data-phaser-surface],canvas[data-gpu-glyph]';
const sourceSelector=canvasSelector+',.operation-frame img';
const fullScreenSelector='.party-menu,.save-menu,.scene-loading,.startup-screen,.world-map-panel';
const layoutSelector=fullScreenSelector+',.operation-frame,.dialogue,.story-caption,.map-name-notice,.reward-notice,#openingShade,'+sourceSelector;
const documentOrder=(a,b)=>a===b?0:(a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING)?-1:1;
const byLayer=(a,b)=>{
  for(let i=0;i<Math.max(a.stack.length,b.stack.length);i++){
    const depth=(a.stack[i]??0)-(b.stack[i]??0);
    if(depth)return depth;
  }
  return documentOrder(a.canvas,b.canvas);
};
const clips=value=>/^(hidden|clip|auto|scroll)$/.test(value);

export function interfaceScene(Phaser,runtime){
  return class InterfaceScene extends Phaser.Scene{
    constructor(){super({key:'interface',active:true});}
    create(){
      runtime.configureCamera(this.cameras.main);
      runtime.ui=new InterfaceCompositor(runtime,this);
    }
    update(){
      try{maintainDomImages();runtime.ui.update();}
      catch(error){runtime.fail(error);}
    }
  };
}

class InterfaceCompositor {
  constructor(runtime,scene){
    this.runtime=runtime;this.scene=scene;this.surface=new BattleSurface(scene);
    this.screen=runtime.parent.parentElement;
    this.screen.dataset.phaserUi='';
    this.visible=[];this.surfaces=0;this.layoutDirty=true;this.dirty=true;this.rebuilds=0;this.layoutReads=0;
    this.listeners=new AbortController();
    const options={capture:true,signal:this.listeners.signal};
    this.screen.addEventListener('load',event=>{
      if(event.target.matches?.('.operation-frame img'))this.invalidate(true);
    },options);
    this.screen.addEventListener('scroll',()=>this.invalidate(true),options);
    this.observer=new MutationObserver(records=>this.layoutChanged(records));
    this.observer.observe(this.screen,{subtree:true,childList:true,attributes:true,
      attributeFilter:['hidden','style','class','width','height','src','data-menu-page']});
    installInterfaceCompositor(this);
  }
  layoutChanged(records){
    for(const {target,addedNodes,removedNodes} of records){
      if(target===this.runtime.game.canvas)continue;
      if(target.closest?.(layoutSelector)||target.querySelector?.(canvasSelector)||
        [...addedNodes,...removedNodes].some(node=>node.matches?.(layoutSelector)||node.querySelector?.(layoutSelector))){
        this.invalidate(true);
        return;
      }
    }
  }
  invalidate(layout=false){
    this.dirty=true;
    if(layout)this.layoutDirty=true;
  }
  register(canvas,{glyph=false}={}){
    const key=glyph?'gpuGlyph':'phaserSurface';
    if(Object.hasOwn(canvas.dataset,key))return;
    canvas.phaserOpacity=Number(getComputedStyle(canvas).opacity||1);
    canvas.dataset[key]='';
    if(canvas.isConnected)this.invalidate(true);
  }
  measure(){
    const styles=new Map(),boxes=new Map();
    const style=node=>{
      if(!styles.has(node))styles.set(node,getComputedStyle(node));
      return styles.get(node);
    };
    const bounds=node=>{
      if(!boxes.has(node)){boxes.set(node,node.getBoundingClientRect());this.layoutReads++;}
      return boxes.get(node);
    };
    this.base=bounds(this.runtime.game.canvas);
    this.visible=[];this.groups=[];this.surfaces=0;
    if(!this.base.width||!this.base.height)return;
    const groups=new Map();
    for(const canvas of this.screen.querySelectorAll(sourceSelector+',#openingShade')){
      if(canvas.tagName==='CANVAS')this.surfaces++;
      if(canvas.closest('[hidden]')||style(canvas).visibility!=='visible')continue;
      const image=canvas.tagName==='IMG';
      const shade=canvas.id==='openingShade';
      const menu=canvas.closest('.operation-frame');
      if(image&&!canvas.assetImage&&(!canvas.complete||!canvas.naturalWidth))continue;
      // Atlas-backed DOM images use a transparent SVG for intrinsic size. Wait
      // until the verified pixels are available before taking over their paint.
      if(image&&canvas.dataset.assetPath&&!canvas.assetImage){
        delete canvas.dataset.phaserPainted;
        continue;
      }
      const box=bounds(canvas),clip={left:box.left,top:box.top,right:box.right,bottom:box.bottom};
      if(!box.width||!box.height)continue;
      const opacity=canvas.phaserOpacity??Number(style(canvas).opacity);
      let alpha=opacity;
      const stack=[];
      let root=canvas;
      for(let parent=canvas;parent&&parent!==this.screen;parent=parent.parentElement){
        root=parent;
        const css=style(parent),depth=Number.parseInt(css.zIndex);
        if(parent!==canvas){
          alpha*=Number(css.opacity);
          const clipX=clips(css.overflowX),clipY=clips(css.overflowY);
          if(clipX||clipY){
            const rect=bounds(parent);
            if(clipX){clip.left=Math.max(clip.left,rect.left);clip.right=Math.min(clip.right,rect.right);}
            if(clipY){clip.top=Math.max(clip.top,rect.top);clip.bottom=Math.min(clip.bottom,rect.bottom);}
          }
        }
        if(Number.isFinite(depth)&&(!menu||parent!==menu&&menu.contains(parent)))stack.unshift(depth);
      }
      if(alpha<=0||clip.right<=clip.left||clip.bottom<=clip.top)continue;
      const groupRoot=menu??root;
      let group=groups.get(groupRoot);
      if(!group){
        group={root,groupRoot,depth:Number.parseInt(style(root).zIndex)||0,entries:[]};
        groups.set(groupRoot,group);
      }
      const glyph=Object.hasOwn(canvas.dataset,'gpuGlyph');
      // Align with the original overlay above the target and technique panels.
      if(glyph&&menu)stack.splice(0,stack.length,6);
      const natural=image&&style(canvas).objectFit==='none';
      group.entries.push({canvas,box,clip,alpha,stack,shade,natural});
      if(image&&!Object.hasOwn(canvas.dataset,'phaserPainted')){
        canvas.phaserOpacity=opacity;
        canvas.dataset.phaserPainted='';
      }
    }
    this.groups=[...groups.values()].sort((a,b)=>a.depth-b.depth||documentOrder(a.groupRoot,b.groupRoot));
    for(const group of this.groups){
      group.entries.sort(byLayer);
      this.visible.push(...group.entries);
    }
  }
  paint(surface,entries,base){
    const kx=640/base.width,ky=480/base.height;
    for(const {canvas,box,clip,alpha,shade,natural} of entries){
      const x=(box.left-base.left)*kx,y=(box.top-base.top)*ky;
      const width=box.width*kx,height=box.height*ky;
      surface.save();surface.beginPath();
      surface.rect((clip.left-base.left)*kx,(clip.top-base.top)*ky,(clip.right-clip.left)*kx,(clip.bottom-clip.top)*ky);
      surface.clip();surface.globalAlpha=alpha;
      if(shade){surface.fillStyle='#000';surface.fillRect(x,y,width,height);}
      else if(canvas.tagName==='IMG'){
        const image=elementImage(canvas),sw=image.naturalWidth??image.width,sh=image.naturalHeight??image.height;
        surface.drawImage(image,0,0,sw,sh,x,y,natural?sw:width,natural?sh:height);
      }else surface.drawImage(canvas,x,y,width,height);
      surface.restore();
    }
  }
  update(){
    if(this.runtime.destroyed||this.scene.game.renderer.contextLost)return;
    this.layoutChanged(this.observer.takeRecords());
    if(!this.dirty)return;
    if(this.layoutDirty){this.measure();this.layoutDirty=false;}
    this.dirty=false;this.rebuilds++;
    const surface=this.surface;
    surface.beginFrame();
    for(const {root,groupRoot,entries} of this.groups??[]){
      if(root.matches(fullScreenSelector)||groupRoot.matches('.operation-frame')){
        surface.fillStyle='#000';surface.fillRect(0,0,640,480);
      }
      this.paint(surface,entries,this.base);
    }
    surface.endFrame();
  }
  capture(root){
    const base=root?.getBoundingClientRect();
    if(!base?.width||!base.height||root.closest('[hidden]'))throw new Error('待转场的菜单画面不可见');
    this.update();
    const scene=this.runtime.transitions.scene,surface=new BattleSurface(scene);
    try{
      surface.fillStyle='#000';surface.fillRect(0,0,640,480);
      this.paint(surface,this.visible.filter(({canvas})=>root.contains(canvas)),base);
      surface.endFrame();
      const objects=Object.values(surface.pools).flat().sort((a,b)=>a.depth-b.depth);
      // The snapshot owns its display objects through context restoration.
      for(const object of objects)scene.children.remove(object);
      return this.runtime.captureTexture(scene,{objects,onDestroy:()=>surface.destroy()});
    }catch(error){surface.destroy();throw error;}
  }
  destroy(){
    installInterfaceCompositor(null);disposeDomImages();this.listeners.abort();this.observer.disconnect();
    delete this.screen.dataset.phaserUi;
    this.surface.destroy();
  }
  snapshot(){
    return {renderer:'WEBGL',surfaces:this.surfaces,visible:this.visible.length,layoutReads:this.layoutReads,rebuilds:this.rebuilds,textures:this.surface.textures.snapshot()};
  }
}
