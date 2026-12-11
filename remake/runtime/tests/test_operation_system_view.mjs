import test from 'node:test';
import assert from 'node:assert/strict';
import {OperationSystemView} from '../web/operation_system_view.mjs';

function keyboard(){
  const view=Object.create(OperationSystemView.prototype),changes=[],confirmed=[];
  view.index=0;view.channels=['master','music','effects'];
  view.state={battleCursor:'memory',channels:Object.fromEntries(view.channels.map(k=>[k,{volume:1,muted:false}]))};
  view.rows=Array.from({length:4},(_,index)=>({focus(){view.index=index;},click(){confirmed.push(index);}}));
  view.onSetting=(kind,channel,value)=>{changes.push({kind,channel,value});if(kind==='cursor')view.state.battleCursor=value;else view.state.channels[channel][kind]=value;};
  return {view,changes,confirmed};
}

test('native cursor row uses arrows, confirmation preserves the preference, and row navigation wraps',()=>{
  const {view,changes,confirmed}=keyboard();
  view.key('ArrowUp');assert.equal(view.index,3);
  assert.equal(view.key(' ',false),true);
  assert.deepEqual(changes,[]);assert.deepEqual(confirmed,[]);assert.equal(view.state.battleCursor,'memory');
  view.key('ArrowLeft');assert.equal(view.state.battleCursor,'initial');
  view.key('ArrowRight');assert.equal(view.state.battleCursor,'memory');
  view.key('ArrowDown');assert.equal(view.index,0);view.key(' ',true);view.key(' ',false);
  assert.deepEqual(confirmed,[0]);
});

test('native volume arrows move four ticks and clamp at both boundaries',()=>{
  const {view}=keyboard();view.key('ArrowRight');assert.equal(view.state.channels.master.volume,1);
  view.key('ArrowLeft');assert.equal(view.state.channels.master.volume,60/64);
  for(let n=0;n<17;n++)view.key('ArrowLeft');assert.equal(view.state.channels.master.volume,0);
  view.key('ArrowRight');assert.equal(view.state.channels.master.volume,4/64);
});

test('row focus cursor only appears in content mode and navFocus overrides committed tab highlight',()=>{
  const view=Object.create(OperationSystemView.prototype),activeTabs=[];
  view.index=0;view.navIndex=0;view.navFocus=false;view.rowFocus=false;view.committed=false;
  view.channels=['master','music','effects'];
  view.state={battleCursor:'memory',channels:Object.fromEntries(view.channels.map(k=>[k,{volume:1,muted:false}]))};
  view.tabs=[{id:'SET'},{id:'EXIT'}];
  view.menus=new Map([['game005_2',{widgets:[{name:'01',active_images:['a.png'],draw_point_raw:{x:0,y:0}}]}]]);
  view.focusImage={hidden:false,style:{},getAttribute(){return '';},setAttribute(){}};
  view.bars=Array.from({length:3},()=>({setAttribute(){},querySelector:()=>({style:{}})}));
  view.mutes=Array.from({length:3},()=>({button:{setAttribute(){}}}));
  view.cursorButtons=Array.from({length:2},()=>({button:{setAttribute(){}}}));
  view.overlay=(target,active)=>{if(view.tabs.includes(target))activeTabs[view.tabs.indexOf(target)]=active;};

  // main mode: neither header tab nor row cursor is shown
  view.paint();
  assert.deepEqual(activeTabs,[false,false]);
  assert.equal(view.focusImage.hidden,true);

  // sub mode on 游戏设定: only 游戏设定 is highlighted, row cursor stays hidden
  view.navFocus=true;view.navIndex=0;view.paint();
  assert.deepEqual(activeTabs,[true,false]);
  assert.equal(view.focusImage.hidden,true);

  // content mode: 游戏设定 stays highlighted and row cursor appears
  view.navFocus=false;view.rowFocus=true;view.committed=true;view.paint();
  assert.deepEqual(activeTabs,[true,false]);
  assert.equal(view.focusImage.hidden,false);

  // back to sub mode and move to 离开游戏: 游戏设定 does not stay stuck highlighted
  view.navFocus=true;view.rowFocus=false;view.navIndex=1;view.paint();
  assert.deepEqual(activeTabs,[false,true]);
  assert.equal(view.focusImage.hidden,true);

  // back to main mode: neither tab nor row cursor is shown
  view.navFocus=false;view.committed=false;view.paint();
  assert.deepEqual(activeTabs,[false,false]);
  assert.equal(view.focusImage.hidden,true);
});
