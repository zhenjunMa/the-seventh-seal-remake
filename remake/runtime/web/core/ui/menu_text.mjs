import {registerGlyph} from '../../phaser/rendering/recorded_surface.mjs';
import {hdImagesEnabled} from '../resources/hd_images.mjs';

export async function createMenuTextRenderer(manifest, options = {}) {
  const document=options.document??globalThis.document;
  const makeImage=options.makeImage??(()=>new Image());
  const scale=hdImagesEnabled()?2:1;
  const atlas=manifest.atlases[scale-1],base=manifest.atlases[0];
  const image=makeImage(),tinted=new Map();
  image.src=atlas.sha256?`${atlas.image}?v=${atlas.sha256.slice(0,12)}`:atlas.image;
  if(image.decode)await image.decode();
  else await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=reject;});
  if(image.width!==atlas.width||image.height!==atlas.height)throw new Error('Noto 字库图集尺寸无效');

  function glyph(char,fontSize){
    const source=atlas.glyphs[char],metrics=base.glyphs[char];
    if(!source||!metrics)throw new Error('Noto 字库缺少字符 '+char);
    const [x,y,width,height,left,top]=source;
    const pixel=value=>Math.round(value*fontSize/manifest.size)/scale;
    const charWidth=Math.round(metrics[6]*fontSize/manifest.size);
    return {x,y,width:pixel(width),height:pixel(height),sourceWidth:width,sourceHeight:height,
      offset_x:pixel(left),offset_y:pixel(top)+Math.round(fontSize*0.86),
      charWidth,advance:charWidth+1};
  }

  function tile(char,color,g){
    const id=JSON.stringify([char,color]);let result=tinted.get(id);
    if(!result){
      result=document.createElement('canvas');result.width=g.sourceWidth;result.height=g.sourceHeight;
      const context=result.getContext('2d');
      context.drawImage(image,g.x,g.y,g.sourceWidth,g.sourceHeight,0,0,g.sourceWidth,g.sourceHeight);
      context.globalCompositeOperation='source-in';context.fillStyle=color;
      context.fillRect(0,0,result.width,result.height);
      if(tinted.size>=1024)tinted.delete(tinted.keys().next().value);
      tinted.set(id,result);
    }
    return result;
  }

  function runs(text,fontSize,{advanceOverride=null,layout='textout',lineHeight=null}={}){
    if(!Number.isFinite(fontSize)||fontSize<=0)throw new Error('Noto 字号无效');
    if(!['textout','mnu'].includes(layout))throw new Error('菜单文本布局无效');
    const characters=[...String(text)],result=[],unit=advanceOverride??lineHeight??fontSize+1;
    const advance=char=>char.codePointAt(0)>127&&advanceOverride!==null?advanceOverride:glyph(char,fontSize).advance;
    if(layout==='textout')return characters.map(char=>{
      const width=advance(char);
      return {text:char,advance:width,wrapWidth:width};
    });
    for(let index=0;index<characters.length;){
      if(characters[index].codePointAt(0)>127){
        const char=characters[index++],width=char==='·'?advance(char):unit;
        result.push({text:char,advance:width,wrapWidth:width});continue;
      }
      let word='',width=0;
      while(index<characters.length&&characters[index].codePointAt(0)<128&&characters[index]!==' '){
        const char=characters[index++];word+=char;width+=glyph(char,fontSize).charWidth;
      }
      if(characters[index]===' ')index++;
      const gap=index<characters.length?2+Math.floor(unit/2):0;
      result.push({text:word,advance:width+gap,wrapWidth:width});
    }
    return result;
  }

  function measure(text,fontSize,options={}){
    return runs(text,fontSize,options).reduce((width,run)=>width+run.advance,0);
  }

  function paint(canvas,text,options={}){
    const {fontSize=18,foreground='#ffffff',shadow:baseShadow='#222222',hdShadow=baseShadow,
      maxWidth=null,maxLines=Infinity,lineHeight=null,align='left',advanceOverride=null,
      boxHeight=null,verticalAlign='top',layout='textout',shadowOffsets=[[-1,-1],[1,1]],
      composite=true,embedded=false,smooth=fontSize<manifest.size,bold=false}=options;
    const shadow=scale===2?hdShadow:baseShadow;
    const boldOffset=bold?0.5:0;
    text=String(text);
    const signature=JSON.stringify([text,fontSize,foreground,shadow,maxWidth,maxLines,lineHeight,align,
      advanceOverride,boxHeight,verticalAlign,layout,shadowOffsets,composite,embedded,smooth,bold]);
    if(maxWidth!==null&&(!Number.isFinite(maxWidth)||maxWidth<=0))throw new Error('菜单文本宽度无效');
    if(!['left','center','right'].includes(align))throw new Error('菜单文本对齐无效');
    if(!['top','center','bottom'].includes(verticalAlign))throw new Error('菜单文本垂直对齐无效');
    if(boxHeight!==null&&(!Number.isFinite(boxHeight)||boxHeight<=0))throw new Error('菜单文本区域高度无效');
    if(advanceOverride!==null&&(!Number.isFinite(advanceOverride)||advanceOverride<=0))throw new Error('菜单文本字符步长无效');
    if(!(maxLines===Infinity||Number.isInteger(maxLines)&&maxLines>0))throw new Error('菜单文本行数无效');
    if(canvas.menuTextRenderer===renderer&&canvas.menuTextSignature===signature)return canvas.menuTextBounds;
    const rows=[];
    for(const original of text.split('\n')){
      let row=[],length=0;
      for(const run of runs(original,fontSize,{advanceOverride,layout,lineHeight})){
        if(maxWidth!==null&&row.length&&length+run.wrapWidth>maxWidth){
          rows.push({runs:row,width:length});row=[];length=0;
        }
        row.push({...run,x:length});length+=run.advance;
      }
      rows.push({runs:row,width:length});
    }
    const visible=rows.slice(0,maxLines),width=maxWidth??Math.max(0,...visible.map(row=>row.width));
    const step=lineHeight??fontSize;
    if(!Number.isFinite(step)||step<=0)throw new Error('菜单文本行距无效');
    const contentHeight=visible.length*step,areaHeight=boxHeight??((visible.length-1)*step+fontSize);
    const textTop=boxHeight===null||verticalAlign==='top'?0:
      verticalAlign==='center'?Math.floor((boxHeight-contentHeight)/2):boxHeight-contentHeight;
    const ink=[];
    let left=0,right=width,top=0,bottom=areaHeight;
    visible.forEach((row,index)=>{
      const remaining=width-row.width,origin=align==='center'?Math.floor(remaining/2):align==='right'?remaining:0;
      for(const run of row.runs){
        const group=[];
        let pen=origin+run.x;
        for(const char of run.text){
          const g=glyph(char,fontSize),x=pen+g.offset_x,y=textTop+index*step+g.offset_y;
          if(g.width&&g.height){
            group.push({char,g,x,y});
            left=Math.min(left,x);right=Math.max(right,x+g.width);
            top=Math.min(top,y);bottom=Math.max(bottom,y+g.height);
          }
          pen+=advanceOverride!==null&&char.codePointAt(0)>127?advanceOverride:g.advance;
        }
        if(group.length)ink.push(group);
      }
    });
    const pad=shadow===null?0:1;
    const offsetX=Math.min(-1,Math.floor(left)-pad),offsetY=Math.min(-1,Math.floor(top)-pad);
    const logicalWidth=Math.max(Math.ceil(width)+1,Math.ceil(right+Math.max(pad,boldOffset)))-offsetX;
    const logicalHeight=Math.max(Math.ceil(areaHeight)+1,Math.ceil(bottom)+pad)-offsetY;
    canvas.width=logicalWidth*scale;canvas.height=logicalHeight*scale;
    if(scale===2||canvas.gpuPixelScale===2){
      canvas.style.width=scale===2?`${logicalWidth}px`:'';
      canvas.style.height=scale===2?`${logicalHeight}px`:'';
    }
    canvas.gpuPixelScale=scale;
    canvas.setAttribute('role','img');canvas.setAttribute('aria-label',text);
    const context=canvas.getContext('2d');context.imageSmoothingEnabled=smooth;
    function pass(group,color,dx,dy,extraX=0){
      for(const {char,g,x,y} of group){
        context.drawImage(tile(char,color,g),0,0,g.sourceWidth,g.sourceHeight,
          Math.round((x+dx-offsetX)*scale)+extraX*scale,Math.round((y+dy-offsetY)*scale),g.width*scale,g.height*scale);
      }
    }
    for(const group of layout==='mnu'?ink:[ink.flat()]){
      if(shadow!==null)for(const [dx,dy] of shadowOffsets)pass(group,shadow,dx,dy);
      pass(group,foreground,0,0);
      if(bold)pass(group,foreground,0,0,boldOffset);
    }
    canvas.menuTextRenderer=renderer;canvas.menuTextSignature=signature;
    canvas.menuTextBounds={width:logicalWidth,height:logicalHeight,offsetX,offsetY,
      lineCount:visible.length,truncated:rows.length>visible.length};
    if(composite||embedded)registerGlyph(canvas,{embedded});
    return canvas.menuTextBounds;
  }

  const renderer={paint,measure,glyph};
  return renderer;
}
