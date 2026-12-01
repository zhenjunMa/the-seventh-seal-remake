import {locomotion,KeyboardMovement} from './movement.mjs';
import {isNativeMapId} from './native_map_identity.mjs';

export async function loadMapMovementConfig(readJson) {
  const config=await readJson('data/config/movement.json',{cache:'no-store'});
  const speed=config?.parameters?.run_speed_pixels_per_second;
  if(!Number.isFinite(speed)||speed<=0)throw new Error('地图跑速必须为正数');
  const npcInteractionHint=config.parameters.npc_interaction_hint??{};
  const {close_distance_pixels=24,exit_margin_pixels=8,exit_margin_degrees=10}=npcInteractionHint;
  if(![close_distance_pixels,exit_margin_pixels,exit_margin_degrees].every(value=>Number.isFinite(value)&&value>=0)
    ||exit_margin_degrees>=45)throw new Error('NPC 交谈提示的距离或角度无效');
  // Per-role contact points measured from standing sprites, in full-frame pixels.
  const anchors=config.parameters.npc_ground_anchors??{};
  if(typeof anchors!=='object'||Array.isArray(anchors))throw new Error('NPC 脚底锚点表无效');
  const npcGroundAnchors=Object.fromEntries(Object.entries(anchors).map(([id,point])=>{
    if(!/^\d{3}$/.test(id)||!Array.isArray(point)||point.length!==2
      ||!point.every(value=>Number.isInteger(value)&&value>=0))throw new Error(`NPC ${id} 脚底锚点无效`);
    return [id,{x:point[0],y:point[1]}];
  }));
  const npcGroundPositions=config.parameters.npc_ground_positions??{};
  const isRecord=value=>value&&typeof value==='object'&&!Array.isArray(value);
  if(!isRecord(npcGroundPositions))throw new Error('NPC 落脚点表无效');
  const validPosition=point=>Array.isArray(point)&&point.length===2&&
    point.every(value=>Number.isInteger(value)&&value>=0&&value%2===0);
  for(const [id,slots] of Object.entries(npcGroundPositions)){
    if(!isNativeMapId(id)||!isRecord(slots))throw new Error(`地图 ${id} 的 NPC 落脚点表无效`);
    for(const [slot,position] of Object.entries(slots)){
      if(!/^[1-9]\d*$/.test(slot)||Number(slot)<10||Number(slot)>264||
        !validPosition(position?.from)||!validPosition(position?.to))throw new Error(`地图 ${id} NPC ${slot} 的落脚点无效`);
    }
  }
  return {runSpeed:speed,rails:config.parameters.rail_boundaries,npcInteractionHint,npcGroundAnchors,npcGroundPositions};
}

// Native 46CED0 scales the movement visit interval, not the final atlas frame
// period. Keyboard motion stays continuous; gait phase follows accepted travel.
export function mapStepGeometry(movement={},headerRawHex='') {
  const sourceStep=/^[0-9a-f]+$/i.test(headerRawHex)&&headerRawHex.length>0x144*2+1
    ?parseInt(headerRawHex.slice(0x144*2,0x144*2+2),16):1;
  const coordinateShift=movement.native_coordinate_shift??3;
  const stepShift=movement.native_step_shift??sourceStep;
  const keyboardShift=movement.native_camera_step_shift??(/^[0-9a-f]+$/i.test(headerRawHex)&&headerRawHex.length>0x145*2+1
    ?parseInt(headerRawHex.slice(0x145*2,0x145*2+2),16):stepShift);
  const scale=movement.native_to_pixel_scale??2,stepSize=2**stepShift*scale;
  return {coordinateShift,stepSize,keyboardStepSize:2**keyboardShift*scale,keyboardLookahead:2**keyboardShift,cellSize:movement.cell_size??16};
}

export function mapMotionProfile(action,movement,headerRawHex='',speedBias=0) {
  const geometry=mapStepGeometry(movement,headerRawHex);
  const sourceInterval=action.interval_raw??action.interval_ms_preview;
  if(!Number.isFinite(sourceInterval)||sourceInterval<=0)throw new Error('移动动作缺少源节拍');
  const tickMs=Math.max(10,((sourceInterval-speedBias)>>3)-24+geometry.coordinateShift*8);
  // 4984E0 decrements BEFORE testing zero: walking changes pose every two
  // visits; the running channel uses three. Keep distance across cell turns.
  const gaitVisits=action.index===2?3:2;
  return {...geometry,tickMs,speed:geometry.stepSize*1000/tickMs,stride:geometry.stepSize*gaitVisits};
}

export function playerMapMotionProfile(action,movement,headerRawHex,runSpeed) {
  const profile=mapMotionProfile(action,movement,headerRawHex);
  if(action.index!==2||runSpeed===undefined)return profile;
  return {...profile,speed:runSpeed,tickMs:profile.stepSize*1000/runSpeed};
}

// Native movement visits advance both axes together. Axis-staged routes have
// two consecutive legs; direct routes retain their accepted straight path.
export function mapTravelDistance(from,to,axisApproach=false) {
  const dx=Math.abs(to.x-from.x),dy=Math.abs(to.y-from.y);
  return axisApproach?dx+dy:Math.max(dx,dy);
}

function logicalCount(action) {
  const count=action.logical_count??(action.uses_sequence
    ?action.sequence_length_raw??action.sequence_raw?.length
    :action.frames_per_direction??action.frame_count);
  if(!Number.isInteger(count)||count<1)throw new Error('地图动作帧数无效');
  return count;
}

// This state is presentation-only: it never enters saves, encounter counters or
// actor inventories. Direction changes and walk/run switches preserve gait phase.
export class DistanceGait {
  constructor(){this.reset();}
  reset(){this.action=0;this.phase=0;this.elapsed=0;}
  advance(action,{dx=0,dy=0,distance=null,elapsedMs=0,stride=1,inPlaceSpeed=0}={}) {
    const count=logicalCount(action),moving=action.index!==0;
    if(this.action!==action.index){
      if(!moving||this.action===0)this.phase=0;
      this.elapsed=0;this.action=action.index;
    }
    if(moving){
      // Native diagonal steps change both axes by stepSize. The controller
      // normalizes speed; using per-axis travel also scales diagonal gait.
      const travel=distance??(Math.max(Math.abs(dx),Math.abs(dy))||Math.max(0,inPlaceSpeed)*Math.max(0,elapsedMs)/1000);
      this.phase+=travel/(stride*count);
    }else {
      const interval=Math.max(20,action.interval_raw??action.interval_ms_preview??180);
      this.elapsed+=Math.max(0,elapsedMs);
      const frames=Math.floor(this.elapsed/interval);
      this.phase+=frames/count;this.elapsed-=frames*interval;
    }
    this.phase=((this.phase%1)+1)%1;
    const logical=Math.floor(this.phase*count+1e-9)%count;
    return action.uses_sequence?action.sequence_raw[logical]:logical;
  }
}

// The initial body impact is presentation only. Sustained wall motion now
// comes from real keyboard microsteps, including the followed camera/shadow.
export class CollisionFeedback {
  constructor(){this.reset();}
  reset(){this.contacts=new Set();this.time=0;this.lastImpact=new Map();this.pulses=[];}
  advance(result,{dx=0,dy=0,running=false,elapsedMs=0}={}){
    const dt=Math.max(0,elapsedMs);this.time+=dt;
    const contacts=new Map();
    for(const hit of dx||dy?result?.contacts??[]:[]){
      if(hit.nx)contacts.set(`${hit.nx},0`,{x:hit.nx,y:0});
      if(hit.ny)contacts.set(`0,${hit.ny}`,{x:0,y:hit.ny});
    }
    let nx=0,ny=0;
    for(const [key,normal]of contacts){
      if(this.contacts.has(key)||this.time-(this.lastImpact.get(key)??-Infinity)<220)continue;
      nx+=normal.x;ny+=normal.y;this.lastImpact.set(key,this.time);
    }
    if(nx||ny){const length=Math.hypot(nx,ny),approach=Math.max(0,-dx*nx-dy*ny)/(Math.hypot(dx,dy)*length||1);
      this.pulses.push({x:nx/length,y:ny/length,amplitude:(running?2.5:1)*approach,age:0});}
    this.contacts=new Set(contacts.keys());
    let x=0,y=0;
    for(const pulse of this.pulses){pulse.age+=dt;
      const amount=pulse.amplitude*Math.sin(Math.min(1,pulse.age/160)*Math.PI);
      x+=pulse.x*amount;y+=pulse.y*amount;}
    this.pulses=this.pulses.filter(pulse=>pulse.age<160);
    for(const [key,time]of this.lastImpact)if(this.time-time>=220)this.lastImpact.delete(key);
    const scale=Math.min(1,2.5/(Math.hypot(x,y)||1));
    return {x:x*scale,y:y*scale};
  }
}

// Shared exploration presentation for the formal controller and asset-free
// preview. Use accepted segments so wall microsteps count even when they
// cancel within a render frame.
export class MapLocomotion {
  constructor(){this.movement=new KeyboardMovement();this.gait=new DistanceGait();this.feedback=new CollisionFeedback();}
  get action(){return this.gait.action;}
  reset(){this.movement.reset();this.gait.reset();this.feedback.reset();}
  advance(result,{from,dx=0,dy=0,running=false,elapsedMs=0,role,profile}={}){
    const travelX=result?result.x-from.x:0,travelY=result?result.y-from.y:0;
    if(!(dx||dy))this.movement.reset();
    const moving=(result?.travel??Math.hypot(travelX,travelY))>1e-4,blocked=Boolean((dx||dy)&&result?.blocked&&!moving);
    // A backward wall microstep contributes travel, but does not make the
    // sprite alternate 180 degrees on every render frame.
    const actual=result?.heading??{dx:travelX,dy:travelY};
    const heading=actual.dx*dx+actual.dy*dy<0?{dx,dy}:actual;
    const choice=locomotion({dx:moving?(Math.abs(heading.dx)>1e-4?heading.dx:0):dx,
      dy:moving?(Math.abs(heading.dy)>1e-4?heading.dy:0):dy,running},moving||blocked&&!result?.stopped);
    const action=role.actions.find(action=>action.index===choice.action);
    // Running uses path length so normalized diagonal motion keeps the same cadence.
    const distance=running
      ?result?.segments.reduce((sum,segment)=>sum+Math.hypot(segment.dx,segment.dy),0)
      :result?.travel;
    const frame=this.gait.advance(action,{dx:travelX,dy:travelY,distance,elapsedMs,stride:profile?.stride,
      inPlaceSpeed:blocked&&!result?.stopped?profile.speed:0});
    return {...choice,frame,blocked,elapsed:this.gait.elapsed,
      feedback:this.feedback.advance(result,{dx,dy,running,elapsedMs})};
  }
}
// Older route assets retain their original exporter. The verified story table
// already carries the complete DAT header; recover its two movement bytes
// without rebuilding pixels, modifying the asset file, or guessing a default.
export function nativeMapMovement(movement,table,programs={}){
  if(!table)return movement;
  const source=table.map_source,header=table.header_raw_hex;
  if(source?.sha256!==movement.source_sha256||source.path?.toLowerCase()!==movement.source?.toLowerCase()
    ||typeof header!=='string'||!/^(?:[a-f0-9]{2}){370}$/i.test(header))throw new Error('地图移动头与来源不一致');
  const result={...movement};
  for(const [key,offset]of [['native_step_shift',0x144],['native_camera_step_shift',0x145]]){
    const value=Number.parseInt(header.slice(offset*2,offset*2+2),16);
    if(value>30||movement[key]!==undefined&&movement[key]!==value)throw new Error('地图移动步长与来源不一致');
    result[key]=value;
  }
  // 4A5110 selects source markers without checking terrain. Continuous
  // movement may leave such a landing cell, but ordinary paths cannot enter it.
  const cells=new Map();
  for(const markers of Object.values(table.entry_markers??{}))for(const cell of markers){
    if(!Number.isInteger(cell.x)||!Number.isInteger(cell.y)||cell.x<0||cell.y<0
      ||cell.x>=movement.width||cell.y>=movement.height
      ||cell.offset!==0x172+(cell.y*movement.width+cell.x)*64)throw new Error('地图原入口格与来源不一致');
    if(movement.terrain_rows[cell.y][cell.x]==='1')cells.set(`${cell.x},${cell.y}`,{x:cell.x,y:cell.y});
  }
  // 473E30 case23 places actors directly, without a terrain test; case1E
  // restores control without changing that position. Programs have already
  // passed the story boundary's source validation. Keep their placed cells
  // eligible for entry/restore and escape, while ordinary movement stays shut.
  for(const program of Object.values(programs)){
    const callers=program.expected?.caller_maps??[program.expected?.control_map];
    let activeMap=callers.includes(table.id)?table.id:null;
    for(const command of program.commands){
      if(command.opcode===10)activeMap=command.filename.slice(0,-4).toUpperCase();
      if(activeMap!==table.id||command.opcode!==35||command.u32_plus1!==0||command.u32_plus5>=10)continue;
      const nativeX=command.u32_plus13|0,nativeY=command.u32_plus17|0;
      if(nativeX===-1||nativeY===-1)continue;
      const x=Math.floor(nativeX*2/movement.cell_size),y=Math.floor(nativeY*2/movement.cell_size);
      if(movement.terrain_rows[y]?.[x]==='1')cells.set(`${x},${y}`,{x,y});
    }
  }
  if(cells.size)result.native_entry_cells=[...cells.values()];
  return result;
}
