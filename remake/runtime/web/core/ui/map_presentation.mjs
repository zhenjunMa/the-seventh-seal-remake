import {mapActorPosition} from '../exploration/movement.mjs';
import {imageRegions} from '../resources/image_regions.mjs';

export function mapViewport({x,y,zoom=1},margin=0){
  const left=x-320/zoom-margin,right=x+320/zoom+margin;
  const top=y-240/zoom-margin,bottom=y+240/zoom+margin;
  return ({x,y,width,height})=>x<right&&y<bottom&&x+width>left&&y+height>top;
}

export function mapPoseBounds({x,y,image,width=image.width,height=image.height,displayWidth=width,displayHeight=height,body_offset,shadow_geometry}){
  // Include virtual xBR padding and wall-contact offsets at the viewport edge.
  const dx=body_offset?.x??0,dy=body_offset?.y??0;
  const paddingX=2*displayWidth/width,paddingY=2*displayHeight/height;
  const scaleX=displayWidth/width,scaleY=displayHeight/height;
  const left=Math.min(0,dx,shadow_geometry?.x*scaleX||0)-paddingX;
  const top=Math.min(0,dy,shadow_geometry?.y*scaleY||0)-paddingY;
  const right=Math.max(displayWidth+Math.max(0,dx),shadow_geometry?(shadow_geometry.x+shadow_geometry.width)*scaleX:0)+paddingX;
  const bottom=Math.max(displayHeight+Math.max(0,dy),shadow_geometry?(shadow_geometry.y+shadow_geometry.height)*scaleY:0)+paddingY;
  return {x:x+left,y:y+top,width:right-left,height:bottom-top};
}

export function mapNpcVisible(npc,data,world){
  return !npc.hidden&&!(npc.route_hidden_ticks>0)&&
    (npc.native_layer===undefined||data.native_layer===undefined||npc.native_layer===data.native_layer)&&
    (npc.event?.conditions??[]).every(condition=>world.flags[condition.index]===condition.value);
}

// Ground contact in full sprite-frame pixels, measured from each playable
// role's idle frames. A single point per role keeps the pose stable as gait
// and facing change. Exploration collision already uses this world position.
const playerGroundAnchors = {
  '001': {x:80,y:134},
  '002': {x:82,y:145},
  '003': {x:87,y:143},
  '004': {x:98,y:152},
  '005': {x:86,y:136},
  '006': {x:80,y:144},
};

function playerSourceAnchor(role) {
  return {x:role.anchor?.x??role.anchor_raw?.[0]??0,y:role.anchor?.y??role.anchor_raw?.[1]??0};
}

export function playerMapDrawOffset(role) {
  const ground=playerGroundAnchors[role.id];
  if(ground)return {x:-ground.x,y:-ground.y};
  const anchor=playerSourceAnchor(role);
  return role.map_draw_offset??{x:16-anchor.x,y:-anchor.y};
}

export function playerMapDrawAnchor(position,role) {
  const anchor=playerSourceAnchor(role),offset=playerMapDrawOffset(role);
  return {x:position.x+offset.x+anchor.x,y:position.y+offset.y+anchor.y};
}

export function npcMapDrawOffset(npc,sourceAnchor) {
  const ground=npc?.groundAnchor;
  return ground?{x:-ground.x,y:-ground.y}:{x:16-sourceAnchor.x,y:-sourceAnchor.y};
}

export function npcMapDrawAnchor(npc,resource=npc.resource) {
  const position=mapActorPosition(npc);
  const sourceAnchor={x:resource?.anchor_x??0,y:resource?.anchor_y??0};
  const offset=npcMapDrawOffset(npc,sourceAnchor);
  return {x:position.x+offset.x+sourceAnchor.x,y:position.y+offset.y+sourceAnchor.y};
}

export function mapInteractionMarker(target,queue) {
  const ground=target.groundAnchor;
  if(!ground)return {x:target.x+16,y:target.y+6};
  const pose=queue.find(entry=>entry.key===`npc:${target.id}`)?.pose;
  if(!pose)return null;
  const {image,x,y,sx,sy,width,height}=pose;
  if(!image.packed)return {x:x+ground.x,y:y+ground.y};
  // Packed actor frames are trimmed to their visible pixels. The standing
  // ground anchor is fixed, but the visible foot height varies by pose.
  const regions=imageRegions(image,sx,sy,width,height);
  if(!regions.length)return null;
  const bottom=Math.max(...regions.map(region=>region.y+region.height));
  return {x:x+ground.x,y:y+bottom-sy};
}

// The stone arch outside Luther's house is baked into the plaza background.
// Trace its visible edge and sort it at the front of the entrance landing.
const lutherArch={x:616,y:433,width:111,height:102,sort_y:592+32};
const lutherArchOutline=[
  [616,466],[678,433],[726,433],[726,453],[721,458],[704,461],[690,465],
  [675,477],[665,489],[666,492],[675,495],[678,497],[674,503],[654,512],
  [646,514],[638,526],[616,534],
];
const lutherArchPoses=new WeakMap();

function lutherArchPose(background){
  if(lutherArchPoses.has(background))return lutherArchPoses.get(background);
  const {x,y,width,height}=lutherArch;
  const regions=imageRegions(background,x,y,width,height);
  if(!regions.length)return null;
  const scale=regions[0].pixelScale;
  const canvas=document.createElement('canvas');
  canvas.width=width*scale;canvas.height=height*scale;
  const ctx=canvas.getContext('2d');
  ctx.scale(scale,scale);
  ctx.translate(-x,-y);
  ctx.beginPath();
  ctx.moveTo(...lutherArchOutline[0]);
  for(const point of lutherArchOutline.slice(1))ctx.lineTo(...point);
  ctx.closePath();
  ctx.clip();
  for(const region of regions)ctx.drawImage(region.bitmap,region.sx,region.sy,
    region.width*region.pixelScale,region.height*region.pixelScale,region.x,region.y,region.width,region.height);
  const image={packed:true,width,height,pixelScale:scale,regions:[[0,0,width,height,0,0,0]],
    pool:{pages:new Map([[0,{bitmap:canvas}]])}};
  const pose={image,x,y};
  lutherArchPoses.set(background,pose);
  return pose;
}

function sortMapPresentation(queue,mapId){
  queue.sort((a,b)=>(a.layer??0)-(b.layer??0)||(a.sort_y??0)-(b.sort_y??0));
  if(mapId!=='M71078-1-04')return queue;

  const wallIndex=queue.findIndex(entry=>entry.key==='object:65');
  if(wallIndex<0)return queue;
  const wall=queue[wallIndex],behind=[];
  for(let i=wallIndex+1;i<queue.length;){
    const {ground,layer}=queue[i];
    // The wall base slopes down to the right. Allow the actor's body to
    // overlap the wall even when their feet are just past a sprite seam.
    if(layer===wall.layer&&ground&&ground.x>=800&&ground.x<960&&ground.y<322+(ground.x-858)/2){
      behind.push(queue[i]);
      queue.splice(i,1);
    }else i++;
  }
  // Keep the wall's original order relative to the adjoining wall sprites.
  queue.splice(wallIndex,0,...behind);
  return queue;
}

// Shared source geometry for the live Phaser scene and read-only save previews.
// Producing entries never advances animation, RNG, or persistent world state.
export function mapPresentation({scene,world,role,action,view,
  objectBitmap=(_scene,obj)=>obj.bitmap,objectPreview=null,openingQueue=null,time=performance.now()}) {
  if(!scene)return [];
  const opening=openingQueue!==null,at=world.location;
  const queue=scene.objects.filter(obj=>opening||world.object_states[`${scene.data.id}:${obj.index}`]?.visible!==false)
    .map(obj=>{
      const bitmap=objectBitmap(scene,obj);
      if(!bitmap)return null;
      const previewing=objectPreview?.mapId===scene.data.id&&objectPreview.objectIndex===obj.index;
      const motion=previewing?objectPreview.motion:bitmap===obj.bitmap?obj.motion:null;
      const light=!previewing&&bitmap===obj.bitmap?obj.intrinsic_bitmap:null;
      const pose=motion?.main
        ?{image:motion.main,light:motion.intrinsic,shadow:motion.shadow,sx:motion.frame*motion.width,sy:0,width:motion.width,height:motion.height,x:obj.draw_x,y:obj.draw_y}
        :{image:bitmap,x:obj.draw_x,y:obj.draw_y,...(light?{light,width:obj.frame_width,height:obj.frame_height}:{})};
      return {key:`object:${obj.index}`,layer:obj.layer??0,sort_y:obj.sort_y??0,pose};
    }).filter(Boolean);
  if(scene.data.id==='M03060'&&scene.bitmap&&mapViewport(view)(lutherArch)){
    const pose=lutherArchPose(scene.bitmap);
    if(pose)queue.push({key:'luther-arch',layer:2,sort_y:lutherArch.sort_y,pose});
  }
  for(const [npcIndex,npc]of (opening?[]:scene.npcs).entries()){
    const motion=npc.motion,actorRole=motion?.role,actorAction=actorRole?.actions.find(a=>a.index===motion.action);
    const position=mapActorPosition(npc);
    const bitmap=actorAction?.bitmap??npc.bitmap;
    if(!bitmap||!mapNpcVisible(npc,scene.data,world))continue;
    const resource=actorAction?.bitmap?{frame_width:actorRole.frame_width,frame_height:actorRole.frame_height,
      anchor_x:actorRole.anchor.x,anchor_y:actorRole.anchor.y}:npc.resource;
    const anchor=npcMapDrawAnchor(npc,resource);
    const frame=actorAction?.bitmap?motion.frame:Math.floor(time/(resource.interval_ms??180))%resource.frames_per_direction;
    queue.push({key:`npc:${npc.id??npc.slot_zero_based??npcIndex}`,character:true,layer:npc.layer??2,sort_y:position.y+32,ground:position,
      pose:{image:bitmap,light:actorAction?.intrinsic_bitmap,
        shadow:actorAction?.bitmap?actorAction.shadow_bitmap:npc.shadow_bitmap,
        shadow_geometry:actorAction?.bitmap?actorAction.shadow_geometry:resource.shadow_geometry,
        sx:frame*resource.frame_width,sy:position.direction*resource.frame_height,
        width:resource.frame_width,height:resource.frame_height,x:anchor.x-resource.anchor_x,y:anchor.y-resource.anchor_y}});
  }
  if(opening)queue.push(...openingQueue);
  else {
    const offset=playerMapDrawOffset(role);
    queue.push({key:'leader',character:true,layer:scene.data.role_layer_preview??2,sort_y:at.y+32,ground:at,
      pose:{image:action.bitmap,light:action.intrinsic_bitmap,shadow:action.shadow_bitmap,shadow_geometry:action.shadow_geometry,
        sx:(view.frame??0)*role.frame_width,sy:at.direction*role.frame_height,
        width:role.frame_width,height:role.frame_height,x:at.x+offset.x,y:at.y+offset.y,
        body_offset:view.collisionFeedback??null}});
  }
  return sortMapPresentation(queue,scene.data.id);
}
