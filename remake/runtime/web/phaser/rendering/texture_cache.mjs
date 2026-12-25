import {bitmapResident,bitmapSize,markBitmapUploaded,releaseBitmapCpu,onBitmapEvicted} from '../../core/resources/bitmap_residency.mjs';
import {imageRegions,isHdBitmap,markHdBitmap} from '../../core/resources/image_regions.mjs';
import {hdImagesEnabled} from '../../core/resources/hd_images.mjs';
const DEFAULT_ATLAS_BUDGET_SD=640*1024*1024;
const DEFAULT_ATLAS_BUDGET_HD=1536*1024*1024;
let serial=0;
const cutKey=(left,top,width,height)=>`${left},${top},${width},${height}`;

function clampTexture(gl,texture){
  if(!gl)return;
  const clamp=gl.CLAMP_TO_EDGE;
  const live=!gl.isContextLost?.();
  let active=false,previousUnit=0,previousBinding=null;
  for(const source of texture.source??[]){
    const wrapper=source?.glTexture;
    if(!wrapper||(wrapper.wrapS===clamp&&wrapper.wrapT===clamp))continue;
    if(live&&wrapper.webGLTexture){
      if(!active){
        previousUnit=gl.getParameter(gl.ACTIVE_TEXTURE);
        if(previousUnit!==gl.TEXTURE0)gl.activeTexture(gl.TEXTURE0);
        previousBinding=gl.getParameter(gl.TEXTURE_BINDING_2D);
        active=true;
      }
      gl.bindTexture(gl.TEXTURE_2D,wrapper.webGLTexture);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,clamp);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,clamp);
    }
    wrapper.wrapS=clamp;
    wrapper.wrapT=clamp;
  }
  if(active){
    gl.bindTexture(gl.TEXTURE_2D,previousBinding);
    if(previousUnit!==gl.TEXTURE0)gl.activeTexture(previousUnit);
  }
}

// ImageResources and BattleResources keep ownership of decoded pixels and hashes.
// This cache only owns Phaser textures / frames referencing those same pixels.
export class TextureCache {
  constructor(scene,{idleFrames=120,budgetBytes=64*1024*1024,atlasBudgetBytes=null,maxFrames=512}={}){
    Object.assign(this,{scene,idleFrames,budgetBytes,atlasBudgetBytes,maxFrames});this.sources=new WeakMap();this.entries=new Set();this.frame=0;
    this.byTexture=new WeakMap();this.pins=new Map();this.warmRetainer=null;this.atlasBudgetOverride=null;this.cpuReleasePolicy=null;this.totalBytes=0;
    const gl=scene.game?.renderer?.gl;this.maxSize=Math.min(4096,gl?gl.getParameter(gl.MAX_TEXTURE_SIZE):2048);
    this.cuts=new WeakMap();this.cutOwners=new WeakMap();
    this.staging=new Map();this.sliceCanvas=null;this.sliceCtx=null;
    this.unsubscribe=onBitmapEvicted((source,retain)=>{
      this.abortStaging(source);
      const entry=this.sources.get(source);
      if(!entry||entry.releaseBitmap)return;
      // Phaser 在场景更新结束后才绘制，暂停时还会重用上次的精灵列表。
      if(entry.used===this.frame)entry.releaseBitmap=retain();
      else this.remove(entry);
    });
    this.stats={created:0,removed:0,frames_created:0,uploads:0,sync_uploads:0,uploaded_bytes:0,sliced_uploads:0,cpu_released:0,cpu_released_bytes:0};
  }
  setCpuReleasePolicy(policy){
    this.cpuReleasePolicy=policy??null;
  }
  effectiveAtlasBudget(){
    if(this.atlasBudgetBytes!==null&&this.atlasBudgetBytes!==undefined)return this.atlasBudgetBytes;
    if(Number.isFinite(this.atlasBudgetOverride))return this.atlasBudgetOverride;
    return hdImagesEnabled()?DEFAULT_ATLAS_BUDGET_HD:DEFAULT_ATLAS_BUDGET_SD;
  }
  setAtlasBudgetOverride(bytes){
    this.atlasBudgetOverride=Number.isFinite(bytes)?bytes:null;
  }
  pin(sources){
    const set=sources instanceof Set?new Set(sources):new Set(sources??[]);
    if(!set.size)return ()=>{};
    const token=Symbol('texture-pin');
    this.pins.set(token,set);
    return ()=>{this.pins.delete(token);};
  }
  isPinned(source){
    for(const set of this.pins.values())if(set.has(source))return true;
    return false;
  }
  begin(){this.frame++;}
  abortStaging(source){
    const stage=this.staging.get(source);
    if(!stage)return;
    this.staging.delete(source);
    this.scene.game?.renderer?.deleteTexture?.(stage.glTexture);
  }
  uploadSlice(source,{sliceHeight=256,complete=false,releaseCpu=false}={}){
    if(!source)throw new Error('Phaser 素材尚未准备');
    if(this.sources.has(source))return true;
    const renderer=this.scene.game?.renderer,gl=renderer?.gl;
    if(!gl||gl.isContextLost?.()||typeof renderer?.createTexture2D!=='function'||typeof this.scene.textures?.addGLTexture!=='function'||
      typeof document==='undefined'||source.gpuRasterRevision!==undefined||
      source.width>this.maxSize||source.height>this.maxSize||
      (!this.staging.has(source)&&(source.height<=sliceHeight||source.width*source.height*4<=2*1024*1024))){
      this.texture(source,{fromSlice:true});
      return true;
    }
    let stage=this.staging.get(source);
    if(!stage){
      const filter=(source.gpuPixelScale??1)>1||isHdBitmap(source)?0:1;
      const glFilter=filter===0?gl.LINEAR:gl.NEAREST;
      const glTexture=renderer.createTexture2D(0,glFilter,glFilter,gl.CLAMP_TO_EDGE,gl.CLAMP_TO_EDGE,gl.RGBA,null,source.width,source.height,true,false,false);
      stage={glTexture,filter,y:0,width:source.width,height:source.height,bytes:source.width*source.height*4};
      this.staging.set(source,stage);
    }
    const y=stage.y,h=complete?stage.height-y:Math.min(sliceHeight,stage.height-y);
    if(h>0){
      const directWebgl2=typeof WebGL2RenderingContext!=='undefined'&&gl instanceof WebGL2RenderingContext
        &&typeof gl.UNPACK_ROW_LENGTH==='number'&&typeof gl.UNPACK_SKIP_ROWS==='number';
      gl.activeTexture(gl.TEXTURE0);
      const previousBinding=gl.getParameter(gl.TEXTURE_BINDING_2D);
      gl.bindTexture(gl.TEXTURE_2D,stage.glTexture.webGLTexture);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
      if(directWebgl2){
        try{
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH,stage.width);
          gl.pixelStorei(gl.UNPACK_SKIP_PIXELS,0);
          gl.pixelStorei(gl.UNPACK_SKIP_ROWS,y);
          gl.texSubImage2D(gl.TEXTURE_2D,0,0,y,stage.width,h,gl.RGBA,gl.UNSIGNED_BYTE,source);
        }finally{
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH,0);
          gl.pixelStorei(gl.UNPACK_SKIP_ROWS,0);
          gl.bindTexture(gl.TEXTURE_2D,previousBinding);
        }
      }else{
        if(!this.sliceCanvas){
          this.sliceCanvas=document.createElement('canvas');
          this.sliceCtx=this.sliceCanvas.getContext('2d');
        }
        if(this.sliceCanvas.width!==stage.width||this.sliceCanvas.height!==h){
          this.sliceCanvas.width=stage.width;
          this.sliceCanvas.height=h;
        }
        this.sliceCtx.globalCompositeOperation='copy';
        this.sliceCtx.drawImage(source,0,y,stage.width,h,0,0,stage.width,h);
        gl.texSubImage2D(gl.TEXTURE_2D,0,0,y,gl.RGBA,gl.UNSIGNED_BYTE,this.sliceCanvas);
        gl.bindTexture(gl.TEXTURE_2D,previousBinding);
      }
      stage.y+=h;
      this.stats.uploaded_bytes+=stage.width*h*4;
      this.stats.sliced_uploads++;
    }
    if(stage.y<stage.height)return false;
    this.staging.delete(source);
    markBitmapUploaded(source,stage.width,stage.height);
    const shouldReleaseCpu=Boolean(releaseCpu&&typeof source.close==='function'&&this.cpuReleasePolicy?.canRelease?.(source));
    stage.glTexture.pixels=shouldReleaseCpu?null:source;
    const key=`seal:${++serial}`;
    const texture=this.scene.textures.addGLTexture(key,stage.glTexture);
    if(!texture){renderer.deleteTexture(stage.glTexture);throw new Error(`Phaser 无法建立纹理：${key}`);}
    texture.setFilter(stage.filter);
    const entry={key,texture,source,width:stage.width,height:stage.height,filter:stage.filter,used:this.frame,revision:source.gpuRasterRevision,frames:new Map(),bytes:stage.bytes,bitmapReleased:false};
    this.sources.set(source,entry);this.entries.add(entry);this.byTexture.set(texture,entry);this.totalBytes+=stage.bytes;
    this.stats.created++;this.stats.uploads++;
    if(shouldReleaseCpu&&releaseBitmapCpu(source)){
      entry.bitmapReleased=true;
      this.stats.cpu_released++;
      this.stats.cpu_released_bytes+=stage.bytes;
      this.cpuReleasePolicy?.onReleased?.(source);
    }
    return true;
  }
  texture(source,{fromSlice=false}={}){
    if(!source)throw new Error('Phaser 素材尚未准备');
    if(this.staging.has(source))this.uploadSlice(source,{complete:true});
    let entry=this.sources.get(source);
    if(entry&&source.gpuRasterRevision!==undefined&&(entry.texture.source[0].width!==source.width||entry.texture.source[0].height!==source.height)){this.remove(entry);entry=null;}
    const filter=(source.gpuPixelScale??1)>1||isHdBitmap(source)?0:1;
    if(!entry){
      const {width,height}=bitmapSize(source);
      if(width>this.maxSize||height>this.maxSize)throw new Error('纹理超过分页上限，请通过区域缓存加载');
      const key=`seal:${++serial}`;
      const texture=source.gpuRasterRevision!==undefined?this.scene.textures.addCanvas(key,source):this.scene.textures.addImage(key,source);
      if(!texture)throw new Error(`Phaser 无法建立纹理：${key}`);
      // LINEAR (0) for HD textures; NEAREST (1) preserves original pixel art.
      texture.setFilter(filter);
      clampTexture(this.scene.game?.renderer?.gl,texture);
      const bytes=width*height*4;
      entry={key,texture,source,width,height,filter,used:this.frame,revision:source.gpuRasterRevision,frames:new Map(),bytes,bitmapReleased:false};
      this.sources.set(source,entry);this.entries.add(entry);this.byTexture.set(texture,entry);this.totalBytes+=bytes;
      this.stats.created++;this.stats.uploads++;this.stats.uploaded_bytes+=bytes;
      if(!fromSlice&&source.gpuRasterRevision===undefined)this.stats.sync_uploads++;
    }else if(entry.filter!==filter){entry.texture.setFilter(filter);entry.filter=filter;}
    if(source.gpuRasterRevision!==undefined&&entry.revision!==source.gpuRasterRevision){
      entry.texture.refresh();entry.texture.setFilter(filter);clampTexture(this.scene.game?.renderer?.gl,entry.texture);
      entry.revision=source.gpuRasterRevision;this.stats.uploads++;this.stats.uploaded_bytes+=entry.bytes;
    }
    entry.used=this.frame;return entry;
  }
  touchFrame(texture,frame){
    const entry=this.byTexture.get(texture);
    if(!entry||!frame||texture.frames[frame.name]!==frame||!entry.frames.has(frame.name))return false;
    entry.used=this.frame;
    entry.frames.set(frame.name,this.frame);
    return true;
  }
  region(source,x=0,y=0,width=source.width,height=source.height,name=`${x},${y},${width},${height}`){
    if(source.packed){
      const patches=imageRegions(source,x,y,width,height);
      if(!patches.length)return {key:'__WHITE',frame:'__BASE',empty:true};
      if(patches.length!==1)throw new Error('单个精灵帧跨纹理页，请重新构建图片资源');
      const p=patches[0];
      if(p.pixelScale!==1){
        const frame=this.region(p.bitmap,p.sx,p.sy,p.width*p.pixelScale,p.height*p.pixelScale);
        return {...frame,pixelScale:p.pixelScale,x:p.x-x,y:p.y-y,width:p.width,height:p.height};
      }
      const entry=this.texture(p.bitmap),id=`packed:${p.sx},${p.sy},${p.width},${p.height},${p.x-x},${p.y-y},${width},${height}`;
      if(!entry.texture.has(id)){
        const frame=entry.texture.add(id,0,p.sx,p.sy,p.width,p.height);
        frame.setTrim(width,height,p.x-x,p.y-y,p.width,p.height);this.stats.frames_created++;
      }
      entry.frames.set(id,this.frame);return {key:entry.key,frame:id};
    }
    if(source.width>this.maxSize||source.height>this.maxSize){
      const left=Math.floor(x),top=Math.floor(y),w=Math.ceil(x+width)-left,h=Math.ceil(y+height)-top;
      if(w>this.maxSize||h>this.maxSize)throw new Error('单个显示区域超过 GPU 纹理分页上限');
      let cuts=this.cuts.get(source);if(!cuts){cuts=new Map();this.cuts.set(source,cuts);}
      const key=cutKey(left,top,w,h);let bitmap=cuts.get(key);
      if(!bitmap){bitmap=document.createElement('canvas');bitmap.width=w;bitmap.height=h;
        if((source.gpuPixelScale??1)>1||isHdBitmap(source))markHdBitmap(bitmap);
        bitmap.getContext('2d').drawImage(source,left,top,w,h,0,0,w,h);cuts.set(key,bitmap);this.cutOwners.set(bitmap,{cuts,key});}
      return this.region(bitmap,x-left,y-top,width,height,name);
    }
    const entry=this.texture(source),old=entry.texture.frames[name];
    if(old&&(old.cutX!==x||old.cutY!==y||old.cutWidth!==width||old.cutHeight!==height))entry.texture.remove(name);
    if(!entry.texture.has(name)){entry.texture.add(name,0,x,y,width,height);this.stats.frames_created++;}
    entry.frames.set(name,this.frame);
    return {key:entry.key,frame:name};
  }
  tileRegions(source){
    if(source.packed)return imageRegions(source);
    const tiles=[];
    for(let y=0;y<source.height;y+=this.maxSize)for(let x=0;x<source.width;x+=this.maxSize){
      const width=Math.min(this.maxSize,source.width-x),height=Math.min(this.maxSize,source.height-y);
      tiles.push({bitmap:source,x,y,width,height,sx:x,sy:y,pixelScale:1});
    }
    return tiles;
  }
  tileFrame({bitmap,sx,sy,width,height,pixelScale}){
    return this.region(bitmap,sx,sy,width*pixelScale,height*pixelScale);
  }
  regionSource({bitmap,sx,sy,width,height,pixelScale}){
    const w=width*pixelScale,h=height*pixelScale;
    if(bitmap.width>this.maxSize||bitmap.height>this.maxSize){
      const left=Math.floor(sx),top=Math.floor(sy);
      const key=cutKey(left,top,Math.ceil(sx+w)-left,Math.ceil(sy+h)-top);
      return this.cuts.get(bitmap)?.get(key)??null;
    }
    return bitmap;
  }
  uploadRegion(region){
    const source=this.regionSource(region);
    if(source)return this.texture(source);
    const {bitmap,sx,sy,width,height,pixelScale}=region;
    return this.region(bitmap,sx,sy,width*pixelScale,height*pixelScale);
  }
  prune(){
    for(const entry of this.entries)if(entry.releaseBitmap&&entry.used!==this.frame)this.remove(entry);
    // Atlas bitmaps stay decoded in BattleResources; cap resident WebGL textures
    // by LRU so long battles do not exhaust GPU VRAM on discrete/integrated GPUs.
    const unmanaged=[],managed=[];
    for(const entry of this.entries)(bitmapResident(entry.source)===null?unmanaged:managed).push(entry);
    unmanaged.sort((a,b)=>a.used-b.used);
    let bytes=unmanaged.reduce((sum,entry)=>sum+entry.bytes,0);
    for(const entry of unmanaged)if(entry.used<this.frame&&(this.frame-entry.used>this.idleFrames||bytes>this.budgetBytes||entry.source.width===0)){
      this.remove(entry);bytes-=entry.bytes;
    }
    const atlasBudget=this.effectiveAtlasBudget();
    if(Number.isFinite(atlasBudget)){
      let atlasBytes=managed.reduce((sum,entry)=>sum+entry.bytes,0);
      if(atlasBytes>atlasBudget){
        const rank=entry=>this.warmRetainer?Number(this.warmRetainer(entry.source)||0):0;
        managed.sort((a,b)=>rank(a)-rank(b)||a.used-b.used);
        for(const entry of managed){
          if(atlasBytes<=atlasBudget)break;
          if(entry.used>=this.frame||this.isPinned(entry.source)||entry.bitmapReleased)continue;
          this.remove(entry);atlasBytes-=entry.bytes;
        }
      }
    }
    for(const entry of this.entries)if(entry.frames.size>this.maxFrames)for(const [name,used]of entry.frames){
      if(entry.frames.size<=this.maxFrames)break;
      if(used===this.frame)continue;entry.texture.remove(name);entry.frames.delete(name);
    }
  }
  remove(entry){
    this.scene.textures.remove(entry.key);
    this.sources.delete(entry.source);
    this.entries.delete(entry);
    this.byTexture.delete(entry.texture);
    this.totalBytes=Math.max(0,this.totalBytes-entry.bytes);
    const owner=this.cutOwners.get(entry.source);owner?.cuts.delete(owner.key);
    if(entry.bitmapReleased)this.cpuReleasePolicy?.onTextureRemoved?.(entry.source);
    entry.releaseBitmap?.();
    this.stats.removed++;
  }
  snapshot(){return {...this.stats,resident:this.entries.size,bytes:this.totalBytes};}
  trimTo(bytes,keep=()=>false){
    const candidates=[...this.entries].filter(entry=>!keep(entry.source));
    let total=candidates.reduce((sum,entry)=>sum+entry.bytes,0);
    for(const entry of candidates.sort((a,b)=>a.used-b.used)){
      if(total<=bytes)break;
      this.remove(entry);total-=entry.bytes;
    }
  }
  destroy(){
    for(const source of [...this.staging.keys()])this.abortStaging(source);
    if(this.sliceCanvas){this.sliceCanvas.width=0;this.sliceCanvas.height=0;this.sliceCanvas=null;this.sliceCtx=null;}
    this.pins.clear();this.warmRetainer=null;this.atlasBudgetOverride=null;this.unsubscribe();this.trimTo(0);this.cpuReleasePolicy=null;
  }
}
