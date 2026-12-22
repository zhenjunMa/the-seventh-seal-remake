import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {BattleResources,drawBattleImage} from '../web/core/battle/battle_resources.mjs';
import {BattleView} from '../web/battle_view.mjs';
import {BattleSurface} from '../web/phaser/rendering/battle_surface.mjs';
import {TextureCache} from '../web/phaser/rendering/texture_cache.mjs';
import {ActionClock} from '../web/phaser/components/action_clock.mjs';
import {ownBitmap} from '../web/core/resources/bitmap_residency.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function fixture({budgetBytes=128,failOnce=false}={}){
  const bytes=[new Uint8Array([1,2]),new Uint8Array([3,4])],calls=[],closed=[];
  const data={schema:'seventh-seal-battle-packs',version:1,pages:bytes.map((b,i)=>({path:`/assets/battle_packs/${String(i).repeat(24)}.png`,sha256:hash(b),width:4,height:4})),
    images:{'/a.png':{sha256:'a'.repeat(64),width:10,height:8,regions:[[2,3,2,2,0,1,1]]},'/b.png':{sha256:'b'.repeat(64),width:4,height:4,regions:[[0,0,4,4,1,0,0]]},'/empty.png':{sha256:'c'.repeat(64),width:2,height:2,regions:[]}},
    manifests:{'/data/test.json':{sha256:'d'.repeat(64),value:{roles:[]}}}};
  const pool=new BattleResources({budgetBytes,read:async(path,options)=>{calls.push({path,options});if(path.endsWith('.json'))return {ok:true,json:async()=>structuredClone(data)};
    const index=data.pages.findIndex(p=>p.path===path);return {ok:true,arrayBuffer:async()=>bytes[index].slice().buffer};},
    decode:async blob=>{const index=new Uint8Array(await blob.arrayBuffer())[0]===1?0:1;if(failOnce&&index===1){failOnce=false;throw Error('decode failed');}return {width:4,height:4,close:()=>closed.push(index)};}});
  return {pool,calls,closed,data};
}
test('concurrent views coalesce one verified bitmap and preserve independent source geometry',async()=>{
  const {pool,calls}=fixture();const [a,b]=await Promise.all([pool.preparePaths(['/a.png','/empty.png'],{scope:'actors'}),pool.preparePaths(['/a.png'],{scope:'hud'})]);
  assert.equal(pool.snapshot().page_requests,1);assert.equal(pool.snapshot().page_decodes,1);
  assert.equal(a.get('/a.png').width,10);assert.equal(b.get('/a.png').pool,pool);
  await pool.preparePaths(['/a.png'],{scope:'actors'});assert.equal(pool.snapshot().page_requests,1);
  assert.equal(calls.filter(c=>c.path.endsWith('.png')).length,1);
});
test('packed draw clips a trimmed region in original coordinates, with correct scaled destination',async()=>{
  const {pool}=fixture(),images=await pool.preparePaths(['/a.png','/empty.png']);const calls=[],context={drawImage:(...args)=>calls.push(args)};
  drawBattleImage(context,images.get('/a.png'),3,3,4,4,100,200,8,12);
  assert.deepEqual(calls[0].slice(1),[2,1,1,2,100,200,2,6]);
  drawBattleImage(context,images.get('/empty.png'),0,0);assert.equal(calls.length,1);
  drawBattleImage(context,{native:true},1,2);assert.deepEqual(calls[1],[{native:true},1,2]);
});
test('unused pages obey the decoded LRU budget; required pages stay alive and evicted pages can reload',async()=>{
  const {pool,closed}=fixture({budgetBytes:64});await pool.preparePaths(['/a.png'],{scope:'actors'});
  await pool.preparePaths(['/b.png'],{scope:'actors'});assert.deepEqual(closed,[0]);assert.equal(pool.snapshot().decoded_bytes,64);
  await pool.preparePaths(['/a.png'],{scope:'actors'});assert.deepEqual(closed,[0,1]);assert.equal(pool.snapshot().page_requests,3);
});
test('failed decoding leaves no prepared scope and is retryable; source/hash mismatches fail closed',async()=>{
  const {pool,data}=fixture({failOnce:true});await assert.rejects(pool.preparePaths(['/a.png','/b.png']),/decode failed/);assert.equal(pool.scopes.has('battle'),false);
  await pool.preparePaths(['/b.png']);assert.equal(pool.snapshot().page_decodes,2);
  await assert.rejects(pool.prepare([{path:'/a.png',width:10,height:8,sha256:'e'.repeat(64)}]),/来源图片/);
  const another=fixture();another.data.pages[0].sha256='0'.repeat(64);await assert.rejects(another.pool.preparePaths(['/a.png']),/指纹/);
  const json=await pool.json('/data/test.json','d'.repeat(64));json.roles.push('mutation');assert.deepEqual((await pool.json('/data/test.json')).roles,[]);
  await assert.rejects(pool.json('/data/test.json','0'.repeat(64)),/来源清单/);
});
test('cancelled preparation and a throwing progress callback cannot take scope ownership or leak leases',async()=>{
  const {pool}=fixture();await pool.preparePaths(['/a.png'],{scope:'actors'});const before=pool.scopes.get('actors');
  await assert.rejects(pool.preparePaths(['/b.png'],{scope:'actors',isCurrent:()=>false}),/取消/);assert.equal(pool.scopes.get('actors'),before);assert.equal(pool.leases.size,0);
  await assert.rejects(pool.preparePaths(['/b.png'],{onProgress:()=>{throw Error('progress cancelled');}}),/progress cancelled/);assert.equal(pool.leases.size,0);
});
test('prepared BattleView switches actor sets without re-reading metadata or loading absent roles',async()=>{
  let jsonReads=0;const selections=[],scopes=new Map();
  const view=new BattleView({canvas:{getContext:()=>({})},metadataPath:'/data/party_battle_view.json',itemMetadataPath:'/data/item_presentation.json',lifecycleMetadataPath:'/data/battle_lifecycle.json',
    jsonLoader:async path=>{jsonReads++;return JSON.parse(await readFile(new URL('../web'+path,import.meta.url),'utf8'));},assetLoader:async()=>{throw Error('individual PNG path should not run');}});
  view.resourcePool={scopes,prepare:async descriptors=>{selections.push(descriptors);scopes.set('battle-actors',new Set());return new Map(descriptors.map(a=>[a.path,{width:a.width,height:a.height}]));}};
  await view.prepare({actors:[{id:'001'},{id:'enemy',resource_id:'012'}]});const count=jsonReads;
  assert.ok(selections[0].some(a=>a.owners.includes('001')));assert.ok(selections[0].some(a=>a.owners.includes('012')));
  assert.ok(!selections[0].some(a=>a.owners.length===1&&['002','011','013'].includes(a.owners[0])));
  const selectedPaths=()=>new Set(selections.at(-1).map(asset=>asset.path));
  const effectPaths=id=>{
    const effect=view.meta.effects.find(effect=>effect.id===id);
    return effect.layer_order?effect.layer_order.map(layer=>effect[`${layer}_sheet`]):[effect.sheet];
  };
  for(const id of ['m32Awz01','m32Awz02','m32Awz03','m32Awz04','m04Swz11']){
    assert.ok(effectPaths(id).every(path=>!selectedPaths().has(path)),`${id} belongs to an absent caster`);
  }
  for(const id of ['BFr01_Up','_iRelife','_iReHP','_iReMP','_iReSTfz']){
    assert.ok(effectPaths(id).every(path=>selectedPaths().has(path)),`${id} must survive contact/revival/item closure`);
  }
  const shared=selections[0].filter(asset=>asset.owners.includes('shared'));
  assert.equal(shared.length,21);
  assert.ok(shared.every(asset=>/\/battle_ui\/fight_(?:var_textb?|miss_text)\//.test(asset.path)),'only damage feedback is battle-global; skill effects retain their owners');
  const sharedEffect=selections[0].find(asset=>asset.path===effectPaths('_DutyN')[0]);
  assert.ok(sharedEffect.owners.includes('001')&&sharedEffect.owners.includes('002'));
  await view.prepare({actors:[{id:'002'},{id:'enemy',resource_id:'013'}]});assert.equal(jsonReads,count);
  assert.ok(selections[1].some(a=>a.owners.includes('013')));
  assert.ok(effectPaths('m01Awz02').every(path=>!selectedPaths().has(path)),'switching roster removes the previous caster effect');
  assert.ok(effectPaths('_DutyN').every(path=>selectedPaths().has(path)),'another owner retains a shared effect');
  await view.prepare({actors:[{id:'004'},{id:'enemy',resource_id:'032'}]});assert.equal(jsonReads,count);
  for(const id of ['m32Awz01','m04Swz11','BSn02_Nu','_iRelife']){
    assert.ok(effectPaths(id).every(path=>selectedPaths().has(path)),`${id} is restored for its actual caster`);
  }
});


test('different stages share immutable definitions and compiled lifecycle tables while sessions stay independent',async()=>{
 const reads=[];
 const jsonLoader=async path=>{reads.push(path);return JSON.parse(await readFile(new URL('../web'+path,import.meta.url),'utf8'));};
 const make=stage=>new BattleView({canvas:{getContext:()=>({})},jsonLoader,assetLoader:async asset=>({width:asset.width,height:asset.height}),
  metadataPath:'/data/party_battle_view.json',itemMetadataPath:'/data/item_presentation.json',
  lifecycleMetadataPath:'/data/battle_lifecycle.json',stageMetadataPath:`/data/stages/${stage}.json`});
 const first=make('stage01'),second=make('stage02');
  try{
   const options={actors:[{id:'001'},{id:'enemy-0',resource_id:'012'}],skills:{},inventory:[],staged:true};
   await Promise.all([first.prepare(options),second.prepare(options)]);
  assert.equal(reads.filter(path=>path==='/data/party_battle_view.json').length,1);
  assert.equal(first.definition,second.definition);assert.equal(first.meta,second.meta);
  assert.equal(first.lifecycle.roles,second.lifecycle.roles);
  assert.notEqual(first.stageMeta,second.stageMeta);assert.notEqual(first.lifecycle.channels,second.lifecycle.channels);
  assert.notEqual(first.playbackRuntime,second.playbackRuntime);assert.notEqual(first.resourceScopes,second.resourceScopes);
  assert.ok(Object.isFrozen(first.meta.roles[0].actions[0]));
  assert.throws(()=>first.alternateLayers.set('invalid',{}),TypeError);
  assert.throws(()=>first.lifecycle.roles.clear(),TypeError);
  assert.throws(()=>{first.meta.roles[0].actions[0].frame_count++;},TypeError);
  first.stop();assert.equal(second.ready,true);assert.equal(second.resourceScopes.size,1);
 }finally{first.destroy();second.destroy();}
});

test('preparePaths respects background decode concurrency limit',async()=>{
  let active=0,peak=0;
  const bytes=[0,1,2,3].map(i=>new Uint8Array([i+1]));
  const data={schema:'seventh-seal-battle-packs',version:1,
    pages:bytes.map((b,i)=>({path:`/assets/battle_packs/${String(i).repeat(24)}.png`,sha256:hash(b),width:4,height:4})),
    images:Object.fromEntries(bytes.map((_,i)=>[`/p${i}.png`,{sha256:String(i).repeat(64),width:4,height:4,regions:[[0,0,4,4,i,0,0]]}])),
    manifests:{}};
  const pool=new BattleResources({budgetBytes:1024,
    read:async path=>{
      if(path.endsWith('.json'))return {ok:true,json:async()=>structuredClone(data)};
      active++;peak=Math.max(peak,active);
      await new Promise(r=>setTimeout(r,5));
      active--;
      const index=data.pages.findIndex(p=>p.path===path);
      return {ok:true,arrayBuffer:async()=>bytes[index].slice().buffer};
    },
    decode:async()=>({width:4,height:4,close(){}})});
  await pool.preparePaths(['/p0.png','/p1.png','/p2.png','/p3.png'],{concurrency:2});
  assert.equal(peak,2);
});

test('BattleSurface.prepareEntryImages caps background uploads to one per frame and allows urgent flush',async()=>{
  const uploaded=[];
  const scene={game:{renderer:{gl:null}},textures:{
    addImage(key,source){uploaded.push(source);return {key,source:[{width:source.width,height:source.height}],frames:{},setFilter(){},has:()=>false,add:()=>{},remove:()=>{}};},
    remove(){}
  }};
  const surface=new BattleSurface(scene),clock=new ActionClock();
  const s1={width:16,height:16},s2={width:16,height:16},s3={width:16,height:16};
  const images=new Map([['a',s1],['b',s2],['c',s3]]);
  const pending=surface.prepareEntryImages(images,{clock});
  await Promise.resolve();
  assert.equal(uploaded.length,1);
  clock.advance(16);await Promise.resolve();await Promise.resolve();
  assert.equal(uploaded.length,2);
  clock.advance(16);await pending;
  assert.equal(uploaded.length,3);

  const u1={width:16,height:16},u2={width:16,height:16};
  await surface.prepareEntryImages(new Map([['u1',u1],['u2',u2]]),{clock,urgent:true});
  assert.equal(uploaded.length,5);
  surface.destroy();clock.destroy();
});

test('TextureCache prunes oldest managed atlas textures above atlasBudgetBytes without closing bitmaps',()=>{
  const removed=[];
  const scene={game:{renderer:{gl:null}},textures:{
    addImage(key,source){return {key,source:[{width:source.width,height:source.height}],frames:{},setFilter(){},has:()=>false,add:()=>{},remove:()=>{}};},
    remove(key){removed.push(key);}
  }};
  const cache=new TextureCache(scene,{atlasBudgetBytes:64});
  const pages=new Map(),pool={pages};
  const make=id=>{let closed=false;const bmp={width:4,height:4,close(){closed=true;},get closed(){return closed;}};pages.set(id,{bitmap:bmp});ownBitmap(bmp,pool,id);return bmp;};
  const b0=make(0),b1=make(1);
  cache.begin();cache.texture(b0);cache.prune();
  assert.equal(cache.snapshot().resident,1);
  cache.begin();cache.texture(b1);cache.prune();
  assert.equal(cache.snapshot().resident,1);
  assert.equal(cache.sources.has(b0),false);
  assert.equal(cache.sources.has(b1),true);
  assert.equal(b0.closed,false);
  assert.equal(removed.length,1);
  cache.destroy();
});

test('entry preview pages include opening poses and lifecycle entries without unrelated shared pages',()=>{
  const bitmap=name=>({name});
  const packed=(width,height,regions,pages)=>{
    const pool={clock:0,pages:new Map(pages.map((name,index)=>[index,{bitmap:bitmap(name)}]))};
    return {packed:true,width,height,regions,pool};
  };
  const role={id:'003',idle_sequence:{segments:[{action_index:0,frames:[0]}]},shadow:{sheet:'/shadow.png'}};
  const view=Object.create(BattleView.prototype);
  Object.assign(view,{
    stageMeta:null,roster:[{id:'003',resource_id:'003'}],
    lifecycleMeta:{roles:[{id:'003',skills:[{chr_skill_index:11,lifecycle_entry:true}]}]},
    _role:()=>role,
    assetPlan:{sequence(_role,skill,paths){
      paths.add(skill.lifecycle_entry?'/entry.png':'/idle.png');
    }},
    images:new Map([
      ['/idle.png',packed(10,10,[[0,0,10,10,0,0,0]],['idle-0'])],
      ['/entry.png',packed(10,10,[[0,0,10,10,0,0,0]],['entry-0'])],
      ['/shadow.png',packed(4,4,[[0,0,4,4,0,0,0]],['shadow-0'])],
      ['/shared.png',packed(10,10,[[0,0,10,10,0,0,0]],['shared-0'])],
    ]),
  });
  const pages=view.entryPreviewPages({lifecycle_events:[{kind:'entry',actor_id:'003',source_skill_index:11}]});
  assert.deepEqual([...pages].map(page=>page.name).sort(),['entry-0','idle-0','shadow-0']);
});

test('BattleSurface.prepareBitmap keeps urgent uploads sliced across frames',async()=>{
  const slices=[],deleted=[],added=[];
  const origDoc=globalThis.document;
  globalThis.document={createElement(){
    const c={width:0,height:0,getContext(){return {globalCompositeOperation:'',drawImage(){}};}};
    return c;
  }};
  const gl={
    LINEAR:9729,NEAREST:9728,CLAMP_TO_EDGE:33071,RGBA:6408,UNSIGNED_BYTE:5121,
    TEXTURE0:33984,TEXTURE_2D:3553,TEXTURE_BINDING_2D:32873,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL:37441,UNPACK_FLIP_Y_WEBGL:37440,MAX_TEXTURE_SIZE:3379,
    isContextLost:()=>false,
    getParameter:p=>p===3379?4096:null,
    activeTexture(){},bindTexture(){},pixelStorei(){},
    texSubImage2D(_t,_l,_x,y,_f,_ty,canvas){slices.push({y,w:canvas.width,h:canvas.height});},
  };
  const renderer={
    gl,
    createTexture2D(_m,_min,_mag,_ws,_wt,_f,_p,w,h){return {webGLTexture:{},width:w,height:h,pixels:null};},
    deleteTexture(tex){deleted.push(tex);},
  };
  const scene={game:{renderer},textures:{
    addGLTexture(key,glTex){added.push({key,glTex});return {key,source:[{width:glTex.width,height:glTex.height,glTexture:glTex}],frames:{},setFilter(){},has:()=>false,add:()=>{},remove:()=>{}};},
    remove(){},
  }};
  const surface=new BattleSurface(scene),clock=new ActionClock();
  try{
    const big={width:2048,height:2048};
    const pending=surface.prepareBitmap(big,{clock,sliceHeight:256});
    await Promise.resolve();
    assert.equal(slices.length,1);
    assert.equal(surface.textures.sources.has(big),false);
    clock.advance(16);await Promise.resolve();await Promise.resolve();
    assert.equal(slices.length,2);
    // Urgent access promotes the queue but cannot finish the remaining rows in
    // one synchronous texSubImage2D call.
    const urgent=surface.prepareBitmap(big,{clock,urgent:true});
    await Promise.resolve();
    assert.equal(slices.length,4);
    assert.ok(slices.every(slice=>slice.h===256));
    assert.equal(surface.textures.sources.has(big),false);
    assert.equal(added.length,0);
    clock.advance(16);await Promise.resolve();await Promise.resolve();
    assert.equal(slices.length,7);
    assert.equal(surface.textures.sources.has(big),false);
    clock.advance(16);await Promise.all([pending,urgent]);
    assert.equal(slices.length,8);
    assert.equal(slices.at(-1).y,1792);
    assert.equal(slices.at(-1).h,256);
    assert.equal(surface.textures.sources.has(big),true);
    assert.equal(added.length,1);
    // Eviction while staging frees the staging WebGLTexture.
    const big2={width:2048,height:1024};
    surface.textures.uploadSlice(big2,{sliceHeight:256});
    assert.equal(surface.textures.staging.has(big2),true);
    surface.textures.abortStaging(big2);
    assert.equal(deleted.length,1);
  }finally{
    surface.destroy();clock.destroy();globalThis.document=origDoc;
  }
});
