// Source-bound ordinary map actors. Native evidence: npc_motion_20261021.
// Coordinates exposed to views are doubled native coordinates. All timers,
// goals, paths and RNG belong to this scene, never to WorldStore or encounters.
import {createNativeRng} from '../battle/combat_rules.mjs';
import {DistanceGait,mapStepGeometry,mapMotionProfile} from './map_locomotion.mjs';
import {moveActorAgainst} from './movement.mjs';

const EXPAND=[[-1,0],[-1,-1],[-1,1],[0,-1],[0,1],[1,0],[1,-1],[1,1]];
const BACKTRACK=[[0,-1],[0,1],[-1,0],[1,0],[-1,-1],[-1,1],[1,-1],[1,1]];
// Fire sprites, bat birds and hummingbirds use ordinary terrain routes, but
// their sprites can overlap other actors without stopping either actor.
const PASS_THROUGH_ROLES=new Set(['030','186','187']);
const distance=(x,y,tx,ty)=>Math.max(Math.abs(x-tx),Math.abs(y-ty));
const clamp=(x,low,high)=>Math.max(low,Math.min(high,x));
const bytes=hex=>Uint8Array.from(hex.match(/../g)??[],x=>parseInt(x,16));
const direction=(dx,dy)=>dy<0?(dx>0?2:dx<0?4:3):dy>0?(dx>0?0:dx<0?6:7):dx>0?1:5;

// 469F50 initializes all20 channels from the first DGP action whose +7E
// identifier matches. DAT +46..59 bytes are a source template, not live state.
export function nativeNpcActionBindings(role) {
  const actions=role?.source_actions??role?.actions;
  if(!Array.isArray(actions)||!actions.length)throw new Error('人物原动作表缺失');
  const ordered=[...actions].sort((a,b)=>a.index-b.index),bindings=Array(20).fill(-1);
  const seen=new Set();
  for(const [position,action]of ordered.entries()){
    if(!Number.isInteger(action.index)||action.index<0||action.index>127||seen.has(action.index)
      ||action.index!==position
      ||typeof action.raw_hex!=='string'||!/^[0-9a-f]{344}$/i.test(action.raw_hex))throw new Error('人物原动作绑定记录无效');
    seen.add(action.index);
    const channel=parseInt(action.raw_hex.slice(0x7e*2,0x7e*2+2),16);
    if(channel<20&&bindings[channel]===-1)bindings[channel]=action.index;
  }
  if(bindings[1]===-1)bindings[1]=bindings[0];
  // Original +48==FF branch writes +47 back to itself, not run=walk.
  return bindings;
}

export function decodeNpcBehavior(record) {
  if(!/^[0-9a-f]{2442}$/i.test(record?.raw_hex??''))return null;
  const raw=bytes(record.raw_hex),view=new DataView(raw.buffer),int=offset=>view.getInt32(offset,true);
  return {slot:record.slot_zero_based,type:raw[0x2c],locked:raw[0x2e]!==0,fixed:raw[0xf5]!==0,
    turnMask:raw[0xf6],bindings:Array.from(raw.slice(0x46,0x5a),x=>x===255?-1:x),raw_hex:record.raw_hex,
    speedBias:int(0x4b5),routeCount:int(0x14b),randomRouteStart:raw[0x14a]!==0,
    wait:raw[0xdf],waitLatch:raw[0xe0]!==0,
    detectRange:int(0x3ab),chaseRange:int(0x3af),
    contactRange:Math.max(2,int(0x3b3)),contactMinRange:Math.max(0,int(0x3b7))};
}

function npcRoute(source, geometry) {
  if (!source.routeCount) return [];
  const raw = bytes(source.raw_hex), view = new DataView(raw.buffer);
  if (source.routeCount < 0 || 0x14f + source.routeCount * 0x15 > raw.length)
    throw new Error('人物原巡逻路线越界');
  // 4B4A80 converts DAT coordinates before 483550/47F780 use grid cells.
  const cell = offset => ((view.getInt32(offset, true) << (geometry.coordinateShift + 2)) >> 5) >> geometry.coordinateShift;
  return Array.from({length: source.routeCount}, (_, index) => {
    const at = 0x14f + index * 0x15;
    return {x: cell(at), y: cell(at + 4), mode: raw[at + 16],
      wait: raw[at + 9], waitAction: raw[at + 8], travelAction: raw[at + 10], randomWait: raw[at + 15] === 0};
  });
}

// 490DA0/491F10 flood distances and 48C070 backtrace. NPC expansion tests
// the diagonal destination, not the player's conservative corner policy.
export function npcPath({width,height,rows,triggers},start,target,
  {flying=false,occupied=()=>false,canStep=null,fallbackScore=null}={}) {
  const inside=(x,y)=>x>=0&&y>=0&&x<width&&y<height;
  const targetInside=inside(target.x,target.y);
  if(!inside(start.x,start.y)||(!targetInside&&!fallbackScore))return [];
  const triggerAt=(x,y)=>triggers?.get(y*width+x);
  const walkable=(x,y)=>inside(x,y)&&(flying||(rows[y][x]==='0'&&!triggerAt(x,y)?.path_gate));
  const count=width*height,levels=new Int32Array(count),queue=new Int32Array(count);
  const startIndex=start.y*width+start.x,targetIndex=targetInside?target.y*width+target.x:-1;
  levels[startIndex]=1;queue[0]=startIndex;
  let head=0,tail=1,best=startIndex,bestDistance=fallbackScore?
    fallbackScore(start.x,start.y):distance(start.x,start.y,target.x,target.y);
  while(head<tail&&!levels[targetIndex]){
    const index=queue[head++],x=index%width,y=Math.floor(index/width);
    const d=fallbackScore?fallbackScore(x,y):distance(x,y,target.x,target.y);
    // Ordinary NPCs retain the source rule for the adjacent ring and ties.
    if(fallbackScore?d<bestDistance:d>1&&d<=bestDistance){best=index;bestDistance=d;}
    for(const [dx,dy] of EXPAND){
      const nx=x+dx,ny=y+dy,at=ny*width+nx;
      if(!walkable(nx,ny)||levels[at]||(canStep&&!canStep(x,y,nx,ny)))continue;
      levels[at]=levels[index]+1;queue[tail++]=at;
    }
  }
  let end=levels[targetIndex]&&!occupied(target.x,target.y)?targetIndex:best;
  if(end===startIndex)return [];
  const reverse=[];
  while(end!==startIndex&&reverse.length<5000){
    const x=end%width,y=Math.floor(end/width);reverse.push({x,y});let previous=-1;
    for(const [dx,dy] of BACKTRACK){const nx=x+dx,ny=y+dy;
      if(inside(nx,ny)&&levels[ny*width+nx]===levels[end]-1&&(!canStep||canStep(nx,ny,x,y))){previous=ny*width+nx;break;}}
    if(previous<0)return [];end=previous;
  }
  return end===startIndex?reverse.reverse():[];
}

// Source coordinates can name a spot inside a wall or across an isolated
// section. Walk as far as a valid route allows and return the actual endpoint.
export function scriptedGroundRoute(map,from,to) {
  if(from.x===to.x&&from.y===to.y)return [from];
  const start=map.at(from.x,from.y),target=map.at(to.x,to.y);
  if(start.blocked&&start.reason!=='terrain')return [from];
  const clear=(a,b)=>{
    if(map.at(b.x,b.y).blocked)return false;
    const result=map.moveAndSlide(a.x,a.y,b.x-a.x,b.y-a.y,{allowTerrainStart:a===from});
    return !result.blocked||Math.hypot(result.x-b.x,result.y-b.y)<1e-6;
  };
  if(clear(from,to))return [from,to];
  const center=(x,y)=>({x:(x+.5)*map.cellSize,y:(y+.5)*map.cellSize});
  const connect=(a,b)=>{
    if(clear(a,b))return [b];
    // A source coordinate on a tile edge may need to leave wall contact
    // along one axis before it can reach the centre of its own tile.
    const corner=[{x:a.x,y:b.y},{x:b.x,y:a.y}].find(p=>clear(a,p)&&clear(p,b));
    return corner?[corner,b]:null;
  };
  const isStart=(x,y)=>x===start.x&&y===start.y;
  const enter=start.blocked?null:connect(from,center(start.x,start.y));
  const anchor=(x,y)=>!enter&&isStart(x,y)?from:center(x,y);
  const canStep=(x,y,nx,ny)=>{
    if(!enter&&isStart(x,y))return clear(from,center(nx,ny));
    const diagonal=x!==nx&&y!==ny;
    return !diagonal||(!map.cell(nx,y).blocked&&!map.cell(x,ny).blocked)||clear(center(x,y),center(nx,ny));
  };
  const fallbackScore=(x,y)=>{
    if(start.blocked&&isStart(x,y))return Infinity;
    const point=anchor(x,y);
    return (point.x-to.x)**2+(point.y-to.y)**2;
  };
  const cells=npcPath(map,start,target,{canStep,fallbackScore});
  const last=cells.at(-1)??start;
  const exit=last.x===target.x&&last.y===target.y?connect(anchor(last.x,last.y),to):null;
  if(!cells.length&&!exit)return [from];
  const points=[from,...(enter??[]),...cells.map(({x,y})=>center(x,y)),...(exit??[])];
  const route=[from];
  for(let i=0;i<points.length-1;){
    let next=i+1;
    if(!clear(points[i],points[next]))break;
    // Merge successive cells into longer legs wherever feet can clear them.
    while(next+1<points.length&&clear(points[i],points[next+1]))next++;
    route.push(points[next]);i=next;
  }
  return route;
}

export class MapNpcRuntime {
  constructor({scene,table,roles,random=null}) {
    Object.assign(this,{scene,roles,actors:new Map(),held:new Set(),lastTime:null});
    this.rng=createNativeRng((Date.now()^Math.floor(Math.random()*0xffffffff))>>>0);
    this.random=random??(()=>this.rng.next());
    const movement=scene.data.movement;
    const geometry=mapStepGeometry(movement,table?.header_raw_hex);
    this.cellSize=geometry.cellSize;this.coordinateShift=geometry.coordinateShift;
    this.stepSize=geometry.stepSize;this.movement=movement;
    this.cellTicks=this.cellSize/this.stepSize;
    const sources=new Map((table?.npc_records??[]).map(row=>[row.slot_zero_based,row]));
    for(const npc of scene.npcs){
      let source=decodeNpcBehavior(sources.get(npc.slot_zero_based));const role=roles?.[npc.resource_id];
      if(!source||!role)continue;
      npc.passThroughActors=source.type===1||PASS_THROUGH_ROLES.has(npc.resource_id);
      source={...source,bindings_raw:[...source.bindings],bindings:nativeNpcActionBindings(role),bindings_initialized:true};
      // 4B4F10 initializes action 0 even for roles with no channel 0 binding (ROLE124).
      const idleIndex=source.bindings[0]===-1?0:source.bindings[0];
      const initialAction=role.actions.find(action=>action.index===(npc.stage_action??idleIndex));
      if(!initialAction)throw new Error(`人物缺少源初始化动作：${npc.id} / ${npc.resource_id}`);
      const a={npc,source,role,idleIndex,home:{x:npc.x,y:npc.y},goal:{x:npc.x,y:npc.y},path:[],step:null,
        route:npcRoute(source,geometry),
        wait:source.wait,waitLatch:source.waitLatch,chasing:false,logicalFrame:initialAction.uses_sequence?Math.max(0,initialAction.sequence_raw.indexOf(npc.stage_frame??0)):npc.stage_frame??0,action:initialAction.index,interval:80,
        elapsed:0,animationCountdown:0,contactBlocked:false,
        visual:{x:npc.x,y:npc.y,direction:npc.direction},gait:new DistanceGait()};
      if (a.route.length) this.initializeRoute(a);
      const walk=this.action(a,1);
      if(a.action===walk?.index)Object.assign(a.gait,{action:a.action,phase:a.logicalFrame/this.logicalCount(walk)});
      this.actors.set(npc.id,a);this.project(a);
    }
  }
  action(a,channel){
    const index=channel===0?a.idleIndex:a.source.bindings[channel];
    return a.role.actions.find(action=>action.index===index);
  }
  logicalCount(action){return action.logical_count??(action.uses_sequence?action.sequence_length_raw:action.frame_count);}
  setAction(a,channel){
    const action=this.action(a,channel)??this.action(a,0)??a.role.actions[0];
    if(a.action!==action.index){a.action=action.index;a.logicalFrame=0;}
    return action;
  }
  project(a,delta=0,player=null){
    const action=a.role.actions.find(action=>action.index===a.action),count=this.logicalCount(action);
    a.logicalFrame=((a.logicalFrame%count)+count)%count;
    const walk=this.travelAction(a),motion=walk?mapMotionProfile(walk,this.movement,'',a.source.speedBias):null;
    const dx=a.npc.x-a.visual.x,dy=a.npc.y-a.visual.y;
    // Smooth only accepted logical travel, at the source per-axis speed.
    // The accepted visual ground path is swept against the player for solid
    // actors and used for both colliders.
    const travel=Math.max(Math.abs(dx),Math.abs(dy));
    const amount=this.held.has(a.npc.id)?0:Math.min(1,travel&&motion?motion.speed*delta/1000/travel:0);
    const accepted=moveActorAgainst(a.visual.x,a.visual.y,dx*amount,dy*amount,
      player&&!a.npc.passThroughActors?this.scene.movement.actorObstacles([player]):[]);
    const movedX=accepted.x-a.visual.x,movedY=accepted.y-a.visual.y;
    a.visual.x=accepted.x;a.visual.y=accepted.y;
    if(delta>0)a.contactBlocked=accepted.blocked;
    if(movedX||movedY)a.visual.direction=direction(movedX,movedY);
    // Missing walk channels alias idle. Keep that animation on its native
    // timer instead of feeding stationary actors into the distance gait.
    const walking=walk&&walk.index!==a.idleIndex&&!this.held.has(a.npc.id)
      &&(movedX||movedY||a.action===walk.index&&!a.contactBlocked);
    const display=walking?walk:a.contactBlocked?this.action(a,0):action;
    const frame=walking?a.gait.advance(walk,{dx:movedX,dy:movedY,stride:motion.stride})
      :display.uses_sequence?display.sequence_raw[a.logicalFrame%this.logicalCount(display)]:a.logicalFrame%this.logicalCount(display);
    if(!walking){a.gait.reset();a.visual.direction=a.npc.direction;}
    a.npc.motion={role:a.role,action:display.index,frame,...a.visual};
  }
  idle(a,action=this.setAction(a,0)){a.interval=Math.max(1,action.interval_raw);
    a.logicalFrame=(a.logicalFrame+1)%this.logicalCount(action);}
  travelAction(a){return a.role.actions.find(action=>action.index===a.routeTravelAction)??this.action(a,1);}
  animateWalk(a){const action=this.travelAction(a);
    if(a.action!==action.index){a.action=action.index;a.logicalFrame=0;}
    // 46B690 sets action cadence; 46CED0 scales it for movement/cell size.
    a.interval=mapMotionProfile(action,{native_coordinate_shift:this.coordinateShift},'',a.source.speedBias).tickMs;
    a.logicalFrame=(a.logicalFrame+1)%this.logicalCount(action);a.animationCountdown=2;}
  canWander(a){return a.source.slot>=10&&!a.source.fixed&&!a.source.locked&&(a.source.type<=1||a.source.type===8)
    &&Boolean(this.action(a,1));}
  inHostileContact(a,player){
    if(a.source.type!==8||a.source.detectRange<=0||!player||a.npc.hidden||this.held.has(a.npc.id))return false;
    const ax=Math.floor(a.npc.x/this.cellSize),ay=Math.floor(a.npc.y/this.cellSize);
    const px=Math.floor(player.x/this.cellSize),py=Math.floor(player.y/this.cellSize);
    const d=distance(ax,ay,px,py);
    return d<=a.source.contactRange;
  }
  triggerHostileContact(a){
    // Native 4865E0 hides the type=8 actor (+97=1) before invoking 445390.
    a.npc.hidden=true;
    a.path=[];a.step=null;a.chasing=false;a.wait=0;a.elapsed=0;a.contactBlocked=false;
    a.goal={x:a.npc.x,y:a.npc.y};
    return {contact:a.npc};
  }
  planChase(a,player){
    const start={x:Math.floor(a.npc.x/this.cellSize),y:Math.floor(a.npc.y/this.cellSize)};
    const target={x:Math.floor(player.x/this.cellSize),y:Math.floor(player.y/this.cellSize)};
    a.goal={x:target.x*this.cellSize,y:target.y*this.cellSize};
    a.path=npcPath(this.scene.movement,start,target,{
      flying:false,
      occupied:(x,y)=>!a.npc.passThroughActors&&this.occupied(x,y,a,player),
      fallbackScore:(x,y)=>distance(x,y,target.x,target.y)
    });
    if(!a.path.length)this.idle(a);
  }
  occupied(x,y,except,player){
    if(player&&Math.floor(player.x/this.cellSize)===x&&Math.floor(player.y/this.cellSize)===y)return true;
    for(const a of this.actors.values()){
      if(a===except||a.npc.passThroughActors||a.npc.hidden||a.npc.route_hidden_ticks>0||!this.visible(a.npc))continue;
      if(Math.floor(a.npc.x/this.cellSize)===x&&Math.floor(a.npc.y/this.cellSize)===y)return true;
      if(a.step&&a.step.cell.x===x&&a.step.cell.y===y)return true;
    }
    return false;
  }
  chooseGoal(a){
    // 47F780: this is a bitwise &10, not rand()%10.
    if(!a.waitLatch&&a.wait===0&&this.random()%5>2){a.wait=(this.random()&10)+10;a.waitLatch=true;return false;}
    a.waitLatch=false;
    const sx=(this.random()&15)>7?1:-1,sy=(this.random()&15)>7?1:-1;
    const x=Math.floor(a.home.x/this.cellSize)+(this.random()%20)*sx;
    const y=Math.floor(a.home.y/this.cellSize)+(this.random()%20)*sy;
    a.goal={x:clamp(x,0,this.scene.movement.width-1)*this.cellSize,
      y:clamp(y,0,this.scene.movement.height-1)*this.cellSize};return true;
  }
  initializeRoute(a){
    const {npc, route}=a;
    npc.route_next=(npc.route_next??0)%route.length;
    npc.route_hidden_ticks??=0;
    if(npc.stage_action!==undefined||npc.hidden)return;
    if(!a.source.randomRouteStart){
      // 483550 begins with the arrival latch set. An actor already at its
      // first point leaves for the next one before applying any point effect.
      const first=route[npc.route_next];
      if(distance(Math.floor(npc.x/this.cellSize),Math.floor(npc.y/this.cellSize),first.x,first.y)<3)
        npc.route_next=(npc.route_next+1)%route.length;
      return;
    }
    const start=this.random()%route.length, point=route[start];
    const movement=this.scene.movement;
    const candidates=[point];
    for(let radius=1;radius<=3;radius++)for(let y=-radius;y<=radius;y++)for(let x=-radius;x<=radius;x++){
      if(Math.max(Math.abs(x),Math.abs(y))===radius)candidates.push({x:point.x+x,y:point.y+y});
    }
    const spawn=candidates.find(cell=>!movement.cell(cell.x,cell.y).blocked);
    if(spawn){
      npc.x=spawn.x*this.cellSize;npc.y=spawn.y*this.cellSize;
      Object.assign(a.home,{x:npc.x,y:npc.y});Object.assign(a.goal,a.home);Object.assign(a.visual,a.home);
    }
    this.reachRoutePoint(a,point);
    npc.route_next=(start+1)%route.length;
  }
  reachRoutePoint(a,point){
    // 483550 and 47F780: mode 1 counts down without drawing, mode 2 sets +97.
    if(point.mode===2){a.npc.hidden=true;return;}
    if(point.mode===1){a.npc.route_hidden_ticks=this.random()%10+20;return;}
    const action=a.role.actions.find(row=>row.index===point.waitAction)??this.action(a,0);
    if(point.wait){a.wait=point.wait*this.logicalCount(action);a.routeWaitAction=action.index;}
    else if(point.randomWait&&this.random()%5>2)a.wait=this.random()%10+10;
  }
  planRoute(a,player){
    const {npc,route}=a, point=route[npc.route_next];
    const start={x:Math.floor(npc.x/this.cellSize),y:Math.floor(npc.y/this.cellSize)};
    if(distance(start.x,start.y,point.x,point.y)<3){
      npc.route_next=(npc.route_next+1)%route.length;
      this.reachRoutePoint(a,point);
      if(!npc.hidden&&!npc.route_hidden_ticks)this.idle(a);
      return;
    }
    a.goal={x:point.x*this.cellSize,y:point.y*this.cellSize};
    a.routeTravelAction=point.travelAction||undefined;
    a.path=npcPath(this.scene.movement,start,point,{
      flying:a.source.type===1,occupied:(x,y)=>!npc.passThroughActors&&this.occupied(x,y,a,player),
      fallbackScore:(x,y)=>distance(x,y,point.x,point.y)
    });
    if(!a.path.length)this.idle(a);
  }
  tick(a,player,{allowHostileContact=false}={}){
    if(this.held.has(a.npc.id)){this.idle(a);return null;}
    if(!this.canWander(a)){this.idle(a);return null;}
    if(a.source.type===8){
      if(allowHostileContact&&player&&a.source.detectRange>0){
        if(this.inHostileContact(a,player))return this.triggerHostileContact(a);
        const ax=Math.floor(a.npc.x/this.cellSize),ay=Math.floor(a.npc.y/this.cellSize);
        const px=Math.floor(player.x/this.cellSize),py=Math.floor(player.y/this.cellSize);
        const d=distance(ax,ay,px,py);
        if(!a.chasing&&d<=a.source.detectRange){
          a.chasing=true;a.wait=0;a.waitLatch=false;a.path=[];
        }else if(a.chasing&&a.source.chaseRange>0&&d>=a.source.chaseRange){
          a.chasing=false;a.path=[];a.goal={x:a.npc.x,y:a.npc.y};
        }
      }else if(a.chasing){
        a.chasing=false;a.path=[];
      }
    }
    if(a.wait>0){
      a.wait--;
      const action=a.role.actions.find(row=>row.index===a.routeWaitAction);
      if(action&&a.action!==action.index){a.action=action.index;a.logicalFrame=0;}
      this.idle(a,action);
      if(!a.wait)a.routeWaitAction=undefined;
      return null;
    }
    if(a.step){
      a.npc.x+=a.step.dx;a.npc.y+=a.step.dy;a.step.left--;
      if(--a.animationCountdown===0)this.animateWalk(a);
      if(!a.step.left){a.npc.x=a.step.x;a.npc.y=a.step.y;a.step=null;}
      if(allowHostileContact&&this.inHostileContact(a,player))return this.triggerHostileContact(a);
      return null;
    }
    if(a.chasing&&allowHostileContact&&player){
      const px=Math.floor(player.x/this.cellSize)*this.cellSize,py=Math.floor(player.y/this.cellSize)*this.cellSize;
      if(!a.path.length||a.goal.x!==px||a.goal.y!==py){
        this.planChase(a,player);
        return null;
      }
    }else if(!a.path.length){
      if(a.route.length){this.planRoute(a,player);return null;}
      this.chooseGoal(a);
      if(a.wait){this.idle(a);return null;}
      const start={x:Math.floor(a.npc.x/this.cellSize),y:Math.floor(a.npc.y/this.cellSize)};
      const target={x:Math.floor(a.goal.x/this.cellSize),y:Math.floor(a.goal.y/this.cellSize)};
      a.path=npcPath(this.scene.movement,start,target,{flying:a.source.type===1,
        occupied:(x,y)=>!a.npc.passThroughActors&&this.occupied(x,y,a,player)});
      if(!a.path.length){a.goal={x:a.npc.x,y:a.npc.y};this.idle(a);return null;}
      // 494DD0 builds/reverses the path on one tick, starts moving next tick.
      return null;
    }
    const cell=a.path.shift();
    if(!a.npc.passThroughActors&&this.occupied(cell.x,cell.y,a,player)){
      // Replan around live occupancy (493B70) without crossing another actor.
      const start={x:Math.floor(a.npc.x/this.cellSize),y:Math.floor(a.npc.y/this.cellSize)};
      const target={x:Math.floor(a.goal.x/this.cellSize),y:Math.floor(a.goal.y/this.cellSize)};
      const rows=this.scene.movement.rows.map((row,y)=>Array.from(row,(value,x)=>
        this.occupied(x,y,a,player)&&!(x===start.x&&y===start.y)?'1':value).join(''));
      a.path=npcPath({...this.scene.movement,rows},start,target,a.route.length||a.chasing
        ?{fallbackScore:(x,y)=>distance(x,y,target.x,target.y)}:undefined);
      this.idle(a);return null;
    }
    const dx=Math.sign(cell.x-Math.floor(a.npc.x/this.cellSize)),dy=Math.sign(cell.y-Math.floor(a.npc.y/this.cellSize));
    a.npc.direction=direction(dx,dy);
    a.step={cell,dx:dx*this.stepSize,dy:dy*this.stepSize,left:this.cellTicks-1,
      x:a.npc.x+dx*this.cellSize,y:a.npc.y+dy*this.cellSize};
    a.npc.x+=a.step.dx;a.npc.y+=a.step.dy;this.animateWalk(a);
    if(!a.step.left)a.step=null;
    if(allowHostileContact&&this.inHostileContact(a,player))return this.triggerHostileContact(a);
    return null;
  }
  update(now,{player=null,visible=npc=>!npc.hidden,paused=false,allowHostileContact=false}={}){
    this.visible=visible;
    const delta=this.lastTime===null?0:Math.max(0,now-this.lastTime);this.lastTime=now;
    if(paused||delta>250){for(const a of this.actors.values())a.elapsed=0;return null;}
    let contactEvent=null;
    for(const a of this.actors.values()){
      // +98 is separate from +97. Hidden route actors still consume these visits.
      if(!a.npc.hidden&&a.npc.route_hidden_ticks>0){
        a.elapsed+=delta;
        const visits=Math.min(a.npc.route_hidden_ticks,Math.floor(a.elapsed/a.interval));
        a.npc.route_hidden_ticks-=visits;a.elapsed-=visits*a.interval;
        if(a.npc.route_hidden_ticks===0)a.contactBlocked=false;
        continue;
      }
      if(!visible(a.npc)){a.elapsed=0;continue;}
      if(!contactEvent&&allowHostileContact&&this.inHostileContact(a,player)){
        contactEvent=this.triggerHostileContact(a);
        continue;
      }
      // A body waiting at contact must not accumulate a route backlog. Keep
      // its current goal/step and retry the continuous path every display frame.
      a.elapsed=a.contactBlocked?0:a.elapsed+delta;
      // Run the native actor clock independently of the display RAF rate.
      // Long suspension was discarded above; bounded normal frame deltas can
      // contain multiple 10ms visits without changing source step sizes.
      let visits=0;
      while(a.elapsed>=a.interval&&visits++<32){
        a.elapsed-=a.interval;
        const event=this.tick(a,player,{allowHostileContact:allowHostileContact&&!contactEvent});
        if(event&&!contactEvent)contactEvent=event;
        if(a.npc.hidden||a.npc.route_hidden_ticks>0)break;
      }
      if(!a.npc.hidden)this.project(a,delta,player);
    }
    return contactEvent;
  }
  hold(id){
    const a=this.actors.get(id);if(!a)return ()=>{};
    const direction=a.visual.direction;
    this.held.add(id);
    Object.assign(a.npc,{x:a.visual.x,y:a.visual.y,direction});
    a.path=[];a.step=null;a.chasing=false;a.goal={x:a.npc.x,y:a.npc.y};a.elapsed=0;a.contactBlocked=false;
    this.setAction(a,0);this.project(a);
    return ()=>{
      this.held.delete(id);a.elapsed=0;
      if(a.source.fixed){a.npc.direction=direction;this.project(a);}
    };
  }
  face(id,direction){
    const a=this.actors.get(id);
    if(!a)return false;
    // 460790 keeps the original stance for a fixed=2 actor.
    if(a.npc.behavior_state_raw_f5!==2&&this.action(a,0).directions===8){
      a.npc.direction=direction;
      this.project(a);
    }
    return true;
  }
  inherit(other){
    if(!other)return;
    this.rng=createNativeRng(other.rng.state);
    for(const [id,a] of this.actors){const previous=other.actors.get(id);if(!previous)continue;
      for(const key of ['home','goal','path','step'])a[key]=structuredClone(previous[key]);
      for(const key of ['wait','waitLatch','chasing','logicalFrame','action','interval','elapsed','animationCountdown','contactBlocked','routeWaitAction','routeTravelAction'])a[key]=previous[key];
      for(const key of ['x','y','direction','hidden','route_next','route_hidden_ticks'])a.npc[key]=previous.npc[key];
      a.visual={...previous.visual};Object.assign(a.gait,previous.gait);this.project(a);
    }
  }
  adoptActors(actors){
    for(const a of this.actors.values()){
      const actor=actors.get(a.source.slot);if(!actor)continue;
      a.npc.x=actor.x;a.npc.y=actor.y;a.npc.direction=actor.direction;a.npc.hidden=!actor.visible;
      a.goal={x:actor.x,y:actor.y};a.path=[];a.step=null;a.chasing=false;a.elapsed=0;a.contactBlocked=false;
      a.action=actor.action;
      const action=a.role.actions.find(action=>action.index===a.action);
      a.logicalFrame=action?.uses_sequence?Math.max(0,action.sequence_raw.indexOf(actor.frame)):actor.frame;
      a.visual={x:actor.x,y:actor.y,direction:actor.direction};a.gait.reset();
      if(a.action===this.action(a,1)?.index)Object.assign(a.gait,{action:a.action,phase:a.logicalFrame/this.logicalCount(action)});
      this.project(a);
    }
    this.lastTime=null;
  }
  snapshot(){return [...this.actors.values()].map(a=>({id:a.npc.id,slot:a.source.slot,
    x:a.npc.x,y:a.npc.y,direction:a.npc.direction,hidden:a.npc.hidden,action:a.action,frame:a.npc.motion.frame,
    fixed:a.source.fixed,wait:a.wait,goal:{...a.goal}}));}
}
