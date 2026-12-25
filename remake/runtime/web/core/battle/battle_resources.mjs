import {ownBitmap,bitmapOwner,bitmapResident,isBitmapCpuReleased,onBitmapEvicted,evictBitmap} from '../resources/bitmap_residency.mjs';
import {loadHdImage} from '../resources/hd_images.mjs';
import {hdAnimation,knownHdAnimation,selectAnimationRegions} from '../resources/hd_animations.mjs';
import {imageDefinitionJson} from '../resources/image_catalog.mjs';
import {freezeDefinition} from '../content/immutable_definition.mjs';
export {drawImageRegion as drawBattleImage} from '../resources/image_regions.mjs';

// Shared, verified battle atlases. Views retain geometry, never private bitmap copies.
const canonical=path=>'/'+path.replace(/^\/+/, '');
const need=(ok,message)=>{if(!ok)throw new Error(`战斗资源：${message}`);};
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
const safe=path=>/^\/assets\/battle_packs\/[a-f0-9]{24}\.(?:png|webp)$/.test(path);
export {bitmapResident as battleBitmapResident,onBitmapEvicted as onBattleBitmapEvicted};

export class BattleResources {
  constructor({read=fetch.bind(globalThis),decode=blob=>createImageBitmap(blob),budgetBytes=1920*1024*1024,verifyHashes=null}={}){
    Object.assign(this,{read,decode,budgetBytes});this.pages=new Map();this.pending=new Map();this.requests=new Map();this.scopes=new Map();this.leases=new Map();this.preparations=new Map();this.clock=0;
    this.verifyHashes=verifyHashes;
    this.keepCpuPages=new Set();
    this.stats={page_requests:0,page_decodes:0,page_hits:0,evictions:0,request_ms:0,verify_ms:0,decode_ms:0,peak_decoded_bytes:0,cpu_released_pages:0};
    this.failedAnimationPages=new Set();
  }
  shouldVerifyHashes(){
    if(typeof this.verifyHashes==='boolean')return this.verifyHashes;
    return globalThis.document?.documentElement?.dataset?.release!=='1';
  }
  canReleaseCpu(bitmap){
    const owner=bitmapOwner(bitmap);
    if(!owner||owner.pool!==this)return false;
    const entry=this.pages.get(owner.index);
    return Boolean(entry&&entry.bitmap===bitmap&&!this.keepCpuPages.has(owner.index));
  }
  markCpuReleased(bitmap){
    const owner=bitmapOwner(bitmap);
    if(!owner||owner.pool!==this)return;
    const entry=this.pages.get(owner.index);
    if(entry&&entry.bitmap===bitmap&&entry.cpuBytes>0){
      entry.cpuBytes=0;
      this.stats.cpu_released_pages++;
    }
  }
  dropReleasedBitmap(bitmap){
    const owner=bitmapOwner(bitmap);
    if(!owner||owner.pool!==this)return;
    const entry=this.pages.get(owner.index);
    if(entry&&entry.bitmap===bitmap&&isBitmapCpuReleased(bitmap)){
      this.pages.delete(owner.index);
      this.keepCpuPages.delete(owner.index);
    }
  }
  async catalog(){
    if(!this.catalogPromise)this.catalogPromise=(async()=>{
      let response=await this.read('/assets/battle_index.json',{cache:'no-cache'});
      if(response.status===404)response=await this.read('/data/battle_packs.json',{cache:'no-cache'});
      need(response.ok,'图集清单读取失败');const data=await response.json();
      need(data.schema==='seventh-seal-battle-packs'&&[1,2].includes(data.version)&&Array.isArray(data.pages)&&data.images&&data.manifests,'图集清单无效');
      for(const page of data.pages)need(safe(page.path)&&/^[a-f0-9]{64}$/.test(page.sha256)&&Number.isInteger(page.width)&&page.width>0&&page.width<=2048&&Number.isInteger(page.height)&&page.height>0&&page.height<=2048,'图集描述无效');
      let checked=0,started=performance.now();
      for(const image of Object.values(data.images)){
        need(image.width>0&&image.height>0&&/^[a-f0-9]{64}$/.test(image.sha256)&&Array.isArray(image.regions),'图片描述无效');
        for(const region of image.regions){const [x,y,w,h,index,px,py]=region,page=data.pages[index];
          need(region.length===7&&region.every(Number.isInteger)&&page&&x>=0&&y>=0&&w>0&&h>0&&x+w<=image.width&&y+h<=image.height&&px>=0&&py>=0&&px+w<=page.width&&py+h<=page.height,'图集坐标无效');
        }
        if(++checked%256===0&&performance.now()-started>=4){
          await new Promise(resolve=>setTimeout(resolve,0));started=performance.now();
        }
      }
      this.data=data;return data;
    })().catch(error=>{this.catalogPromise=null;throw error;});
    return this.catalogPromise;
  }
  async json(path,expectedHash){
    path=canonical(path);
    const data=await this.catalog(),entry=data.manifests[path];
    need(entry&&(!expectedHash||expectedHash===entry.sha256),'来源清单与图集不一致，请重新导出');
    if(data.version===1)return structuredClone(entry.value);
    need(/^\/data\/[a-z0-9_/-]+\.json$/i.test(path),'来源清单路径无效');
    return this.readDefinition(path,entry.sha256,'no-cache');
  }
  async readDefinition(path,digest,cache){
    need(/^[a-f0-9]{64}$/.test(digest),'来源清单指纹无效');
    const response=await this.read(path,{cache});
    need(response.ok,'无法读取表现定义：'+path);
    return imageDefinitionJson(path,response,{[path]:digest});
  }
  manifest(path,expectedHash){
    const key=canonical(path);
    this.sharedManifests??=new Map();
    const check=value=>{
      if(expectedHash&&this.data&&this.data.manifests?.[key]?.sha256!==expectedHash)throw new Error('战斗资源：来源清单与图集不一致，请重新导出');
      return value;
    };
    if(!this.sharedManifests.has(key))this.sharedManifests.set(key,this.json(path,expectedHash).then(freezeDefinition).catch(error=>{
      this.sharedManifests.delete(key);throw error;
    }));
    return this.sharedManifests.get(key).then(check);
  }
  async rosterDefinition(roleIds){
    const {definitions}=await this.catalog();
    if(!definitions)return null;
    const read=ref=>{
      need(ref&&ref.path==='/assets/battle_definitions/'+ref.sha256+'.json','角色定义引用无效');
      return this.readDefinition(ref.path,ref.sha256,'force-cache').then(freezeDefinition);
    };
    this.sharedDefinition??=read(definitions.shared).catch(error=>{this.sharedDefinition=null;throw error;});
    this.roleDefinitions??=new Map();
    const roles=roleIds.map(id=>{
      if(!this.roleDefinitions.has(id))this.roleDefinitions.set(id,Promise.resolve().then(()=>read(definitions.roles[id])).catch(error=>{
        this.roleDefinitions.delete(id);throw error;
      }));
      return this.roleDefinitions.get(id);
    });
    const [shared,...selected]=await Promise.all([this.sharedDefinition,...roles]);
    need(selected.every((row,index)=>row?.party?.id===roleIds[index]&&row.lifecycle?.id===roleIds[index]),'角色定义与名单不符');
    return {shared,selected};
  }
  async page(index,hdPage,{keepCpu=false}={}){
    if(this.pages.has(index)){
      const entry=this.pages.get(index);
      if(!keepCpu||!isBitmapCpuReleased(entry.bitmap)){
        if(keepCpu)this.keepCpuPages.add(index);
        entry.used=++this.clock;this.stats.page_hits++;return entry.bitmap;
      }
      // Caller requires CPU-readable pixels (e.g. 2D canvas HUD/particles) for
      // a page whose CPU bitmap was released after GPU upload; reload cleanly.
      this.evictPage(index,entry);
    }
    if(keepCpu)this.keepCpuPages.add(index);
    if(this.pending.has(index)&&!this.requests.get(index)?.signal.aborted)return this.pending.get(index);
    const page=hdPage??this.data.pages[index];
    const controller=new AbortController();this.requests.set(index,controller);
    const promise=(async()=>{
      let started=performance.now();this.stats.page_requests++;const response=await this.read(page.path,{cache:'force-cache',signal:controller.signal});
      need(response.ok,'图集读取失败');
      let blob;
      if(!this.shouldVerifyHashes()&&typeof response.blob==='function'){
        blob=await response.blob();
        this.stats.request_ms+=performance.now()-started;started=performance.now();
      }else{
        const bytes=await response.arrayBuffer();
        this.stats.request_ms+=performance.now()-started;started=performance.now();
        need(await sha(bytes)===page.sha256,'图集指纹不符');this.stats.verify_ms+=performance.now()-started;started=performance.now();
        blob=new Blob([bytes],{type:page.path.endsWith('.webp')?'image/webp':'image/png'});
      }
      const bitmap=await this.decode(blob);this.stats.decode_ms+=performance.now()-started;
      if(controller.signal.aborted){bitmap.close?.();throw controller.signal.reason;}
      if(bitmap.width!==page.width||bitmap.height!==page.height){bitmap.close?.();throw new Error('战斗图集尺寸不符');}
      const bytesCount=page.width*page.height*4;
      this.stats.page_decodes++;this.pages.set(index,{bitmap,used:++this.clock,bytes:bytesCount,cpuBytes:bytesCount});ownBitmap(bitmap,this,index);
      this.stats.peak_decoded_bytes=Math.max(this.stats.peak_decoded_bytes,[...this.pages.values()].reduce((sum,e)=>sum+e.bytes,0));return bitmap;
    })();
    this.pending.set(index,promise);
    try{return await promise;}finally{if(this.pending.get(index)===promise){this.pending.delete(index);this.requests.delete(index);}this.prune();}
  }
  async preparePaths(paths,{scope='battle',onProgress=()=>{},onPageReady=null,isCurrent=()=>true,upgradeStatic=true,staticImages,preparedImages,concurrency=4,regionFilters=null,keepCpu=true}={}){
    const data=await this.catalog(),required=new Set(),leased=new Set(),entries=new Map(),reused=new Set();
    need(isCurrent(),'资源准备已取消');
    for(const path of new Set(paths)){
      const key=canonical(path),entry=data.images[key];need(entry,`图片未登记到图集：${path}`);
      const prepared=preparedImages?.get(key);
      if(prepared&&(prepared.pool!==this||prepared.regions.every(region=>{
        const entry=this.pages.get(region[4]);
        return entry&&(!keepCpu||!isBitmapCpuReleased(entry.bitmap));
      }))){
        entries.set(path,prepared);reused.add(path);
        if(prepared.pool===this)for(const region of prepared.regions){required.add(region[4]);if(keepCpu)this.keepCpuPages.add(region[4]);}
        continue;
      }
      const filter=regionFilters?.get?.(key);
      const regions=filter?entry.regions.filter(filter):entry.regions;
      const filtered=Boolean(filter&&regions.length&&regions.length<entry.regions.length);
      entries.set(path,{packed:true,path,width:entry.width,height:entry.height,regions:regions.length?regions:entry.regions,filtered,pool:this});
    }
    let cancelled=false;
    const claim=index=>{if(!leased.has(index)){leased.add(index);this.leases.set(index,(this.leases.get(index)??0)+1);}};
    const releaseLeases=()=>{
      for(const index of leased){const count=this.leases.get(index)-1;if(count)this.leases.set(index,count);else this.leases.delete(index);}
      leased.clear();};
    const operation={cancel(){cancelled=true;releaseLeases();}},current=()=>!cancelled&&isCurrent();
    if(!this.preparations.has(scope))this.preparations.set(scope,new Set());this.preparations.get(scope).add(operation);
    try{
      for(const index of required)claim(index);
      const upgrades=[],upgradingPaths=new Set();
      if(upgradeStatic)for(const path of entries.keys()){
        if(reused.has(path))continue;
        const key=canonical(path);
        let hd=staticImages?.get(key);
        if(!hd){
          hd=loadHdImage(path,data.images[key]);
          if(hd)staticImages?.set(key,hd);
        }
        if(hd){
          upgradingPaths.add(path);
          upgrades.push(hd.then(image=>{
            if(!image||!current())return;
            entries.set(path,image);
            if(onPageReady){
              if(image.packed)for(const r of image.regions){const e=image.pool?.pages?.get(r[4]);if(e?.bitmap)onPageReady(e.bitmap);}
              else onPageReady(image);
            }
          }));
        }
      }
      const animations=new Map(),animationPages=new Map(),originalPages=new Set();
      const plans=[];
      for(const [path,entry] of entries){
        if(reused.has(path)||upgradingPaths.has(path)||entry.pool!==this)continue;
        for(const region of entry.regions)originalPages.add(region[4]);
        const plan=hdAnimation(path,data.images[canonical(path)]);
        if(plan)plans.push(plan.then(animation=>{
          if(!animation)return;
          animations.set(path,animation);
          const activeCells=entry.filtered?new Set(entry.regions.map(([x,y])=>animation.cell(x,y))):null;
          for(const [cellIdx,frame] of animation.frames){
            if(activeCells&&!activeCells.has(cellIdx))continue;
            for(const [index,page] of frame.pages)if(!this.failedAnimationPages.has(index))animationPages.set(index,page);
          }
        }));
      }
      if(plans.length)await Promise.all(plans);
      need(current(),'资源准备已取消');
      // Identify original SD pages definitely needed (paths with no usable HD
      // replacement, e.g. shadows & intrinsic layers) so they fetch and decode
      // in parallel with HD animation pages and static HD images instead of
      // stalling behind them.
      const definiteOriginals=new Set();
      for(const [path,entry] of entries){
        if(reused.has(path)||upgradingPaths.has(path)||entry.pool!==this)continue;
        const projected=selectAnimationRegions(entry,animations.get(path),index=>!this.failedAnimationPages.has(index));
        for(const region of projected)if(originalPages.has(region[4]))definiteOriginals.add(region[4]);
      }
      const initialTasks=[
        ...[...animationPages.keys()].map(index=>({index,hdPage:animationPages.get(index),optional:true})),
        ...[...definiteOriginals].map(index=>({index,hdPage:null,optional:false})),
      ];
      const total=Math.max(1,initialTasks.length+upgrades.length);
      let completed=0;
      onProgress({completed,total});
      const loadTasks=async tasks=>{
        if(!tasks.length)return;
        for(const {index} of tasks)claim(index);
        let next=0;
        // Hold leases until every decoder settles, including cancelled requests.
        const limit=Math.max(1,Number.isInteger(concurrency)?concurrency:4);
        const workers=await Promise.allSettled(Array.from({length:Math.min(limit,tasks.length)},async()=>{
          while(next<tasks.length){
            need(current(),'资源准备已取消');
            const {index,hdPage,optional}=tasks[next++];
            try{
              const bitmap=await this.page(index,hdPage,{keepCpu});
              if(bitmap&&onPageReady&&current())onPageReady(bitmap);
            }
            catch(error){if(!optional||!current())throw error;this.failedAnimationPages.add(index);}
            onProgress({completed:++completed,total});
          }
        }));
        const failure=workers.find(result=>result.status==='rejected');if(failure)throw failure.reason;
      };
      const trackedUpgrades=upgrades.map(p=>p.then(()=>{if(current())onProgress({completed:++completed,total});}));
      await Promise.all([loadTasks(initialTasks),Promise.all(trackedUpgrades)]);
      need(current(),'资源准备已取消');
      for(const path of upgradingPaths){
        const entry=entries.get(path);
        if(entry?.pool===this)for(const region of entry.regions)originalPages.add(region[4]);
      }
      for(const [path,entry] of entries){
        if(reused.has(path)||entry.pool!==this)continue;
        const regions=selectAnimationRegions(entry,animations.get(path),index=>this.pages.has(index));
        if(regions!==entry.regions)entries.set(path,{...entry,regions,originalRegions:entry.regions});
        for(const region of regions)required.add(region[4]);
      }
      const fallbackOriginals=[...required].filter(index=>originalPages.has(index)&&!definiteOriginals.has(index)&&!this.pages.has(index));
      if(fallbackOriginals.length){
        await loadTasks(fallbackOriginals.map(index=>({index,hdPage:null,optional:false})));
        need(current(),'资源准备已取消');
      }
      if(!completed)onProgress({completed:1,total});
      this.scopes.set(scope,required);return entries;
    }finally{
      releaseLeases();const operations=this.preparations.get(scope);operations?.delete(operation);if(!operations?.size)this.preparations.delete(scope);
      this.prune();
    }
  }
  async prepare(descriptors,options){
    const data=await this.catalog();
    for(const asset of descriptors){const row=data.images[canonical(asset.path)];
      need(row&&row.sha256===asset.sha256&&row.width===asset.width&&row.height===asset.height,`来源图片与图集不一致：${asset.path}`);
    }
    return this.preparePaths(descriptors.map(a=>a.path),options);
  }
  async pageDescriptors(paths){
    const data=await this.catalog();
    return new Map(await Promise.all([...new Set(paths)].map(async path=>{
      const image=data.images[canonical(path)];need(image,`图片未登记到图集：${path}`);
      const animation=await hdAnimation(path,image);
      const regions=selectAnimationRegions(image,animation,index=>!this.failedAnimationPages.has(index));
      return [path,new Map(regions.map(([, , , , index])=>[index,data.pages[index]??animation.pages.get(index)]))];
    })));
  }
  async pathsWithinBudget(paths,bytes){
    const included=new Set(),selected=[];
    for(const [path,pages] of await this.pageDescriptors(paths)){
      const additional=[...pages].filter(([id])=>!included.has(id));
      const cost=additional.reduce((sum,[,page])=>sum+page.width*page.height*4,0);
      if(cost>bytes)continue;
      for(const [index] of additional)included.add(index);
      bytes-=cost;selected.push(path);
    }
    return selected;
  }
  residentImage(path){
    const image=this.data?.images[canonical(path)];
    if(!image)return null;
    const regions=selectAnimationRegions(image,knownHdAnimation(image),index=>!this.failedAnimationPages.has(index));
    if(!regions.every(region=>this.pages.has(region[4])))return null;
    return {packed:true,path,width:image.width,height:image.height,regions,pool:this};
  }
  has(descriptors){return Boolean(this.data)&&descriptors.every(asset=>{
    const image=this.data.images[canonical(asset.path)];if(!image)return false;
    return selectAnimationRegions(image,knownHdAnimation(image),index=>!this.failedAnimationPages.has(index))
      .every(region=>this.pages.has(region[4]));
  });}
  createScope(label='battle'){
    const scope=Symbol(label),pool=this;let closed=false;
    return {scope,get closed(){return closed;},
      prepare(descriptors,options={}){need(!closed,'资源会话已关闭');const current=options.isCurrent??(()=>true);
        return pool.prepare(descriptors,{...options,scope,isCurrent:()=>!closed&&current()});},
      preparePaths(paths,options={}){need(!closed,'资源会话已关闭');const current=options.isCurrent??(()=>true);
        return pool.preparePaths(paths,{...options,scope,isCurrent:()=>!closed&&current()});},
      hold(indices){need(!closed,'资源会话已关闭');pool.scopes.set(scope,new Set(indices));},
      release(options){if(closed)return;closed=true;pool.release(scope,options);}};
  }
  release(scope,{evict=false}={}){
    const released=this.scopes.get(scope);
    this.scopes.delete(scope);
    for(const operation of this.preparations.get(scope)??[])operation.cancel();
    if(evict&&released){
      const held=new Set([...this.scopes.values()].flatMap(set=>[...set]));
      for(const index of released){
        const entry=this.pages.get(index);
        if(entry&&!held.has(index)&&!this.leases.has(index))this.evictPage(index,entry);
      }
    }
    this.prune();
  }
  evictPage(index,entry){
    this.pages.delete(index);this.keepCpuPages.delete(index);evictBitmap(entry.bitmap);this.stats.evictions++;
  }
  prune(){
    let bytes=[...this.pages.values()].reduce((sum,e)=>sum+e.bytes,0);
    const held=new Set([...this.scopes.values()].flatMap(set=>[...set]));
    for(const [index,controller]of this.requests)if(!held.has(index)&&!this.leases.has(index))controller.abort(new Error('战斗资源请求已取消'));
    for(const [index,entry]of [...this.pages].sort((a,b)=>a[1].used-b[1].used)){
      if(bytes<=this.budgetBytes)break;
      if(held.has(index)||this.leases.has(index))continue;
      this.evictPage(index,entry);bytes-=entry.bytes;
    }
  }
  snapshot(){const held=new Set([...this.scopes.values()].flatMap(set=>[...set]));
    let bytes=0,cpuBytes=0,active=0;
    for(const [index,e]of this.pages){bytes+=e.bytes;cpuBytes+=e.cpuBytes??e.bytes;if(held.has(index))active+=e.bytes;}
    return {...this.stats,resident_pages:this.pages.size,decoded_bytes:bytes,cpu_decoded_bytes:cpuBytes,active_decoded_bytes:active,inactive_cache_bytes:bytes-active,budget_bytes:this.budgetBytes};}
  dispose(){for(const operations of this.preparations.values())for(const operation of operations)operation.cancel();for(const controller of this.requests.values())controller.abort(new Error('战斗资源已释放'));for(const entry of this.pages.values()){evictBitmap(entry.bitmap);}this.pages.clear();this.keepCpuPages.clear();this.scopes.clear();}
}

export const battleResources=new BattleResources();
