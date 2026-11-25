const assert=(ok,message)=>{if(!ok)throw new Error(message);};
const bitmap=(w,h,paint)=>{const c=document.createElement('canvas');c.width=w;c.height=h;paint?.(c.getContext('2d'));return c;};
const same=(a,b)=>a.length===b.length&&a.every((n,i)=>n===b[i]);

// Source pixels deliberately include single-pixel eyes, seams and diagonal
// hair, cloth, blade and horns. These are synthetic geometry, not original art.
function actor(monster=false){return bitmap(32,48,c=>{
  const row=(y,x,w,color)=>{c.fillStyle=color;c.fillRect(x,y,w,1);};
  for(let y=4;y<19;y++)row(y,9-Math.min(y-4,3),13+Math.min(y-4,3),'#18202c');
  for(let y=8;y<18;y++)row(y,11,10,'#e5bc92');
  row(12,12,2,'#16212c');row(12,18,2,'#16212c');row(16,15,3,'#984957');
  for(let y=3;y<11;y++)row(y,7+Math.floor((y-3)/2),17-Math.floor((y-3)/2),'#633d55');
  for(let y=19;y<38;y++)row(y,11-Math.floor((y-19)/4),10+Math.floor((y-19)/4)*2,monster?'#699f70':'#5883b4');
  for(let y=20;y<38;y++){row(y,15,1,'#c6d1bc');if(y%4===0)row(y,12,2,'#2a4c6c');}
  for(let y=38;y<45;y++){row(y,8,6,'#232e44');row(y,18,6,'#232e44');}
  for(let n=0;n<18;n++){row(28-n,24+Math.floor(n/3),2,'#ecdbad');row(28-n,23+Math.floor(n/3),1,'#5e7081');}
  row(29,22,6,'#ae7941');
  if(monster)for(let n=0;n<8;n++){row(9-n,6-Math.floor(n/2),3,'#caca99');row(9-n,24+Math.floor(n/2),3,'#caca99');}
});}

export async function checkCharacterSmoothing(runtime,record){
  const surface=runtime.battle.surface,renderer=runtime.game.renderer;
  runtime.setPhase('battle-active');runtime.fixedRenderScale=3;runtime.resize();
  assert(runtime.canvas.width===1920&&runtime.canvas.height===1440,'人物平滑没有提高实际绘制分辨率');
  const read=(x,y,w,h)=>{const data=new Uint8Array(w*h*4);renderer.gl.readPixels(x,renderer.height-y-h,w,h,renderer.gl.RGBA,renderer.gl.UNSIGNED_BYTE,data);return data;};
  const human=actor(),monster=actor(true);
  const paint=enabled=>{
    runtime.setActorSmoothing(enabled);surface.beginFrame();surface.fillStyle='#243539';surface.fillRect(0,0,640,480);
    surface.drawActorImage(human,0,0,32,48,40,30,32,48);
    surface.drawActorImage(monster,0,0,32,48,90,30,32,48);
    surface.drawImage(human,140,30);surface.endFrame();runtime.flush();
    return read(0,0,600,270);
  };
  const plain=paint(false),filtered=paint(true);
  const crop=(data,x,w)=>{const pixels=[];for(let y=90;y<234;y++)for(let dx=x;dx<x+w;dx++)for(let c=0;c<4;c++)pixels.push(data[(y*600+dx)*4+c]);return pixels;};
  assert(!same(crop(plain,120,96),crop(filtered,120,96)),'人物 xBR 开关没有改变放大后的轮廓');
  assert(same(crop(plain,420,96),crop(filtered,420,96)),'普通图像被人物平滑开关改变');
  // Pixel centres keep the source face details while diagonal boundaries change.
  const eye=read(40*3+12*3+1,30*3+12*3+1,1,1);
  assert(eye[0]<45&&eye[1]<55&&eye[2]<65,'xBR 抹掉了示意图的眼睛像素');
  const uploads=surface.textures.snapshot().uploads;for(let i=0;i<20;i++)paint(true);
  assert(surface.textures.snapshot().uploads===uploads,'人物平滑每帧重新上传了纹理');
  record('人物 xBR：3 倍真实输出、开关生效、非人物不变、眼睛细节及稳定帧零纹理上传通过');

  // Keep A/B images from the actual WebGL framebuffer for visual inspection.
  document.querySelector('#xbrComparison')?.remove();
  const panel=document.createElement('section');panel.id='xbrComparison';
  panel.innerHTML='<h2>人物平滑对比（示意素材）</h2><p>左：原像素；右：xBR。上：人物；下：怪物。均来自实际 WebGL 输出。</p>';
  const grid=document.createElement('div');grid.style.cssText='display:grid;grid-template-columns:repeat(2,144px);gap:16px';
  for(const image of [human,monster])for(const enabled of [false,true]){
    runtime.setActorSmoothing(enabled);surface.beginFrame();surface.fillStyle='#243539';surface.fillRect(0,0,640,480);
    surface.drawActorImage(image,0,0,32,48,40,30,32,48);surface.endFrame();runtime.flush();
    const capture=bitmap(144,216,c=>{c.imageSmoothingEnabled=false;c.drawImage(runtime.canvas,40*3,30*3,32*3,48*3,0,0,144,216);});capture.style.imageRendering='pixelated';grid.append(capture);
  }
  panel.append(grid);document.querySelector('#result').after(panel);

  // Neighbouring map atlas frames contain strong red; none may leak into green.
  const atlas=bitmap(64,48,c=>{c.fillStyle='#ff0000';c.fillRect(32,0,32,48);for(let y=0;y<48;y++){c.fillStyle='#00ff00';c.fillRect(31-y%12,y,1+y%12,1);}});
  const f=surface.textures.region(atlas,0,0,32,48),sprite=runtime.battle.add.sprite(200,50,f.key,f.frame).setOrigin(0);sprite.smoothActor=true;
  runtime.flush();const isolated=read(200*3,50*3,96,144);
  for(let i=0;i<isolated.length;i+=4)assert(isolated[i]<=36,'xBR 读取了地图相邻动画帧');sprite.destroy();

  // A complete pose references its page directly, even with only one pixel of
  // physical gutter and a bright neighbouring pose. Padding is shader metadata.
  const page0=bitmap(68,52,c=>{c.drawImage(human,1,2);c.fillStyle='#ff0000';c.fillRect(34,0,34,52);});
  const packed={packed:true,width:32,height:48,regions:[[0,0,32,48,0,1,2]],pool:{clock:0,pages:new Map([[0,{bitmap:page0}]])}};
  const draw=source=>{surface.beginFrame();surface.drawActorImage(source,0,0,32,48,-4,40,48,72);surface.endFrame();runtime.flush();return read(0,120,144,216);};
  for(const enabled of [false,true]){runtime.setActorSmoothing(enabled);const a=draw(human),b=draw(packed);let differences=0,max=0,first=null;
    for(let i=0;i<a.length;i++)if(a[i]!==b[i]){differences++;max=Math.max(max,Math.abs(a[i]-b[i]));first??={x:Math.floor(i/4)%144,y:Math.floor(i/4/144),channel:i%4,a:a[i],b:b[i]};}
    assert(enabled?max<=1:!differences,`人物直接引用图集后像素／裁切不一致：${JSON.stringify({enabled,differences,max,first})}`);}
  const entries=[...surface.textures.entries];assert(entries.some(entry=>entry.source===page0),'人物没有直接使用图集页');
  const split={...packed,regions:[[0,0,16,48,0,1,2],[16,0,16,48,0,17,2]]};
  let rejected=false;try{draw(split);}catch(error){rejected=/构建/.test(error.message);}assert(rejected,'跨区域人物帧没有在资源边界明确拒绝');
  const mark=surface.pools.sprite[0];assert(mark.smoothActor,'战斗角色主体没有标记');
  surface.beginFrame();surface.drawImage(human,0,0);surface.endFrame();assert(!surface.pools.sprite[0].smoothActor,'对象池把人物平滑传给了普通特效');
  record('图集边界：相邻帧隔离、直接引用、小数缩放／裁切、跨区域拒绝与对象池标记清理通过');

  const map={data:{id:'xbr-check'},bitmap:bitmap(640,480,c=>{c.fillStyle='#243539';c.fillRect(0,0,640,480);}),
    movement:{width:1,height:1},objects:[{index:0,bitmap:human,draw_x:100,draw_y:80}],
    npcs:[{id:'npc',x:160,y:100,direction:0,bitmap:human,
      resource:{frame_width:32,frame_height:48,frames_per_direction:1,anchor_x:16,anchor_y:44}}]};
  const options={scene:map,world:{location:{x:200,y:120,direction:0},object_states:{},flags:[]},
    role:{frame_width:32,frame_height:48,anchor:{x:16,y:44}},action:{bitmap:human},
    view:{x:320,y:240,zoom:1,frame:0},openingQueue:null,time:0};
  runtime.setPhase('map');runtime.presentMap(options);runtime.flush();
  const actors=runtime.exploration.actors;
  assert(actors.get('leader').pose.body.smoothActor&&actors.get('npc:npc').pose.body.smoothActor,'地图主角或 NPC 没有启用人物平滑');
  assert(!actors.get('object:0').pose.body.smoothActor&&!actors.get('leader').pose.light.smoothActor,'地图物件或加色层被误标为人物');
  Object.assign(options.view,{x:380,y:260,zoom:.75});runtime.presentMap(options);runtime.flush();
  const camera=runtime.exploration.cameras.main,centre=camera.getWorldPoint(960,720);
  assert(Math.abs(centre.x-380)<.01&&Math.abs(centre.y-260)<.01,'高分辨率探索相机改变了逻辑中心');
  runtime.fixedRenderScale=2;runtime.resize();runtime.flush();const resized=camera.getWorldPoint(640,480);
  assert(Math.abs(resized.x-380)<.01&&Math.abs(resized.y-260)<.01,'分辨率切换移动了探索视野');
  runtime.fixedRenderScale=3;runtime.resize();runtime.exploration.clearActors();runtime.setPhase('battle-active');
  record('正式地图显示入口：主角／NPC 分类、物件／加色层排除、小数缩放及分辨率切换后的相机中心通过');

  surface.beginFrame();surface.fillStyle='#124c7a';surface.fillRect(0,0,640,480);surface.endFrame();
  const shot=runtime.captureTexture('battle');assert(runtime.game.textures.get(shot.key).source[0].width===1920,'高分辨率快照被压回低分辨率');
  const snapshotImage=runtime.battle.add.image(0,0,shot.key).setOrigin(0).setDisplaySize(640,480).setDepth(999);
  runtime.flush();assert(same([...read(900,600,1,1)],[18,76,122,255]),'高分辨率快照的相机／显示尺寸错误');
  snapshotImage.destroy();shot.destroy();
  surface.beginFrame();for(const entry of [...surface.textures.entries])surface.textures.remove(entry);surface.endFrame();
  assert(surface.textures.snapshot().resident===0,'人物图集纹理未释放');
  runtime.fixedRenderScale=1;runtime.resize();runtime.setActorSmoothing(false);
  assert(runtime.battle.cameras.main.zoom===1&&runtime.battle.cameras.main.scrollX===0,'分辨率恢复改变了战斗逻辑相机');
  runtime.fixedRenderScale=3;runtime.resize();
  record('绘制分辨率切换：640×480 逻辑坐标、高分辨率快照与纹理清理通过');
}
import {createMenuTextRenderer} from '../core/ui/menu_text.mjs';
import {drawingContext} from '../phaser/rendering/recorded_surface.mjs';


export async function checkTextSmoothing(runtime,record){
  const atlas=bitmap(24,24,c=>{
    c.fillStyle='#fff';c.fillRect(4,4,16,1);c.fillRect(11,2,1,18);
    for(let y=7;y<21;y++){c.fillRect(4+Math.floor((y-7)/2),y,2,1);c.fillRect(18-Math.floor((y-7)/2),y,2,1);}
  });
  const definition={image:atlas.toDataURL(),height:24,glyphs:{文:{x:0,y:0,width:24,height:24,offset_x:0,offset_y:0,advance:24}}};
  const text=await createMenuTextRenderer({fonts:{fixture:definition,futureFont:definition}});
  const ink=document.createElement('canvas'),options={font:'fixture',foreground:'#ffffff',shadow:'#151515'};
  text.paint(ink,'文文',options);const revision=ink.gpuRasterRevision;
  const raw=bitmap(ink.width,ink.height,c=>c.drawImage(ink,0,0));
  const read=renderer=>{const pixels=new Uint8Array(renderer.width*renderer.height*4);renderer.gl.readPixels(0,0,renderer.width,renderer.height,renderer.gl.RGBA,renderer.gl.UNSIGNED_BYTE,pixels);return pixels;};
  const flush=game=>{const renderer=game.renderer;renderer.preRender();game.scene.render(renderer);renderer.postRender();return read(renderer);};
  const surface=runtime.battle.surface;
  runtime.setPhase('battle-active');runtime.fixedRenderScale=3;runtime.resize();
  const draw=enabled=>{
    runtime.setActorSmoothing(enabled);surface.beginFrame();surface.drawImage(ink,40,30);surface.drawImage(raw,140,30);surface.endFrame();runtime.flush();return read(runtime.game.renderer);
  };
  const plain=draw(false),smooth=draw(true),uploads=surface.textures.snapshot().uploads;
  assert(!same(plain,smooth),'主画面位图文字没有随平滑开关改变');
  assert(surface.pools.sprite[0].smoothText&&!surface.pools.sprite[0].smoothActor&&!surface.pools.sprite[1].smoothText,'文字分类泄露给了普通图片或人物');
  assert(same(plain,draw(false)),'关闭平滑没有恢复原始位图文字');
  draw(true);text.paint(ink,'文文',options);
  assert(ink.gpuRasterRevision===revision&&surface.textures.snapshot().uploads===uploads,'平滑切换重新生成或上传了缓存文字');
  surface.beginFrame();surface.drawImage(raw,40,30);surface.endFrame();assert(!surface.pools.sprite[0].smoothText,'对象池把字体平滑传给了普通图片');
  record('位图文字：正式统一绘字入口、主画面开关、缓存复用与对象池分类通过');

  const host=runtime.parent,previousPosition=host.style.position;host.style.position='relative';
  const panel=document.createElement('div');panel.className='operation-frame';panel.style.cssText='position:absolute;left:0;top:0;width:640px;height:480px;transform:none;z-index:80';
  const plane=bitmap(640,480),future=document.createElement('canvas');
  panel.append(plane,future);host.append(panel);
  try{
    const context=drawingContext(plane);context.fillStyle='#243539';context.fillRect(0,0,640,480);
    text.paint(future,'文文',{...options,font:'futureFont'});Object.assign(future.style,{position:'absolute',left:'40px',top:'30px'});
    runtime.ui.invalidate(true);runtime.ui.update();
    assert(runtime.canvas.width===1920&&runtime.canvas.height===1440,'界面文字仍画在低分辨率画布上');
    const drawUi=enabled=>{runtime.setActorSmoothing(enabled);runtime.ui.update();return flush(runtime.game);};
    const uiPlain=drawUi(false),uiSmooth=drawUi(true),uiUploads=runtime.ui.surface.textures.snapshot().uploads;
    assert(!same(uiPlain,uiSmooth),'共享界面文字没有随同一个平滑开关改变');
    assert(same(uiPlain,drawUi(false)),'缓存界面文字关闭平滑后没有恢复');
    assert(runtime.ui.surface.textures.snapshot().uploads===uiUploads,'界面开关重新上传了字形');
    for(const scale of [2,1,3]){
      runtime.fixedRenderScale=scale;runtime.resize();runtime.ui.update();flush(runtime.game);
      assert(runtime.canvas.width===640*scale&&runtime.canvas.height===480*scale,'界面分辨率没有跟随主画面');
      const point=runtime.ui.scene.cameras.main.getWorldPoint(320*scale,240*scale);
      assert(Math.abs(point.x-320)<.01&&Math.abs(point.y-240)<.01,'字体分辨率切换改变了逻辑坐标');
    }
    assert(runtime.game.renderer.gl.getError()===0,'字体平滑污染了界面 WebGL 状态');
    record('共享界面：新增字库自动平滑、同一开关即时切换、缓存零上传与 1～3 倍分辨率通过');
  }finally{panel.remove();host.style.position=previousPosition;runtime.ui.invalidate(true);runtime.ui.update();runtime.setActorSmoothing(false);}
}
