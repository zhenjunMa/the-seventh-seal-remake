import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {BattleResources,drawBattleImage} from '../web/core/battle/battle_resources.mjs';
import {BattleView} from '../web/battle_view.mjs';
import {BattleAssetPlan} from '../web/core/battle/battle_asset_plan.mjs';
import {battleCoreHudPaths} from '../web/battle_menu_view.mjs';
import {selectAnimationRegions} from '../web/core/resources/hd_animations.mjs';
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

test('BattleSurface.setUploadFloor pauses lower-priority uploads during battle entry and resumes them afterwards',async()=>{
  const uploaded=[];
  const scene={game:{renderer:{gl:null}},textures:{
    addImage(key,source){uploaded.push(source.name);return {key,source:[{width:source.width,height:source.height}],frames:{},setFilter(){},has:()=>false,add:()=>{},remove:()=>{}};},
    remove(){}
  }};
  const surface=new BattleSurface(scene),clock=new ActionClock();
  const entry={name:'entry',width:16,height:16},party={name:'party',width:16,height:16};
  surface.setUploadFloor(1);
  const pParty=surface.prepareBitmap(party,{clock,priority:'party'});
  const pEntry=surface.prepareBitmap(entry,{clock,priority:'entry'});
  await Promise.resolve();
  assert.deepEqual(uploaded,['entry']);
  clock.advance(16);await Promise.resolve();await Promise.resolve();
  assert.deepEqual(uploaded,['entry']);
  surface.setUploadFloor(Infinity);
  clock.advance(16);await Promise.all([pEntry,pParty]);
  assert.deepEqual(uploaded,['entry','party']);
  surface.destroy();clock.destroy();
});

test('entryPreviewPages includes stage sky, ground and scenery frames rather than dropping sky via numeric arg',()=>{
  const bitmap=name=>({name});
  const packed=(width,height,name)=>({packed:true,width,height,regions:[[0,0,width,height,0,0,0]],pool:{clock:0,pages:new Map([[0,{bitmap:bitmap(name)}]])}});
  const stageMeta={
    layers:[
      {id:'sky',source:{width:640,height:240},frames:[{path:'assets/stages/s/sky.png'}]},
      {id:'ground',source:{width:640,height:240},frames:[{path:'assets/stages/s/ground.png'}]},
      {id:'prop',source:{width:100,height:100},frames:[{path:'assets/stages/s/prop.png'}]},
    ],
    default_composition:{
      sky:{layer_id:'sky',initial_frame:0,source_rect:[0,0,640,240]},
      ground:{layer_id:'ground',frame:0,source_rect:[0,0,640,240]},
      scene_objects:[{layer_id:'prop',frame:0,source_rect:[0,0,100,100]}],
    },
  };
  const view=Object.create(BattleView.prototype);
  Object.assign(view,{
    stageMeta,roster:[],lifecycleMeta:null,assetPlan:null,
    images:new Map([
      ['/assets/stages/s/sky.png',packed(640,240,'sky-page')],
      ['/assets/stages/s/ground.png',packed(640,240,'ground-page')],
      ['/assets/stages/s/prop.png',packed(100,100,'prop-page')],
    ]),
  });
  const pages=view.entryPreviewPages({lifecycle_events:[]});
  assert.deepEqual([...pages].map(p=>p.name).sort(),['ground-page','prop-page','sky-page']);
});

test('BattleAssetPlan.opening isolates stage and frame0 poses while entryStreamBatches streams only selected entries',()=>{
  const framePair=(role,sf)=>({source_frame:sf,main:{path:`assets/${role}/f${sf}.png`},intrinsic:{active:false,path:`assets/${role}/i${sf}.png`}});
  const descriptors=['/assets/stage.png','/assets/001/shadow.png','/assets/battle_ui/fight_var_text/0.png',
    ...[0,1,2,10,11,20,21,30].map(sf=>`/assets/001/f${sf}.png`)].map(path=>({path,owners:path.includes('stage')||path.includes('fight_var_text')?['shared']:['001']}));
  const role={
    id:'001',frame_width:100,frame_height:100,
    shadow:{sheet:'/assets/001/shadow.png',columns:10,frame_width:10,frame_height:10},
    actions:[
      {index:0,first_frame:0,frame_count:3,sheet:'/a0.png'},
      {index:1,first_frame:10,frame_count:2,sheet:'/a1.png'},
      {index:2,first_frame:20,frame_count:2,sheet:'/a2.png'},
      {index:3,first_frame:30,frame_count:1,sheet:'/a3.png'},
    ],
    idle:{action_index:0,frames:[0,1,2]},
    idle_sequence:{segments:[{action_index:0,frames:[0,1,2]}]},
    reaction:{action_index:3,frames:[0]},
    response_skills:[{skill_id_raw:1,segments:[{action_index:3,frames:[0]}]}],
  };
  const boss={
    id:'033',frame_width:200,frame_height:200,
    shadow:{sheet:'/assets/033/shadow.png',columns:10,frame_width:10,frame_height:10},
    actions:[{index:0,first_frame:0,frame_count:4,sheet:'/assets/033/action_00.png'}],
    idle:{action_index:0,frames:[0,1,2,3]},
    idle_sequence:{segments:[{action_index:0,frames:[0,1,2,3]}]},
    reaction:{action_index:0,frames:[0]},
  };
  const lifecycleMeta={roles:[
    {id:'001',skills:[
      {skill_id_raw:11,chr_skill_index:11,segments:[{action_index:1,frames:[0,1]}],timeline:[{kind:'sprite',action_index:1,action_frame:0},{kind:'sprite',action_index:1,action_frame:1}]},
      {skill_id_raw:11,chr_skill_index:12,segments:[{action_index:2,frames:[0,1]}],timeline:[{kind:'sprite',action_index:2,action_frame:0},{kind:'sprite',action_index:2,action_frame:1}]},
    ]},
    {id:'033',skills:[{skill_id_raw:11,chr_skill_index:4,segments:[],timeline:[]}]},
  ]};
  const pairs=new Map([0,1,2,10,11,20,21,30].map(sf=>[`001:${sf}`,framePair('001',sf)]));
  const allDescriptors=[...descriptors,{path:'/assets/033/shadow.png',owners:['033']},{path:'/assets/033/action_00.png',owners:['033']},
    {path:'/assets/battle_status/039/main.png',owners:['shared']},{path:'/assets/battle_status/039/intrinsic.png',owners:['shared']},
    {path:'/assets/battle_status/002/main.png',owners:['shared']}];
  const dummySkill={id:'001_0',actor_id:'001',fixed_raw_hex:'00'.repeat(0x41d)};
  const plan=new BattleAssetPlan({meta:{roles:[role,boss],effects:[]},lifecycleMeta,descriptors:allDescriptors,pairs,
    actors:[{id:'001'},{id:'033',equipment_passives:[{effect_id_raw:39,mode_raw:7}]}],skills:{'001_0':dummySkill},inventory:[]});
  assert.ok(plan.startingStatuses.has('/assets/battle_status/039/intrinsic.png'),'boss equipment passive status 039 is tracked as starting status');
  assert.ok(plan.deferredStatuses.has('/assets/battle_status/039/intrinsic.png'),'boss equipment passive status 039 survives status filtering');
  assert.equal(plan.deferredStatuses.has('/assets/battle_status/002/main.png'),false,'unused status 002 stays filtered out');
  assert.ok(plan.opening.has('/assets/stage.png'));
  // Living actor with multi-frame sprite entries defers idle out of opening;
  // appearance-only boss includes frame-0-filtered idle sheet in opening.
  assert.equal(plan.opening.has('/assets/001/f0.png'),false);
  assert.ok(plan.opening.has('/assets/001/f10.png'));
  assert.equal(plan.opening.has('/assets/001/f11.png'),false);
  assert.equal(plan.opening.has('/assets/001/f30.png'),false);
  assert.equal(plan.opening.has('/assets/battle_ui/fight_var_text/0.png'),false);
  assert.ok(plan.opening.has('/assets/033/action_00.png'));
  assert.ok(plan.openingRegionFilters.has('/assets/033/action_00.png'));
  const bossFilter=plan.openingRegionFilters.get('/assets/033/action_00.png');
  assert.equal(bossFilter([0,0,200,200]),true,'frame 0 passes opening filter');
  assert.equal(bossFilter([200,0,200,200]),false,'frame 1 is filtered out of opening');
  assert.ok(plan.deferredReactions.has('/assets/001/f30.png'));
  assert.ok(plan.deferredReactions.has('/assets/battle_ui/fight_var_text/0.png'));
  assert.ok(plan.openingRegionFilters.has('/assets/001/shadow.png'));
  const batches=plan.entryStreamBatches({lifecycle_events:[
    {kind:'entry',actor_id:'001',source_skill_index:11},
    {kind:'entry',actor_id:'033',source_skill_index:4},
  ]});
  assert.ok(batches[0].paths.has('/assets/033/action_00.png'),'appearance-only boss upgrades full idle in batch 1');
  const streamed=new Set(batches.flatMap(b=>[...b.paths]));
  assert.ok(streamed.has('/assets/001/f11.png'),'selected entry frame 1 is streamed');
  assert.ok(streamed.has('/assets/001/f0.png')&&streamed.has('/assets/001/f1.png'),'deferred idle frames are streamed');
  assert.ok(streamed.has('/assets/battle_status/039/intrinsic.png'),'starting passive status 039 is streamed during entry');
  assert.equal(streamed.has('/assets/001/f21.png'),false,'unselected entry variant is skipped');
});

test('selectAnimationRegions only emits HD frames for active filtered cells',()=>{
  const plan={
    cell:(x)=>Math.floor(x/100),
    frames:new Map([
      [0,{regions:[[0,0,100,100,'hd0',0,0,2]],pages:new Map([['hd0',{}]])}],
      [1,{regions:[[100,0,100,100,'hd1',0,0,2]],pages:new Map([['hd1',{}]])}],
    ]),
  };
  const filtered={regions:[[0,0,100,100,0,0,0]]};
  const regions=selectAnimationRegions(filtered,plan,()=>true);
  assert.deepEqual(regions,[[0,0,100,100,'hd0',0,0,2]]);
});

test('battleCoreHudPaths keeps opening HUD and active wheel combo icons while deferring unused bulk assets',()=>{
  const manifest={
    menus:[
      {id:'fight_stat',images:[{image:'a/stat.png'}]},
      {id:'fight_info',images:[{image:'a/info.png'}]},
      {id:'game002d',images:[{image:'a/wheel.png'}]},
      {id:'fight001',images:[{image:'a/skills_list.png'}]},
    ],
    assets:{
      fight_role_name:{frames:[{image:'a/r1.png'},{image:'a/r2.png'},{image:'a/r3.png'}]},
      time_bar:{frames:[{image:'a/tb.png'}]},
      name_ball:{frames:Array.from({length:176},(_,i)=>({image:`a/nb_${i}.png`}))},
      hit:{frames:[{image:'a/hit0.png'},{image:'a/hit1.png'}]},
      fight_cursor1:{frames:[{image:'a/c0.png'},{image:'a/c1.png'}]},
    },
  };
  const core=new Set(battleCoreHudPaths(manifest,{partyIds:['001'],wheelSlots:[{type:1,icon:5,color:0}]}));
  assert.ok(core.has('a/stat.png')&&core.has('a/r1.png')&&core.has('a/c0.png')&&core.has('a/nb_5.png')&&core.has('a/nb_93.png'));
  assert.equal(core.has('a/skills_list.png'),false);
  assert.equal(core.has('a/r2.png'),false);
  assert.equal(core.has('a/nb_0.png'),false);
  assert.equal(core.has('a/hit0.png'),false);
  assert.equal(core.has('a/c1.png'),false);
});
