import {TextureCache} from './texture_cache.mjs';
import {pixelSprite} from './pixel_sprite.mjs';
import {drawImageRegion} from '../../core/resources/image_regions.mjs';

const properties=['globalAlpha','globalCompositeOperation','fillStyle','strokeStyle','lineWidth','font','textAlign','textBaseline','lineJoin','nativeColorSubtract','nativeAppearance'];
const rgba=value=>{
  const css=String(value).match(/^rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/);
  if(css)return {color:(Number(css[1])<<16)|(Number(css[2])<<8)|Number(css[3]),alpha:css[4]===undefined?1:Number(css[4])};
  let hex=String(value).replace('#','');
  if(hex.length===3||hex.length===4)hex=[...hex].map(c=>c+c).join('');
  if(!/^[a-f\d]{6}([a-f\d]{2})?$/i.test(hex))throw new Error(`未支持的绘制颜色：${value}`);
  return {color:parseInt(hex.slice(0,6),16),alpha:hex.length===8?parseInt(hex.slice(6),16)/255:1};
};
const intersect=(a,b)=>{const x=Math.max(a.x,b.x),y=Math.max(a.y,b.y);
  return {x,y,width:Math.max(0,Math.min(a.x+a.width,b.x+b.width)-x),height:Math.max(0,Math.min(a.y+a.height,b.y+b.height)-y)};};
const objectPools=()=>({sprite:[],graphics:[],text:[],particle:[]});
const resetCursor=()=>({sprite:0,graphics:0,text:0,particle:0});
const sameState=(a,b)=>Boolean(a&&b&&a.length===b.length&&a.every((value,index)=>Object.is(value,b[index])));
function hideUnused({pools,cursor}){
  for(const [kind,pool] of Object.entries(pools)){
    for(let i=cursor[kind];i<pool.length&&pool[i].visible;i++)pool[i].setVisible(false);
  }
}
function destroyObjects(pools){
  for(const pool of Object.values(pools))for(const object of pool)object.destroy();
}
function imageSources(images){
  const sources=new Set();
  for(const image of images.values()){
    if(image.packed)for(const region of image.regions){const entry=image.pool.pages.get(region[4]);if(entry)sources.add(entry.bitmap);}
    else sources.add(image);
  }
  return sources;
}

// A narrow compatibility boundary for the source-backed battle presentation.
// Commands become pooled Phaser Sprites, Graphics and Text, rather than a
// full-frame Canvas upload. Source atlas regions and native clocks stay intact.
export class BattleSurface {
  constructor(scene){
    this.scene=scene;this.textures=new TextureCache(scene);
    this.pools=objectPools();this.gradients=new Map();this.actors=new Map();
    this.canvas={width:640,height:480,getContext:()=>this};this.supportsNativeAppearance=true;this.beginFrame();
  }
  beginFrame({stage=false,actorOwner=null}={}){
    if(!stage)this.stageLayer=null;
    if(this.actorOwner!==actorOwner){this.clearActors();this.actorOwner=actorOwner;}
    this.cursor=resetCursor();this.order=0;this.stack=[];this.matrix=[1,0,0,1,0,0];
    this.clipRect={x:0,y:0,width:640,height:480};this.path=[];
    Object.assign(this,{globalAlpha:1,globalCompositeOperation:'source-over',nativeColorSubtract:0,nativeAppearance:null,fillStyle:'#000000',strokeStyle:'#000000',lineWidth:1,font:'12px sans-serif',textAlign:'left',textBaseline:'alphabetic',lineJoin:'miter'});
    this.textures.begin();
  }
  endFrame(){
    hideUnused(this);
    for(const actor of this.actors.values()){
      if(actor.used!==this.textures.frame){
        for(const object of actor.drawn)if(object.visible)object.setVisible(false);
      }
    }
    this.textures.prune();
  }
  keepSpriteFrames(sprites,from,to){
    for(let index=from;index<to;index++){
      const sprite=sprites[index];
      if(!this.textures.touchFrame(sprite.texture,sprite.frame))return false;
    }
    return true;
  }
  retainStage(state,paint){
    const previous=this.stageLayer;
    if(sameState(state,previous?.state)&&this.keepSpriteFrames(this.pools.sprite,this.cursor.sprite,previous.cursor.sprite)){
      Object.assign(this.cursor,previous.cursor);
      this.order=previous.order;
      return;
    }
    this.stageLayer=null;
    paint();
    // The background is a prefix of the frame, so the actor and effect order
    // picks up exactly where it would have after replaying the background.
    this.stageLayer={state,cursor:{...this.cursor},order:this.order};
  }
  retainActor(id,state,paint){
    let actor=this.actors.get(id);
    if(!actor){
      actor={pools:objectPools(),cursor:resetCursor(),drawn:[],state:null};
      this.actors.set(id,actor);
    }
    actor.used=this.textures.frame;
    const key=state&&[...this.matrix,...Object.values(this.clipRect),...state];
    if(sameState(key,actor.state)&&this.keepSpriteFrames(actor.pools.sprite,0,actor.cursor.sprite)){
      // The pose can be reused when an actor crosses another actor's ground Y.
      // Effects and the HUD keep their place after the last actor.
      for(const object of actor.drawn){
        if(!object.visible)object.setVisible(true);
        const depth=this.order++;
        if(object.depth!==depth)object.setDepth(depth);
      }
      return;
    }
    actor.state=null;
    actor.cursor=resetCursor();
    actor.drawn.length=0;
    this.actorLayer=actor;
    try{paint();actor.state=key;}
    finally{this.actorLayer=null;hideUnused(actor);}
  }
  clearActors(){
    for(const actor of this.actors.values())destroyObjects(actor.pools);
    this.actors.clear();
  }
  clearFrame(textureBudget,keepTexture){
    this.beginFrame();
    this.endFrame();
    this.textures.trimTo(textureBudget,keepTexture);
  }
  prepareImages(images){
    for(const source of imageSources(images))if(source.width<=this.textures.maxSize&&source.height<=this.textures.maxSize)this.textures.texture(source);
  }
  imagesPrepared(images){
    for(const image of images.values()){
      if(image.packed&&image.regions.some(region=>!image.pool.pages.get(region[4])?.bitmap))return false;
    }
    return [...imageSources(images)].every(source=>source.width>this.textures.maxSize||
      source.height>this.textures.maxSize||this.textures.sources.has(source));
  }
  pinImages(images){
    return images?this.textures.pin(imageSources(images)):()=>{};
  }
  setWarmRetainer(retainer){
    this.textures.warmRetainer=retainer??null;
  }
  setAtlasBudgetOverride(bytes){
    this.textures.setAtlasBudgetOverride(bytes);
  }
  async prepareBitmap(source,{signal,clock,textureBudget=Infinity,maxPerFrame=1,urgent=false,urgentMaxPerFrame=3,urgentBudgetMs=6,sliceHeight=256}={}){
    signal?.throwIfAborted();
    if(!source||source.width>this.textures.maxSize||source.height>this.textures.maxSize||this.textures.sources.has(source))return false;
    const bytes=source.width*source.height*4;
    if(Number.isFinite(textureBudget)&&this.textures.snapshot().bytes+bytes>textureBudget)return false;
    const perFrame=urgent?Math.max(1,urgentMaxPerFrame):Math.max(1,maxPerFrame);
    const budgetMs=urgent?Math.max(1,urgentBudgetMs):4;
    let uploaded=false;
    while(!this.textures.sources.has(source)){
      if(clock){
        for(;;){
          if(this.uploadFrame!==clock.time){this.uploadFrame=clock.time;this.uploadTime=0;this.uploadCount=0;}
          if((urgent||!clock.paused)&&this.uploadCount<perFrame&&(this.uploadCount===0||this.uploadTime<budgetMs))break;
          await new Promise((resolve,reject)=>clock.requestFrame(resolve,{signal,onCancel:reject}));
          signal?.throwIfAborted();
        }
      }
      if(this.textures.sources.has(source))break;
      const started=performance.now();
      const done=urgent?(this.textures.texture(source),true):this.textures.uploadSlice(source,{sliceHeight});
      const elapsed=performance.now()-started;
      uploaded=true;
      this.onUploadSample?.({elapsed,urgent,sliced:!urgent,width:source.width,height:source.height,done});
      if(clock){
        this.uploadCount=(this.uploadCount??0)+1;
        this.uploadTime=(this.uploadTime??0)+elapsed;
      }
      if(done)break;
    }
    return uploaded;
  }
  async prepareEntryImages(images,{signal,clock,textureBudget=Infinity,maxPerFrame=1,urgent=false,urgentMaxPerFrame=3,urgentBudgetMs=6,sliceHeight=256}={}){
    let remaining=Number.isFinite(textureBudget)?textureBudget-this.textures.snapshot().bytes:Infinity;
    const perFrame=urgent?Math.max(1,urgentMaxPerFrame):Math.max(1,maxPerFrame);
    const budgetMs=urgent?Math.max(1,urgentBudgetMs):4;
    for(const source of imageSources(images)){
      signal?.throwIfAborted();
      if(source.width>this.textures.maxSize||source.height>this.textures.maxSize||this.textures.sources.has(source))continue;
      const bytes=source.width*source.height*4;
      if(bytes>remaining)continue;
      // Cap uploads per frame: WebGL command buffers return before GPU staging finishes.
      while(!this.textures.sources.has(source)){
        if(clock){
          for(;;){
            if(this.uploadFrame!==clock.time){this.uploadFrame=clock.time;this.uploadTime=0;this.uploadCount=0;}
            if((urgent||!clock.paused)&&this.uploadCount<perFrame&&(this.uploadCount===0||this.uploadTime<budgetMs))break;
            await new Promise((resolve,reject)=>clock.requestFrame(resolve,{signal,onCancel:reject}));
            signal?.throwIfAborted();
          }
        }
        if(this.textures.sources.has(source))break;
        const started=performance.now();
        const done=urgent?(this.textures.texture(source),true):this.textures.uploadSlice(source,{sliceHeight});
        const elapsed=performance.now()-started;
        this.onUploadSample?.({elapsed,urgent,sliced:!urgent,width:source.width,height:source.height,done});
        if(clock){
          this.uploadCount=(this.uploadCount??0)+1;
          this.uploadTime=(this.uploadTime??0)+elapsed;
        }
        if(done){remaining-=bytes;break;}
      }
    }
  }
  take(kind){
    const {cursor,pools}=this.actorLayer??this;
    const index=cursor[kind]++,pool=pools[kind];let object=pool[index];
    if(!object){
      object=kind==='particle'?pixelSprite(this.scene):kind==='sprite'?this.scene.add.sprite(0,0,'__WHITE').setOrigin(0)
        :kind==='graphics'?this.scene.add.graphics():this.scene.add.text(0,0,'');
      pool.push(object);
    }
    const depth=this.order++;
    this.actorLayer?.drawn.push(object);
    if(!object.visible)object.setVisible(true);
    if(object.depth!==depth)object.setDepth(depth);
    object.setAlpha(this.globalAlpha).setBlendMode(this.globalCompositeOperation==='lighter'?'ADD':'NORMAL');
    if(kind==='graphics')object.clear();
    if(kind==='sprite')object.nativeAppearance=null;
    return object;
  }
  save(){this.stack.push({matrix:[...this.matrix],clipRect:{...this.clipRect},...Object.fromEntries(properties.map(k=>[k,this[k]]))});}
  restore(){const state=this.stack.pop();if(state)Object.assign(this,state);}
  setTransform(a,b,c,d,e,f){
    if(b!==0||c!==0)throw new Error('战斗适配器仅支持原动作使用的平移和缩放');
    this.matrix=[a,b,c,d,e,f];
  }
  translate(x,y){this.matrix[4]+=x*this.matrix[0];this.matrix[5]+=y*this.matrix[3];}
  scale(x,y){this.matrix[0]*=x;this.matrix[3]*=y;}
  point(x,y){return {x:x*this.matrix[0]+this.matrix[4],y:y*this.matrix[3]+this.matrix[5]};}
  rectangle(x,y,width,height){const p=this.point(x,y);return {...p,width:width*this.matrix[0],height:height*this.matrix[3]};}
  // Pooled objects outside this frame's active prefix are hidden in endFrame.
  clearRect(){}
  drawImage(source,...args){
    if(source.packed){drawImageRegion(this,source,...args);return;}
    let sx=0,sy=0,sw=source.width,sh=source.height,dx,dy,dw=sw,dh=sh;
    if(args.length===2)[dx,dy]=args;
    else if(args.length===4)[dx,dy,dw,dh]=args;
    else if(args.length===8)[sx,sy,sw,sh,dx,dy,dw,dh]=args;
    else throw new Error('Phaser 图片坐标参数无效');
    if(source.gpuSurface){source.gpuSurface.paint(this,{sx,sy,sw,sh,x:dx,y:dy,width:dw,height:dh});return;}
    const target=this.rectangle(dx,dy,dw,dh),visible=intersect(target,this.clipRect);
    if(sw<=0||sh<=0||visible.width<=0||visible.height<=0)return;
    // Clip both against the source dimensions and the active logical viewport.
    const bounds=intersect({x:sx,y:sy,width:sw,height:sh},{x:0,y:0,width:source.width,height:source.height});
    const area=intersect(visible,{x:target.x+(bounds.x-sx)*target.width/sw,y:target.y+(bounds.y-sy)*target.height/sh,
      width:bounds.width*target.width/sw,height:bounds.height*target.height/sh});
    if(area.width<=0||area.height<=0)return;
    if(source.pixels){const sprite=this.take('particle');sprite.pixelImage=source;
      sprite.pixelRegion={sx:sx+(area.x-target.x)*sw/target.width,sy:sy+(area.y-target.y)*sh/target.height,sw:area.width*sw/target.width,sh:area.height*sh/target.height};
      sprite.setPosition(area.x,area.y).setSize(sprite.pixelRegion.sw,sprite.pixelRegion.sh).setScale(target.width/sw,target.height/sh);return;}
    const frame=this.textures.region(source,sx+(area.x-target.x)*sw/target.width,sy+(area.y-target.y)*sh/target.height,
      area.width*sw/target.width,area.height*sh/target.height);
    const sprite=this.take('sprite');
    // Phaser leaves the name on destroyed frames, even after the cache recreates that name.
    if(sprite.frame?.texture?.key!==frame.key||sprite.frame.name!==frame.frame)sprite.setTexture(frame.key,frame.frame);
    if(sprite.x!==area.x||sprite.y!==area.y)sprite.setPosition(area.x,area.y);
    if(sprite.displayWidth!==area.width||sprite.displayHeight!==area.height)sprite.setDisplaySize(area.width,area.height);
    sprite.nativeColorSubtract=this.nativeColorSubtract;
    if(this.nativeAppearance){
      const scan=this.nativeAppearance,rect=this.rectangle(scan.x,scan.y,scan.width,scan.height);
      const base=scan.min_x+Math.max(0,scan.render_calls-1)*8;
      const from=scan.mode===5?(area.y-rect.y)*scan.native_height/rect.height:(area.x-rect.x)*scan.native_width/rect.width;
      const to=scan.mode===5?from+area.height*scan.native_height/rect.height:from+area.width*scan.native_width/rect.width;
      sprite.nativeAppearance=scan.mode===5?[base-from,base-to,base-to,base-from]:[base-from,base-from,base-to,base-to];
    }
    return sprite;
  }
  strokeRect(x,y,width,height){const r=this.rectangle(x,y,width,height),style=rgba(this.strokeStyle);
    this.take('graphics').lineStyle(this.lineWidth*this.matrix[0],style.color,style.alpha).strokeRect(r.x,r.y,r.width,r.height);}
  createLinearGradient(...points){return {points,stops:[],addColorStop(at,color){this.stops.push([at,color]);}};}
  fillRect(x,y,width,height){
    if(typeof this.fillStyle==='object'){
      const style=this.fillStyle,key=JSON.stringify([style,width,height]);let image=this.gradients.get(key);
      if(!image){image=document.createElement('canvas');image.width=Math.ceil(width);image.height=Math.ceil(height);
        const c=image.getContext('2d'),gradient=c.createLinearGradient(...style.points);
        for(const [at,color]of style.stops)gradient.addColorStop(at,color);
        c.fillStyle=gradient;c.fillRect(0,0,width,height);this.gradients.set(key,image);}
      this.drawImage(image,x,y,width,height);return;
    }
    const r=intersect(this.rectangle(x,y,width,height),this.clipRect);if(!r.width||!r.height)return;
    const style=rgba(this.fillStyle);this.take('graphics').fillStyle(style.color,style.alpha).fillRect(r.x,r.y,r.width,r.height);
  }
  beginPath(){this.path=[];}
  rect(x,y,width,height){this.path.push({kind:'rect',...this.rectangle(x,y,width,height)});}
  clip(){for(const r of this.path)if(r.kind==='rect')this.clipRect=intersect(this.clipRect,r);}
  moveTo(x,y){this.path.push({kind:'move',...this.point(x,y)});}
  lineTo(x,y){this.path.push({kind:'line',...this.point(x,y)});}
  ellipse(x,y,rx,ry){this.path.push({kind:'ellipse',...this.point(x,y),width:rx*2*this.matrix[0],height:ry*2*this.matrix[3]});}
  fill(){
    const style=rgba(this.fillStyle),g=this.take('graphics').fillStyle(style.color,style.alpha);
    for(const p of this.path)if(p.kind==='ellipse')g.fillEllipse(p.x,p.y,p.width,p.height);
  }
  stroke(){
    const style=rgba(this.strokeStyle),g=this.take('graphics').lineStyle(this.lineWidth*this.matrix[0],style.color,style.alpha).beginPath();
    for(const p of this.path)if(p.kind==='move')g.moveTo(p.x,p.y);else if(p.kind==='line')g.lineTo(p.x,p.y);
      else if(p.kind==='ellipse')g.strokeEllipse(p.x,p.y,p.width,p.height);
    g.strokePath();
  }
  text(value,x,y,outline){
    const p=this.point(x,y),text=this.take('text');
    const style={font:this.font,color:outline?'rgba(0,0,0,0)':this.fillStyle,
      stroke:outline?this.strokeStyle:'#000000',strokeThickness:outline?this.lineWidth:0,padding:4},key=JSON.stringify(style);
    if(text.battleTextStyle!==key){text.setStyle(style);text.battleTextStyle=key;}
    text.setText(String(value)).setOrigin(this.textAlign==='center' ? 0.5 : this.textAlign==='right' ? 1 : 0,0)
      .setScale(this.matrix[0],this.matrix[3]);
    const baseline=text.getTextMetrics().ascent+4;
    text.setPosition(p.x,p.y-(this.textBaseline==='top'?0:baseline*this.matrix[3]));
  }
  strokeText(value,x,y){this.text(value,x,y,true);}
  fillText(value,x,y){this.text(value,x,y,false);}
  destroy(){
    this.clearActors();destroyObjects(this.pools);
    this.pools=objectPools();this.textures.destroy();this.gradients.clear();
  }
}
