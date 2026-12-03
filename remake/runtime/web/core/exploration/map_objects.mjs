// Presentation clocks for source ordinary objects. Triggering/collecting an
// object remains an event transaction, never an animation side effect.
import {createNativeRng} from '../battle/combat_rules.mjs';
import {restingMapMechanismState} from './native_map_mechanisms.mjs';

function sourceBytes(hex,size,label){
  if(typeof hex!=='string'||!new RegExp(`^[0-9a-f]{${size*2}}$`,'i').test(hex))throw new Error(`${label}原始记录缺失`);
  const raw=Uint8Array.from(hex.match(/../g),value=>parseInt(value,16));return {raw,view:new DataView(raw.buffer)};
}
function cf1Source(row){
  const {resource}=row,{raw,view}=sourceBytes(row.source_record_raw_hex,0x112,'地图物件');
  if(raw[0xcf]!==1||raw[0xb4]!==row.fixed_clock_raw_b4
    ||view.getUint32(0x3c,true)!==row.initial_frame_raw)throw new Error('CF1地图物件源字段不匹配');
  if(resource.actions?.length!==1)throw new Error('CF1地图物件多动作尚未恢复');
  const action=resource.actions[0],{raw:a,view:v}=sourceBytes(action.source_action_raw_hex,0xac,'地图物件动作');
  const count=v.getUint32(0x0e,true),interval=v.getUint32(1,true),first=v.getUint32(0x72,true);
  const sound=String.fromCharCode(...a.slice(0x56,0x6a)).split('\0')[0];
  const explicit=(a[13]&15)===0,logicalCount=explicit?v.getUint32(0x12,true):count;
  if(a[0]!==0||![0,1].includes(a[13]&15)||(a[13]>>>4)>2||count<1||count>255||first!==0||action.index!==0||action.directions!==1
    ||action.frame_count!==count||action.interval_raw!==interval||action.first_frame!==first
    ||logicalCount<1||(explicit&&logicalCount>0x5c)
    ||action.logical_frames?.length!==logicalCount
    ||action.logical_frames.some((frame,i)=>frame!==(explicit?a[0x16+i]:i)||frame>=count)
    ||(sound&&!/^[A-Za-z0-9_-]+\.wav$/i.test(sound))||a[0x84]||interval===1||interval>0x7fffffff)
    throw new Error('CF1地图物件动作/时钟模式尚未恢复');
  return {count:logicalCount,interval:interval||120,fixed:raw[0xb4]!==0,layer:raw[0xce],restoredLayer:[2,3,1][a[13]>>>4],interactionRecord:view.getUint32(0xf6,true),
    sound:{token:sound,enabled:view.getUint32(0x9e,true)!==0,frame:v.getUint32(0x6a,true),x:view.getInt32(0x26,true),y:view.getInt32(0x2a,true)}};
}
function cf7Source(row){
  const {resource}=row,{raw,view}=sourceBytes(row.source_record_raw_hex,0x112,'CF7地图物件');
  if(raw[0xcf]!==7||raw[0xce]>3||view.getUint32(0xf6,true)!==0
    ||raw[0xb4]!==row.fixed_clock_raw_b4||view.getUint32(0x3c,true)!==row.initial_frame_raw)
    throw new Error('CF7地图物件源字段不匹配或交互尚未恢复');
  if(resource.actions?.length!==2)throw new Error('CF7地图物件动作数量尚未恢复');
  const parsed=resource.actions.map((action,index)=>{
    const {raw:a,view:v}=sourceBytes(action.source_action_raw_hex,0xac,'CF7地图物件动作');
    const physical=v.getUint32(0x0e,true),first=v.getUint32(0x72,true),interval=v.getUint32(1,true);
    const explicit=a[13]===0,count=explicit?v.getUint32(0x12,true):physical;
    if(action.index!==index||a[0]!==0||![0,1].includes(a[13])||physical<1||physical>255
      ||action.frame_count!==physical||action.directions!==1||action.first_frame!==first||action.interval_raw!==interval
      ||interval>0x7fffffff||count<1||(explicit&&count>0x5c)||action.logical_frames?.length!==count
      ||action.logical_frames.some((frame,i)=>frame!==(explicit?a[0x16+i]:i)||frame>=physical)
      ||a.slice(0x56,0x6a).some(Boolean)||a[0x84]||view.getUint32(0x9e+index*4,true)!==0)
      throw new Error('CF7地图物件动作/声音模式尚未恢复');
    return {count,interval,restoredLayer:[2,3,1][a[13]>>>4]};
  });
  if(resource.actions[0].first_frame!==0)throw new Error('CF7地图物件初始物理帧尚未恢复');
  return {count:parsed[0].count,interval:parsed[0].interval,fixed:raw[0xb4]!==0,layer:raw[0xce],restoredLayer:parsed[1].restoredLayer};
}
function activeObjectSource(row){
  const {resource}=row,{raw,view}=sourceBytes(row.source_record_raw_hex,0x112,'机关物件');
  const behavior=raw[0xcf];
  if(![2,9].includes(behavior)||resource.actions?.length!==(behavior===9?3:1))throw new Error('机关物件源动作数量未恢复');
  const actions=resource.actions.map((action,index)=>{
    const {raw:a,view:v}=sourceBytes(action.source_action_raw_hex,0xac,'机关动作');
    const explicit=(a[13]&15)===0,count=v.getUint32(explicit?0x12:0x0e,true);
    const token=String.fromCharCode(...a.slice(0x56,0x6a)).split('\0')[0];
    if(action.index!==index||a[0]!==0||![0,1].includes(a[13]&15)||(a[13]>>>4)>2||action.directions!==1
      ||count<1||action.logical_frames?.length!==count||action.first_frame!==v.getUint32(0x72,true)
      ||action.interval_raw!==v.getUint32(1,true)||action.interval_raw<1
      ||action.logical_frames.some((frame,i)=>frame!==(explicit?a[0x16+i]:i)||frame>=action.frame_count)
      ||(token&&!/^[A-Za-z0-9_-]+\.wav$/i.test(token))||a[0x84]
      ||(behavior===9&&(token||view.getUint32(0x9e+index*4,true)!==0)))
      throw new Error('机关物件动作或声音模式未恢复');
    return {count,interval:action.interval_raw,restoredLayer:[2,3,1][a[13]>>>4],
      sound:{token,enabled:view.getUint32(0x9e+index*4,true)!==0,frame:v.getUint32(0x6a,true),x:view.getInt32(0x26,true),y:view.getInt32(0x2a,true)}};
  });
  return {...actions[0],sounds:actions.map(action=>action.sound),layer:raw[0xce],restoredLayer:actions.at(-1).restoredLayer,fixed:raw[0xb4]!==0};
}

function projectObjectVolume(object,frame,header){
  if(!header?.[0x88])return frame.map(([dx,dy,raw])=>({x:object.cell_x+dx,y:object.cell_y+dy,raw}));

  const scale=2**header[0x145],cellSize=2**header[0x142];
  const samples=[];
  // 411420 projects DGP volume samples onto the isometric DAT grid.
  for(const [dx,dy,raw] of frame){
    for(let row=dy*scale;row<(dy+1)*scale;row++){
      for(let col=dx*scale;col<(dx+1)*scale;col++){
        samples.push({col,row,raw});
      }
    }
  }
  // Adjacent samples can hit the same cell. Keep the original write order.
  return samples.sort((a,b)=>a.row-b.row||a.col-b.col).map(({col,row,raw})=>({
    x:Math.floor((object.x_native+8*(col-row))/cellSize),
    y:Math.floor((object.y_native+4*(col+row))/cellSize),
    raw,
  }));
}

function writeTerrainFrame(rows,frame){
  for(const {x,y,raw}of frame){
    const row=rows[y];
    rows[y]=row.slice(0,x)+(raw===2?'0':'1')+row.slice(x+1);
  }
}

// Walkable spans along the inner faces of the temple pillars, from the
// entrance stairs to the courtyard. Each row uses an exclusive right edge.
const TEMPLE_GATE_FLOOR = [
  [21,21,39], [22,21,39], [23,21,40], [24,21,40], [25,20,40],
  [26,20,41], [27,20,41], [28,20,41], [29,20,41], [30,20,41],
  [31,20,41], [32,20,40], [33,20,39],
];

export function extendMapGateExit(data){
  const finalSeal=data.id==='M71079';
  const target=finalSeal?'M71080':'M72062';
  const exit=data.exits.find(row=>row.id===2&&row.state==='ready'&&row.target_map===target);
  if(!exit)return;
  const [y,left,right]=TEMPLE_GATE_FLOOR[0];
  // Trigger the final seal passage before the open doorway occludes the player.
  const cells=finalSeal?[{x:15,y:18},{x:15,y:19}]
    :Array.from({length:right-left},(_,index)=>({x:left+index,y}));
  const added=cells.filter(({x,y})=>!data.movement.triggers.some(cell=>cell.x===x&&cell.y===y));
  data.exits=data.exits.map(row=>row===exit?{...row,cells:[...row.cells,...added]}:row);
  data.movement={...data.movement,triggers:[...data.movement.triggers,
    ...added.map(cell=>({...cell,id:exit.id,path_gate:true}))]};
}

function templeGateTerrain(object,movement){
  const {cell_x:x,cell_y:y,width_cells:width,height_cells:height}=object;
  // Keep the DGP volume under the animation's control throughout opening and closing.
  const spans=TEMPLE_GATE_FLOOR.flatMap(([row,left,right])=>row>=y&&row<y+height
    ?[[row,left,x],[row,x+width,right]]:[[row,left,right]]);
  const changes=spans.map(([row,left,right])=>({row,left,right,
    closed:movement.rows[row].slice(left,right),open:'0'.repeat(right-left)}));
  return open=>{
    for(const change of changes){
      const {row,left,right}=change,current=movement.rows[row];
      movement.rows[row]=current.slice(0,left)+(open?change.open:change.closed)+current.slice(right);
    }
  };
}

function researchSealTerrain(object,resource,movement,header,cells){
  const {terrain_frames:frames,terrain_width_cells:width,terrain_height_cells:height}=resource;
  const completed=resource.actions.find(action=>action.index===1);
  const openFrame=completed&&frames?.[completed.first_frame+completed.logical_frames.at(-1)];
  if(header[0x88]!==1||header[0x142]!==3||header[0x145]!==1
    ||!cells.length||openFrame?.length!==0||width!==object.width_cells||height!==object.height_cells)
    throw new Error('研究所封印地形来源无效');

  const changes=cells.map(({x,y,raw})=>({x,y,base:movement.rows[y][x],closed:raw===2?'0':'1'}));
  // The completed frame writes no terrain, so a reopened scene uses DAT ground.
  return open=>{
    for(const {x,y,base,closed} of changes){
      const row=movement.rows[y];
      movement.rows[y]=row.slice(0,x)+(open?base:closed)+row.slice(x+1);
    }
  };
}

export class MapObjectRuntime {
  constructor({objects,resources,mapFlagIndex,mapId=null,movement=null,headerRawHex,random=null,onSound=null}) {
    this.mapFlagIndex=mapFlagIndex;this.mapId=mapId;this.lastTime=null;
    this.onSound=onSound;this.movement=movement;
    const researchPillars=mapId?.startsWith('M71077-');
    const researchTerrain=researchPillars||mapId?.startsWith('M71078-')||mapId==='M71079';
    this.researchBaseTerrain=movement&&researchTerrain?[...movement.rows]:null;
    // Scene-local visual CRT, like MapNpcRuntime. The original complete global
    // CRT stream has not been observed; never consume WorldStore/encounter RNG.
    this.rng=createNativeRng((Date.now()^Math.floor(Math.random()*0xffffffff))>>>0);
    this.random=random??(()=>this.rng.next());
    const draw=()=>{const value=this.random();if(!Number.isInteger(value)||value<0||value>32767)throw new Error('地图物件CRT随机值无效');return value;};
    const rows=[...resources].sort((a,b)=>a.index-b.index);
    if(new Set(rows.map(row=>row.index)).size!==rows.length)throw new Error('地图物件索引重复');
    this.actors=[];
    for(const row of rows){
      const {index,resource,behavior_raw_cf}=row;
      if(![1,2,4,7,9].includes(behavior_raw_cf))throw new Error('地图物件待机类型尚未恢复');
      if(mapId&&row.map_id&&mapId!==row.map_id)throw new Error('地图物件源地图不匹配');
      const object=objects.find(object=>object.index===index);
      if(!object)throw new Error('地图光效没有对应物件');
      if(behavior_raw_cf===1&&resource.actions?.length===0){
        // 410B59 skips the animation queue when the DGP has no actions.
        const {raw,view}=sourceBytes(row.source_record_raw_hex,0x112,'地图物件');
        if(raw[0xcf]!==1||view.getUint32(0xf6,true)!==0||resource.terrain_frames
          ||!object.resource_sha256||resource.source?.sha256!==object.resource_sha256)throw new Error('CF1静态物件源记录不匹配');
        object.intrinsic_sheet=resource.static_frame?.intrinsic_sheet;
        continue;
      }
      const source=behavior_raw_cf===1?cf1Source(row):behavior_raw_cf===7?cf7Source(row):[2,9].includes(behavior_raw_cf)?activeObjectSource(row):null;
      const actor={object,resource,behavior:behavior_raw_cf,state:null,frame:0,elapsed:0,loaded:false};
      if(movement&&mapId==='M72061'&&index===0&&behavior_raw_cf===2)
        actor.templeGateTerrain=templeGateTerrain(object,movement);
      if(behavior_raw_cf===4){
        const {raw}=sourceBytes(row.source_record_raw_hex,0x112,'CF4地图物件');
        if(raw[0xcf]!==4||raw[0xce]>3)throw new Error('CF4地图物件源类型或绘制层无效');
        actor.sourceLayer=raw[0xce];
        const action=resource.actions.find(action=>action.index===1);
        const {raw:completed}=sourceBytes(action?.source_action_raw_hex??action?.raw_hex,0xac,'CF4完成动作');
        actor.restoredLayer=[2,3,1][completed[13]>>>4];
        if(actor.restoredLayer===undefined)throw new Error('CF4恢复绘制层模式尚未接入');
      }
      const researchSeal=mapId==='M71075'&&index===9&&behavior_raw_cf===4;
      const researchMechanism=behavior_raw_cf===2&&researchTerrain;
      const header=movement&&(researchSeal||researchMechanism)?sourceBytes(headerRawHex,0x172,'地图头').raw:null;
      const projectVolume=frame=>projectObjectVolume(object,frame,header)
        .filter(({x,y})=>movement.rows[y]?.[x]!==undefined);
      if(movement&&resource.terrain_frames&&[2,7,9].includes(behavior_raw_cf)){
        actor.terrainFrames=resource.terrain_frames.map(projectVolume);
        actor.researchMechanism=researchMechanism;
        if(mapId==='M71079'&&index===1&&behavior_raw_cf===2){
          // The open door leaves a passage on the left of the stone partition.
          // Its projected opening also covers the partition, which stays solid.
          actor.terrainFrames=actor.terrainFrames.map(frame=>frame.map(cell=>
            cell.raw===2&&cell.x>=16&&cell.x<=19&&cell.y>=18&&cell.y<=19
              ?{...cell,raw:1}:cell));
        }
        if(researchPillars&&behavior_raw_cf===2){
          const action=resource.actions[0],last=action.first_frame+action.logical_frames.at(-1);
          // The lowered slab is flush with the floor. Keep its explicit
          // openings and let the DAT determine which surrounding cells stay solid.
          actor.loweredPillarTerrain=actor.terrainFrames[last].filter(cell=>cell.raw===2);
        }
      }
      const largeVolume=resource.terrain_frames&&(object.width_cells>1||object.height_cells>1);
      if(movement&&(researchSeal||largeVolume)){
        const idle=resource.actions.find(action=>action.index===0);
        const physical=idle.first_frame+idle.logical_frames[0];
        const cells=actor.terrainFrames?.[physical]??projectVolume(resource.terrain_frames?.[physical]??[]);
        // The idle footprint stays targetable when an open mechanism clears its collision.
        const footprint=cells.filter(cell=>cell.raw===1);
        if(footprint.length)object.interactionCells=footprint;
        if(researchSeal)actor.sealTerrain=researchSealTerrain(object,resource,movement,header,cells);
      }
      if(source){
        // 410850 draws FF first, but resets logical +22 and displayed +3C to0.
        // FF is retained native metadata, not the initial displayed frame.
        actor.ffRaw=draw()%source.count;
        actor.interval=source.interval+(behavior_raw_cf===1&&!source.fixed?draw()%(source.interval>>>1):0);
        actor.sourceLayer=source.layer;actor.restoredLayer=source.restoredLayer;actor.nativeDisplayZero=true;
        if(behavior_raw_cf===1){actor.interactionRecord=source.interactionRecord;actor.sound=source.sound;}
        if(behavior_raw_cf===7){actor.actionIndex=0;actor.displayActionIndex=0;actor.displayFrame=0;actor.fixed=source.fixed;}
        if([2,9].includes(behavior_raw_cf)){actor.actionIndex=0;actor.displayActionIndex=0;actor.displayFrame=0;actor.sounds=source.sounds;}
      }
      this.actors.push(actor);this.project(actor,0);
    }
    this.draw=draw;
  }
  restoreLocation(location){
    const movement=this.movement;
    if(!movement||movement.validEntry(location.x,location.y))return location;
    const hit=movement.at(location.x,location.y);
    if(hit.reason!=='terrain'||!this.actors.some(actor=>actor.researchMechanism&&
      actor.terrainFrame.some(cell=>cell.raw===1&&cell.x===hit.x&&cell.y===hit.y)))return location;

    // A save made before the projection fix could place the party inside a mechanism.
    let nearest=location,distance=Infinity;
    for(let y=0;y<movement.height;y++)for(let x=0;x<movement.width;x++){
      const cell=movement.cell(x,y);
      if(cell.blocked||cell.trigger)continue;
      const centerX=(x+.5)*movement.cellSize,centerY=(y+.5)*movement.cellSize;
      const offset=(centerX-location.x)**2+(centerY-location.y)**2;
      if(offset>=distance)continue;
      distance=offset;nearest={...location,x:centerX,y:centerY};
    }
    return nearest;
  }
  animate({objectIndex,state,signal}){
    const actor=this.actors.find(actor=>actor.object.index===objectIndex);
    if(![2,7,9].includes(actor?.behavior)||![2,5].includes(state)||actor.behavior===9&&state===5)throw new Error('剧情物件主动类型尚未恢复');
    if(actor.pending)throw new Error('剧情物件上一个动作尚未结束');
    if(signal?.aborted)return Promise.reject(signal.reason);
    // 40C5C0 starts action0 at logical0; closing CF7 restores action0's
    // last logical cursor, leaving its displayed image until the next tick.
    const before={commandState:actor.commandState,actionIndex:actor.actionIndex,displayActionIndex:actor.displayActionIndex,
      displayFrame:actor.displayFrame,frame:actor.frame,state:actor.state,elapsed:actor.elapsed,interval:actor.interval};
    const layerBefore=actor.object.layer;
    const terrainBefore=actor.terrainFrames&&!this.researchBaseTerrain?[...this.movement.rows]:null;
    const restore=()=>{
      Object.assign(actor,before);actor.object.layer=layerBefore;
      if(terrainBefore)this.movement.rows=terrainBefore;
      this.project(actor,before.state);
    };
    actor.commandState=state;actor.actionIndex=actor.behavior===9?1:0;
    actor.frame=state===2?0:actor.resource.actions[0].logical_frames.length-1;
    if(state===2){actor.displayActionIndex=actor.actionIndex;actor.displayFrame=actor.resource.actions[actor.actionIndex].logical_frames[0];}
    this.project(actor,state);
    return new Promise((resolve,reject)=>{
      const abort=()=>{
        signal.removeEventListener('abort',abort);actor.pending=null;restore();reject(signal.reason);
      };
      signal?.addEventListener('abort',abort,{once:true});
      actor.pending=()=>{signal?.removeEventListener('abort',abort);actor.pending=null;resolve(restore);};
    });
  }
  project(actor,state) {
    if([2,7,9].includes(actor.behavior)){
      const action=actor.resource.actions[actor.displayActionIndex];actor.state=state;
      actor.object.motion={main:action.main_bitmap,intrinsic:action.intrinsic_bitmap,shadow:action.shadow_bitmap,
        width:actor.resource.frame_width,height:actor.resource.frame_height,frame:actor.displayFrame};
      // 411420 writes nonzero volume samples into the projected terrain cells.
      // Raw2 clears a cell; raw0 leaves it untouched.
      if(actor.terrainFrames){
        const physical=action.first_frame+actor.displayFrame;
        const frame=(actor.commandState??state)===3
          ?actor.loweredPillarTerrain??actor.terrainFrames[physical]:actor.terrainFrames[physical];
        if(!this.researchBaseTerrain)writeTerrainFrame(this.movement.rows,frame);
        else if(actor.terrainFrame!==frame){
          // Rebuild cells from DAT and the current mechanisms in map order.
          // Cells omitted by an animation frame must stop inheriting its old collision.
          actor.terrainFrame=frame;
          const rows=[...this.researchBaseTerrain];
          for(const mechanism of this.actors){
            if(mechanism.terrainFrame)writeTerrainFrame(rows,mechanism.terrainFrame);
          }
          this.movement.rows=rows;
        }
        actor.templeGateTerrain?.((actor.commandState??state)===3);
      }
      return action;
    }
    // 4137C0: CF4 states 0/1 loop action0; 40CFE0 restores state3 at
    // action1's last logical frame. Never loop the collection action.
    const action=actor.resource.actions.find(action=>action.index===(actor.behavior===4&&state===3?1:0));
    if(!action)throw new Error('地图物件动作缺失');
    actor.state=state;
    if(actor.behavior===4){
      // Live 4137C0 completion hard-writes CE=1. Save load 40CFE0 instead
      // maps the completed action+0D high nibble through [2,3,1]. The scoped
      // forest resources restore layer2; retain that actual source difference.
      actor.object.layer=state===3?(actor.restoredCompleted?actor.restoredLayer:1):actor.sourceLayer;
      if(state===3)actor.frame=action.logical_frames.length-1;
    }
    actor.object.motion={main:action.main_bitmap,intrinsic:action.intrinsic_bitmap,shadow:action.shadow_bitmap,
      width:actor.resource.frame_width,height:actor.resource.frame_height,
      frame:actor.behavior===1&&actor.nativeDisplayZero?0:action.logical_frames[actor.frame]};
    return action;
  }
  update(now,{world,paused=false}) {
    const delta=this.lastTime===null?0:Math.max(0,now-this.lastTime);this.lastTime=now;
    for(const actor of this.actors){
      const record=world.event_records?.[this.mapFlagIndex]?.[actor.object.index];
      const saved=record?parseInt(record.slice(0,2),16):0;
      const state=actor.commandState??(actor.behavior===2?restingMapMechanismState(saved):saved);
      if(actor.sealTerrain&&(!actor.loaded||(actor.state===3)!==(state===3)))
        actor.sealTerrain(state===3);
      if([2,9].includes(actor.behavior)){
        if(![0,2,3,5].includes(state)||[2,5].includes(state)&&!actor.pending)throw new Error('机关物件主动状态缺少剧情时钟');
        if(!actor.loaded){
          actor.loaded=true;actor.object.layer=state===3?actor.restoredLayer:actor.sourceLayer;
          actor.actionIndex=state===3&&actor.behavior===9?2:0;
          actor.frame=state===3&&actor.behavior===2?actor.resource.actions[0].logical_frames.length-1:0;
          actor.displayActionIndex=actor.actionIndex;actor.displayFrame=actor.resource.actions[actor.actionIndex].logical_frames[actor.frame];
        }
        if(paused||delta>250){actor.elapsed=0;this.project(actor,state);continue;}
        actor.elapsed+=delta;
        if(actor.elapsed>=actor.interval){
          actor.elapsed=0;
          if(state===2||state===5){
            const action=actor.resource.actions[actor.actionIndex],done=state===2?actor.frame===action.logical_frames.length-1:actor.frame===0;
            if(done){actor.commandState=state===2?3:0;actor.object.layer=state===2?actor.restoredLayer:actor.sourceLayer;actor.pending();}
            else{
              actor.frame+=state===2?1:-1;
              const sound=actor.sounds[actor.actionIndex],frame=state===2?sound.frame:action.logical_frames.length-sound.frame-1;
              // 4142BE / 4146BC gate the source action handle, then compare
              // its logical cursor; loading a completed pose never plays it.
              if(sound.enabled&&actor.frame===frame)this.onSound?.({mapId:this.mapId,objectIndex:actor.object.index,...sound});
            }
            actor.displayActionIndex=actor.actionIndex;actor.displayFrame=action.logical_frames[actor.frame];
          }else if(actor.behavior===9){
            const index=state===3?2:0,action=actor.resource.actions[index];
            // 4137C0 selects action2 and advances logical1, but computes that
            // first displayed frame with the previous action's bank pointer.
            const display=actor.actionIndex;
            if(display!==index){actor.actionIndex=index;actor.frame=0;}
            actor.frame=(actor.frame+1)%action.logical_frames.length;
            actor.displayActionIndex=display;actor.displayFrame=actor.resource.actions[display].logical_frames[actor.frame];
          }
        }
        this.project(actor,state);continue;
      }
      if(actor.behavior===7){
        if(![0,3,4].includes(state)&&!actor.pending)throw new Error('CF7地图物件主动交互状态尚未恢复');
        if(!actor.loaded){
          actor.loaded=true;actor.object.layer=state===3?actor.restoredLayer:actor.sourceLayer;
          if(state===3){
            // 40CFE0: CF7 completed state starts action1 at logical0.
            actor.actionIndex=1;actor.displayActionIndex=1;actor.frame=0;
            actor.displayFrame=actor.resource.actions[1].logical_frames[0];
          }
        }
        if(paused||delta>250){actor.elapsed=0;this.project(actor,state);continue;}
        actor.elapsed+=delta;
        if(actor.elapsed>=actor.interval){
          // 4137C0 resets DD even when state0 has no animation step. For
          // states3/4 the first eligible visit only selects action1; its
          // displayed physical frame is retained until the following visit.
          actor.elapsed=0;
          if(state===2||state===5){
            const action=actor.resource.actions[0],complete=state===2?actor.frame===action.logical_frames.length-1:actor.frame===0;
            if(complete){
              actor.commandState=state===2?3:0;
              if(state===2){actor.interval=action.interval_raw+(actor.fixed?0:this.draw()%((action.interval_raw>>>4)+1));actor.actionIndex=1;}
              actor.pending();
            }else actor.frame+=state===2?1:-1;
            actor.displayActionIndex=0;actor.displayFrame=action.logical_frames[actor.frame];
          }else if(state===3||state===4){
            if(actor.actionIndex!==1)actor.actionIndex=1;
            else{
              const action=actor.resource.actions[1];actor.frame=(actor.frame+1)%action.logical_frames.length;
              actor.displayActionIndex=1;actor.displayFrame=action.logical_frames[actor.frame];
            }
          }
        }
        this.project(actor,state);continue;
      }
      if(actor.behavior===1){
        // F6 does not run automatically in state0. Its state1 TLK dispatch
        // belongs to an explicit object interaction, outside this idle adapter.
        // 审判之光的大厅测试失败时，原剧情会把「主」基座的物件状态写成 3。
        const restoredSunPedestal=state===3&&this.mapId==='JUDGELIGH-A01'&&
          actor.object.index===8&&actor.interactionRecord===2;
        if(actor.interactionRecord&&state!==0&&!restoredSunPedestal)
          throw new Error('CF1地图物件主动交互状态尚未恢复');
        // 40CFE0 restores completed state3 at action0's last frame on load.
        // CF1 keeps animating in that state; it has no collection transition.
        const action=actor.resource.actions[0];
        if(!actor.loaded){
          actor.frame=state===3?action.logical_frames.length-1:0;actor.loaded=true;
          actor.nativeDisplayZero=state!==3;actor.object.layer=state===3?actor.restoredLayer:actor.sourceLayer;
        }
        actor.state=state;
        // 418E60 visits the update queue even for render-hidden objects.
        // Suspend/discard only at the existing scene-clock adaptation boundary.
        if(paused||delta>250){actor.elapsed=0;this.project(actor,state);continue;}
        actor.elapsed+=delta;
        if(actor.elapsed>=actor.interval){
          // 4137C0 writes DD=now, advances once, and discards overshoot.
          actor.elapsed=0;actor.frame=(actor.frame+1)%action.logical_frames.length;actor.nativeDisplayZero=false;
          // 417C49 gates by DAT+9E, then compares the logical cursor to
          // DGP+6A. An unused DGP filename alone must never make a sound.
          if(actor.sound.enabled&&actor.frame===actor.sound.frame)this.onSound?.({mapId:this.mapId,objectIndex:actor.object.index,...actor.sound});
        }
        this.project(actor,state);continue;
      }
      if(!actor.loaded){actor.loaded=true;actor.restoredCompleted=state===3;}
      else if(state!==3)actor.restoredCompleted=false;
      if(state!==actor.state){actor.frame=0;actor.elapsed=0;}
      if(![0,1,3].includes(state)){
        // Active collection has its own event playback; do not fabricate it.
        actor.state=state;actor.object.layer=actor.sourceLayer;actor.object.motion=null;actor.elapsed=0;continue;
      }
      const action=this.project(actor,state);
      if(paused||delta>250){actor.elapsed=0;continue;}
      if(state===3)continue;
      actor.elapsed+=delta;
      const interval=Math.max(1,action.interval_raw),ticks=Math.floor(actor.elapsed/interval);
      actor.elapsed%=interval;
      actor.frame=(actor.frame+ticks)%action.logical_frames.length;this.project(actor,state);
    }
  }
}
