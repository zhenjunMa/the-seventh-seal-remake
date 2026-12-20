import {drawImageRegion} from './core/resources/image_regions.mjs';

// Coordinates are relative to the MenuBtn draw origin. The clipping points
// keep the replacement lettering behind the other plaques as they overlap it.
const frames=[
  [43,33,49,47,'0 0,100% 0,100% 55%,72% 73%,47% 100%,0 100%'],
  [49,31,49,47,'0 0,100% 0,100% 50%,63% 65%,35% 84%,0 100%'],
  [54,27,49,47,'0 0,100% 0,100% 56%,64% 60%,30% 76%,0 95%'],
  [60,26,47,45,'0 0,100% 0,100% 57%,79% 60%,49% 56%,17% 63%,0 71%'],
  [65,25,47,45,'0 0,100% 0,100% 82%,85% 82%,70% 67%,55% 49%,20% 45%,0 50%'],
  [72,22,46,45,'0 0,100% 0,100% 100%,63% 100%,54% 73%,39% 54%,16% 49%,0 49%'],
  [80,22,45,43,'0 0,100% 0,100% 100%,45% 100%,43% 78%,28% 56%,0 43%'],
  [87,22,44,43,'0 0,100% 0,100% 95%,82% 100%,23% 100%,21% 83%,12% 67%,0 57%'],
  [93,23,44,43,'0 0,100% 0,100% 91%,57% 96%,23% 100%,0 100%'],
  [101,22,45,43,'0 0,100% 0,100% 85%,76% 94%,34% 91%,0 97%'],
  [106,24,47,44,'0 0,100% 0,100% 77%,82% 77%,62% 87%,38% 99%,0 100%'],
  [110,26,49,43,'0 0,100% 0,100% 69%,69% 69%,40% 83%,25% 100%,0 100%'],
  [116,28,48,44,'0 0,100% 0,100% 56%,74% 57%,46% 66%,12% 84%,0 94%'],
  [120,30,49,45,'0 0,100% 0,100% 54%,73% 56%,45% 60%,16% 76%,0 84%'],
  [124,34,51,44,'0 0,100% 0,100% 53%,77% 57%,49% 59%,22% 66%,0 74%'],
  [128,37,53,47,'0 0,100% 0,100% 92%,85% 88%,72% 70%,48% 56%,14% 57%,0 61%'],
  [130,43,55,46,'0 0,100% 0,100% 100%,54% 100%,51% 79%,39% 65%,16% 56%,0 56%'],
  [132,47,57,52,'0 0,100% 0,100% 100%,31% 100%,30% 82%,21% 66%,4% 54%,0 53%'],
  [130,53,60,52,'0 0,100% 0,100% 100%,10% 100%,11% 80%,8% 66%,0 54%'],
  [126,57,63,55],
  [121,61,66,57],
  [115,67,68,59],
  [104,71,73,63],
  [96,74,73,65],
  [84,76,74,65],
  [74,76,73,65],
  [63,76,73,65],
  [50,75,73,65],
  [38,71,72,64],
  [35,67,68,62],
  [31,62,65,58],
  [29,57,62,55],
  [28,52,60,51],
  [30,47,56,50,'0 0,100% 0,100% 65%,91% 78%,87% 100%,0 100%'],
  [33,42,55,49,'0 0,100% 0,100% 69%,84% 81%,76% 100%,0 100%'],
  [37,37,53,48,'0 0,100% 0,100% 68%,77% 86%,67% 100%,0 100%'],
];

// Relative highlights sampled from the original two lines on each frame.
const inkLight=[
  [.85,.64],[.82,.60],[.80,.52],[.80,.50],[.75,.51],[.72,.61],
  [.71,.55],[.55,.52],[.54,.51],[.39,.37],[.46,.42],[.58,.52],
  [.76,.52],[.85,.47],[.86,.53],[.87,.58],[.93,.79],[.92,.68],
  [.90,.69],[.89,.73],[.84,.73],[.83,.74],[.86,.78],[.91,.82],
  [.96,.87],[.98,.95],[1,.98],[1,1],[1,1],[1,.94],
  [.99,.88],[1,.82],[.96,.84],[.97,.78],[.96,.78],[.96,.78],
];

export function helpWheelPlacement(index){
  const [x,y,width,height,clip]=frames[index];
  const [chineseLight,englishLight]=inkLight[index];
  const polygon=clip?.split(',').map(pair=>{
    const [left,top]=pair.trim().split(/\s+/).map(Number.parseFloat);
    return [x+left*width/100,y+top*height/100];
  });
  return {x,y,width,height,polygon,brightness:Math.pow((chineseLight+englishLight)/2,1.65)};
}

// Flatten the painted face into the source frame before the animation can run.
export function bakeHelpWheelFrame(source,face,index){
  const {x,y,width,height,polygon,brightness}=helpWheelPlacement(index);
  const scale=source.pixelScale??1;
  const frame=document.createElement('canvas');
  frame.width=source.width*scale;
  frame.height=source.height*scale;
  frame.gpuPixelScale=scale;
  const context=frame.getContext('2d');
  context.scale(scale,scale);
  context.imageSmoothingEnabled=false;
  drawImageRegion(context,source,0,0);

  if(polygon){
    context.beginPath();
    context.moveTo(...polygon[0]);
    for(const point of polygon.slice(1))context.lineTo(...point);
    context.closePath();
    context.clip();
  }
  // Trim the protruding top-left ("离") and bottom-right ("t") alpha bumps from
  // the original "离开 / Exit" silhouette where they extend outside the oval rim.
  context.save();
  context.globalCompositeOperation='destination-out';
  if(index<=14||index>=34){
    context.beginPath();
    context.moveTo(x,y);
    context.lineTo(x+width*0.22,y);
    context.lineTo(x,y+height*0.18);
    context.closePath();
    context.fill();
  }
  if(index>=22&&index<=33){
    context.beginPath();
    context.moveTo(x+width*1.02,y+height*0.72);
    context.lineTo(x+width*1.02,y+height*1.10);
    context.lineTo(x+width*0.66,y+height*1.10);
    context.closePath();
    context.fill();
  }
  context.restore();

  // Draw with source-over so "System" can overhang the right rim like "Special"
  // while still respecting the polygon clip behind foreground medallions.
  context.globalCompositeOperation='source-over';
  context.imageSmoothingEnabled=true;
  context.filter=`brightness(${brightness})`;
  context.drawImage(face,x,y,width*(168/144),height*(134/128));
  frame.gpuRasterRevision=1;
  return frame;
}
