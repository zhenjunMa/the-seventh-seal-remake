import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createMenuTextRenderer} from '../web/core/ui/menu_text.mjs';
import {operationMnuTextOptions} from '../web/core/ui/menu_presentation.mjs';

const manifest=JSON.parse(fs.readFileSync(new URL('../builtin/fonts/noto.json',import.meta.url),'utf8'));
function canvas() {
  const calls=[];
  return {calls,width:0,height:0,setAttribute(){},getContext(){return {
    drawImage(...args){calls.push(args);},fillRect(){},
    set globalCompositeOperation(value){},set fillStyle(value){},set imageSmoothingEnabled(value){},
  };}};
}
async function renderer(definition=manifest) {
  return createMenuTextRenderer(definition,{
    document:{createElement(){return canvas();}},
    makeImage:()=>({width:definition.atlases[0].width,height:definition.atlases[0].height,async decode(){}}),
  });
}

test('repeated paints reuse cached Noto ink',async()=>{
  const text=await renderer(),target=canvas();
  text.paint(target,'99');const draws=target.calls.length;
  text.paint(target,'99');assert.equal(target.calls.length,draws);
});

test('all connected skill and item descriptions and enemy target names have exported menu and battle glyphs',async()=>{
  const load=name=>JSON.parse(fs.readFileSync(new URL(`../web/data/${name}.json`,import.meta.url),'utf8'));
  const text=await renderer();
  const menu=load('operation_menu').menus.find(m=>m.id==='game001'),battle=load('battle_ui').menus.find(m=>m.id==='fight_info');
  const profiles=[operationMnuTextOptions(menu.widgets.find(w=>w.name==='INFO')).fontSize,operationMnuTextOptions(battle.widgets.find(w=>w.name==='TEXT')).fontSize,12];
  const descriptions=Object.values(load('items').definitions).flatMap(item=>[item.name,item.description??'']);
  descriptions.push(...Object.values(load('forest_combat').actors).map(actor=>actor.name));
  for(const role of Object.values(load('party_skills').roles))for(const index of new Set([...role.learned_indices,...role.exposed_indices??[]])){
    const skill=role.skills[index],raw=Buffer.from(skill.fixed_raw_hex,'hex').subarray(0x3b,0x3b+200);
    descriptions.push(skill.name,new TextDecoder('gbk').decode(raw.subarray(0,raw.indexOf(0))));
  }
  descriptions.push(' → ','　MP 999','火炎斩=炎剑．旋樱斩┼炎剑．燕突','火炎斩=炎剑·旋樱斩 + 炎剑·燕突');
  for(const font of profiles)for(const description of descriptions)for(const char of description)if(char!=='\n')assert.ok(text.glyph(char,font),`${font}: ${description}`);
});

test('caption single lower-right shadow does not inherit both menu shadow passes',async()=>{
  const text=await renderer(),target=canvas();
  text.paint(target,'9',{fontSize:18,shadowOffsets:[[1,1]]});
  assert.equal(target.calls.length,2);
  assert.equal(target.calls[0][5],target.calls[1][5]+1);
  assert.equal(target.calls[0][6],target.calls[1][6]+1);
});

test('roster %5d/ uses the exported one-pixel GDI character extra',async()=>{
  const text=await renderer(),glyph=text.glyph('9',18),padding=text.measure('  ',18);
  assert.equal(glyph.advance,glyph.charWidth+1);
  const target=canvas(),result=text.paint(target,'  900/',{fontSize:18});
  assert.equal(result.offsetX,-1);
  assert.equal(target.calls.length,12);
  // The first digit follows two measured spaces; blank padding has no ink.
  assert.equal(target.calls[0][5]+result.offsetX,padding-1+glyph.offset_x);
  assert.equal(target.calls[4][5]+result.offsetX,padding+1+glyph.offset_x);
  assert.equal(target.calls[8][5]+result.offsetX,padding+glyph.offset_x);
});

test('GDI negative side bearing and both diagonal shadows survive canvas bounds',async()=>{
  // Exercise the retained negative-bearing contract independently of the
  // built-in font's actual N glyph, which can have a positive bearing.
  const definition=structuredClone(manifest);definition.atlases[0].glyphs.N[4]=-1;
  const text=await renderer(definition),target=canvas();
  const result=text.paint(target,'N',{fontSize:19});
  assert.equal(result.offsetX,-2);
  for(const draw of target.calls){
    assert.ok(draw[5]>=0,'left ink is not clipped');
    assert.ok(draw[5]+draw[7]<=target.width,'right ink is not clipped');
  }
  assert.equal(target.calls[0][5]+result.offsetX,-2);
  assert.equal(target.calls[1][5]+result.offsetX,0);
  assert.equal(target.calls[2][5]+result.offsetX,-1);
});

test('short MNU rectangles align their baseline without clipping the font or shadow',async()=>{
  const text=await renderer(),target=canvas();
  const result=text.paint(target,'999',{fontSize:23,boxHeight:14,lineHeight:24,verticalAlign:'center'});
  assert.equal(target.calls.at(-1)[6]+result.offsetY,-5+text.glyph('9',23).offset_y);
  for(const draw of target.calls){assert.ok(draw[6]>=0);assert.ok(draw[6]+draw[8]<=target.height);}
  assert.ok(result.offsetY<-1);
});

test('a character wider than a source text rectangle retains its full ink',async()=>{
  const text=await renderer(),target=canvas();
  text.paint(target,'火',{fontSize:19,maxWidth:7,advanceOverride:20});
  for(const draw of target.calls)assert.ok(draw[5]+draw[7]<=target.width);
  assert.ok(target.width>9);
});

test('MNU Chinese wrapping uses declared size while preserving glyph height',async()=>{
  const text=await renderer(),target=canvas();
  const result=text.paint(target,'火之谷',{fontSize:19,maxWidth:40,lineHeight:20,advanceOverride:20,shadow:null});
  assert.equal(result.lineCount,2);
  assert.equal(target.calls[1][5]-target.calls[0][5],20+text.glyph('之',19).offset_x-text.glyph('火',19).offset_x);
  assert.equal(target.calls[2][6]-text.glyph('谷',19).offset_y,target.calls[0][6]-text.glyph('火',19).offset_y+20);
});

test('the atlas covers all original combination names and connected operation labels',async()=>{
  const text=await renderer();
  const source=JSON.parse(fs.readFileSync(new URL('../web/data/operation_techniques.json',import.meta.url),'utf8'));
  for(const char of [...source.name_charset.characters,...'决定删除测试关闭记忆，请先选择技巧。'])assert.ok(text.glyph(char,19));
});

test('MNU numeric centering uses GetCharWidthA while retaining TextOut character extra',async()=>{
  const text=await renderer(),glyph=text.glyph('9',23),target=canvas();
  const nativeWidth=glyph.charWidth*3;
  assert.equal(text.measure('999',23,{layout:'mnu',lineHeight:24}),nativeWidth);
  assert.equal(text.measure('999',23),glyph.advance*3);
  const result=text.paint(target,'999',{fontSize:23,layout:'mnu',lineHeight:24,maxWidth:60,align:'center',shadow:null});
  assert.equal(target.calls[0][5]+result.offsetX,Math.floor((60-nativeWidth)/2)+glyph.offset_x);
  assert.equal(target.calls[1][5]-target.calls[0][5],glyph.advance);
});

test('MNU ASCII groups wrap together and leave the native group gap before Chinese',async()=>{
  const text=await renderer(), glyph=char=>text.glyph(char,19);
  const target=canvas(),result=text.paint(target,'HP 火',{fontSize:19,layout:'mnu',advanceOverride:20,lineHeight:20,maxWidth:34,shadow:null});
  assert.equal(result.lineCount,2);
  assert.equal(target.calls[0][6]-glyph('H').offset_y,target.calls[1][6]-glyph('P').offset_y);
  assert.equal(target.calls[2][6]-glyph('火').offset_y,target.calls[0][6]-glyph('H').offset_y+20);
  assert.equal(text.measure('HP 火',19,{layout:'mnu',advanceOverride:20}),glyph('H').charWidth+glyph('P').charWidth+12+20);
});

test('direct skill rectangle layout keeps its full requested font height and 19px Chinese step',async()=>{
  const text=await renderer(),glyph=char=>text.glyph(char,19),target=canvas();
  const result=text.paint(target,'炎浴．暖心之炎',{fontSize:19,layout:'mnu',advanceOverride:19,lineHeight:19,maxWidth:250,boxHeight:30,verticalAlign:'center',shadow:null});
  assert.equal(target.calls[0][6]+result.offsetY,5+glyph('炎').offset_y);
  assert.equal(target.calls[1][5]-glyph('浴').offset_x,target.calls[0][5]-glyph('炎').offset_x+19);
  assert.equal(text.measure('炎浴．暖心之炎',19,{layout:'mnu',advanceOverride:19}),7*19);
});
