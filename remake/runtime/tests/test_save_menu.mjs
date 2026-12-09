import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {SaveMenuView} from '../web/save_menu_view.mjs';
import {MANUAL_SAVE_SLOTS} from '../web/core/world/save_slots.mjs';

const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGgAAABMCAIAAAAOQ2XWAAAAuUlEQVR4nO3SMREAIAADMUASclCCfDTwc7J3+evc5w7+rbBBuM7jIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhIuEi4SLhRvMAV4QBnCTMUicAAAAASUVORK5CYII=';

const manifest=JSON.parse(readFileSync(new URL('../web/data/save_menu.json',import.meta.url)));
const emptyEntries=()=>[...MANUAL_SAVE_SLOTS,'quick'].map(slot=>({slot,summary:null,error:null}));
const summary=(slot='00')=>({sha256:`saved-${slot}`,saved_at:'2026-10-23T00:00:00Z',party:[{name:'英格妮'}],location:{map_id:'M70010',map_name:'白木森林'}});
const deferred=()=>{let resolve;return {promise:new Promise(done=>resolve=done),resolve:()=>resolve()};};

async function setup({onConfirm=async()=>{}}={}){
  const draws=[],logs=[],styles=new Map(),listeners=new Map();
  const buttons={children:[],replaceChildren(){this.children=[];},append(button){this.children.push(button);}};
  const ctx={clearRect(){},drawImage:(...args)=>draws.push(args)};
  const document={defaultView:{getComputedStyle:()=>({paddingLeft:'145px',paddingRight:'8px'})},createElement:tag=>{
    let text='';const node={tagName:tag.toUpperCase(),style:{},dataset:{},attributes:{},children:[],append(...children){this.children.push(...children);},replaceChildren(...children){text='';this.children=children;},setAttribute(name,value){this.attributes[name]=value;}};
    node.ownerDocument=document;
    Object.defineProperties(node,{
      firstElementChild:{get(){return this.children[0];}},
      clientWidth:{get(){return parseInt(this.style.width,10)||0;}},
    });
    Object.defineProperty(node,'textContent',{get(){return text+this.children.map(child=>child.textContent??'').join('');},set(value){text=value;this.children=[];}});return node;
  }};
  const message=document.createElement('p');
  const root={hidden:true,ownerDocument:document,dataset:{},style:{setProperty:(name,value)=>styles.set(name,value)},querySelector:selector=>selector==='canvas'?{getContext:()=>ctx}:selector==='.save-menu-buttons'?buttons:message,
    getBoundingClientRect:()=>({width:960,height:720}),focus(){this.focused=true;},addEventListener:(name,handler)=>listeners.set(name,handler)};
  const textRenderer={measure:(text,size)=>[...text].length*size,paint:()=>({offsetX:0,offsetY:0})};
  globalThis.ResizeObserver=class{observe(){}};
  globalThis.document=document;
  let closes=0;
  const view=await SaveMenuView.create({manifest,root,textRenderer,image:async path=>Object.freeze({path,width:640,height:480}),onConfirm,onClose(){closes++;view.hide();},log:event=>logs.push(event)});
  return {view,root,buttons,message,draws,logs,styles,listeners,get closes(){return closes;}};
}
const slotButtons=buttons=>buttons.children.filter(button=>button.className==='save-slot');
const button=(buttons,label)=>buttons.children.find(button=>button.attributes['aria-label']===label);

test('opening the source save page writes nothing and saving empty slot 01 submits exactly that row',async()=>{
  const writes=[],entries=emptyEntries(),{view,root,buttons,styles}=await setup({onConfirm:row=>writes.push(row)});
  entries[0].summary={...summary(),thumbnail:png};entries[2].summary=summary('02');
  entries[2].summary.location.map_name='';
  view.show({mode:'save',summary:{name:'英格妮',money:120}});
  assert.equal(root.hidden,false);assert.equal(root.focused,true);assert.equal(styles.get('--save-menu-scale'),'1.5');assert.deepEqual(writes,[]);
  assert.equal(view.loading,true);await view.confirm();assert.deepEqual(writes,[]);
  view.setEntries(entries);assert.equal(slotButtons(buttons).length,3);
  assert.match(slotButtons(buttons)[0].textContent,/白木森林/);assert.doesNotMatch(slotButtons(buttons)[0].textContent,/M70010/);
  assert.match(slotButtons(buttons)[2].textContent,/M70010/);
  const previews=buttons.children.filter(node=>node.tagName==='IMG'),preview=previews[0];
  assert.equal(preview.tagName,'IMG');assert.equal(preview.src,png);assert.equal(preview.decoding,'sync');
  assert.deepEqual([preview.style.left,preview.style.top,preview.width,preview.height],['26px','82px',104,76]);
  assert.equal(previews.length,1);
  view.select(1);await view.confirm();
  assert.deepEqual(writes,[entries[1]]);assert.equal(root.dataset.slot,'01');assert.equal(view.active,true);assert.equal(view.pending,false);
});

test('slot labels distinguish the save date from play duration beyond24hours',async()=>{
  const {view,buttons}=await setup(),entries=emptyEntries();entries[0].summary={...summary(),play_time_ms:(12243*3600+40*60+32)*1000};
  view.show();view.setEntries(entries);
  assert.match(slotButtons(buttons)[0].textContent,/时长 12243:40:32/);assert.match(slotButtons(buttons)[0].textContent,/保存 2026-10-23 08:00/);
});

test('occupied slot 00 requires overwrite confirmation, cancellation writes nothing and acceptance submits once',async()=>{
  const writes=[],entries=emptyEntries();entries[0].summary=summary();
  const {view,root,buttons}=await setup({onConfirm:row=>writes.push(row)});view.show();view.setEntries(entries);
  await view.confirm();assert.equal(view.confirming,true);assert.equal(root.dataset.state,'overwrite');assert.deepEqual(writes,[]);
  button(buttons,'取消覆盖存档').onclick();assert.equal(view.confirming,false);assert.equal(root.dataset.state,'list');assert.deepEqual(writes,[]);
  await view.confirm();assert.equal(view.confirming,true);await view.submit();
  assert.deepEqual(writes,[entries[0]]);assert.equal(writes[0].summary,entries[0].summary);assert.equal(view.pending,false);
});

test('overwrite keyboard selection can choose cancel with Down and Space without writing',async()=>{
  const writes=[],entries=emptyEntries();entries[0].summary=summary();const {view}=await setup({onConfirm:row=>writes.push(row)});
  view.show();view.setEntries(entries);await view.confirm();view.key('ArrowDown');view.key(' ');
  assert.equal(view.confirming,false);assert.equal(view.active,true);assert.deepEqual(writes,[]);
});

test('pending writes ignore repeated confirm, submit, keys, stale buttons and close attempts',async()=>{
  const gate=deferred(),writes=[];const {view,buttons}=await setup({onConfirm:async row=>{writes.push(row);await gate.promise;}});
  view.show();view.setEntries(emptyEntries());
  const staleSave=button(buttons,'保存所选栏位');const pending=view.confirm();
  assert.equal(view.pending,true);assert.equal(writes.length,1);
  await view.confirm();await view.submit();view.key(' ');view.key(' ',true);view.key('ArrowDown');view.key('Escape');staleSave.onclick();
  assert.equal(writes.length,1);assert.equal(view.selected,0);assert.equal(view.active,true);assert.ok(buttons.children.every(button=>button.disabled));
  gate.resolve();await pending;assert.equal(view.pending,false);assert.equal(view.active,true);
});

test('a failed write leaves the same page and selection available for retry with the error visible',async()=>{
  let writes=0;const {view,root,message,logs}=await setup({onConfirm:async()=>{writes++;throw new Error('磁盘空间不足');}});
  view.show();view.setEntries(emptyEntries());view.select(2);await view.confirm();
  assert.equal(writes,1);assert.equal(view.active,true);assert.equal(root.hidden,false);assert.equal(view.pending,false);assert.equal(view.selected,2);assert.match(message.textContent,/磁盘空间不足/);
  assert.deepEqual(logs,[{type:'save-menu-failed',slot:'02',error:'磁盘空间不足'}]);await view.confirm();assert.equal(writes,2);
});

test('End reaches slot 19 in the three native row rectangles and navigation never exposes a quick-save row',async()=>{
  const {view,buttons}=await setup(),entries=emptyEntries();entries.at(-1).summary=summary('quick');view.show();view.setEntries(entries);view.key('End');
  assert.equal(view.selected,19);assert.equal(view.top,17);assert.deepEqual(slotButtons(buttons).map(row=>row.dataset.slot),['17','18','19']);
  assert.deepEqual(slotButtons(buttons).map(row=>[row.style.left,row.style.top,row.style.width,row.style.height]),[['12px','68px','456px','100px'],['12px','173px','456px','100px'],['12px','278px','456px','100px']]);
  assert.equal(slotButtons(buttons)[2].attributes['aria-current'],'true');view.key('ArrowDown');assert.equal(view.selected,19);
  view.key('Home');assert.equal(view.selected,0);assert.equal(view.top,0);view.key('PageDown');assert.equal(view.selected,3);assert.equal(view.top,1);view.key('PageUp');assert.equal(view.selected,0);assert.equal(view.top,0);
});

test('load ignores empty or damaged slots, loads an occupied slot directly and Esc closes without reading',async()=>{
  const loads=[],entries=emptyEntries();entries[1].summary=summary('01');entries[2].error='存档文件损坏';
  const context=await setup({onConfirm:row=>loads.push(row)}),{view,message}=context;
  view.show({mode:'load'});view.setEntries(entries);await view.confirm();assert.deepEqual(loads,[]);assert.match(message.textContent,/栏位 00 为空/);
  view.select(2);await view.confirm();assert.deepEqual(loads,[]);assert.match(message.textContent,/栏位 02 无法读取/);
  view.select(1);await view.confirm();assert.deepEqual(loads,[entries[1]]);assert.equal(view.confirming,false);
  view.key('Escape');assert.equal(context.closes,1);assert.equal(view.active,false);assert.equal(context.root.hidden,true);assert.equal(loads.length,1);
  entries.at(-1).summary=summary('quick');
  view.show({mode:'load'});view.setEntries(entries);
  assert.equal(view.row().slot,'quick');assert.deepEqual(slotButtons(context.buttons).map(row=>row.dataset.slot),['quick','00','01']);
  assert.match(slotButtons(context.buttons)[0].textContent,/快速存档/);assert.match(message.textContent,/1\/21/);
  await view.confirm();assert.equal(loads.at(-1).slot,'quick');
  view.key('End');assert.equal(view.row().slot,'19');assert.equal(view.selected,20);view.key('Home');assert.equal(view.row().slot,'quick');
  entries.at(-1).summary=null;view.setEntries(entries);assert.equal(view.row().slot,'00');assert.match(message.textContent,/1\/20/);
});

test('Escape cancels overwrite first and then closes, while loading and held confirmation cannot submit',async()=>{
  const writes=[],entries=emptyEntries();entries[0].summary=summary();const context=await setup({onConfirm:row=>writes.push(row)}),{view}=context;
  view.show();view.key(' ');view.key('Escape');assert.equal(view.active,true);assert.deepEqual(writes,[]);
  view.setEntries(entries);view.key(' ',true);assert.equal(view.confirming,false);await view.confirm();view.key('Escape');assert.equal(view.confirming,false);assert.equal(context.closes,0);
  view.key('Escape',true);assert.equal(context.closes,0);view.key('Escape');assert.equal(context.closes,1);assert.deepEqual(writes,[]);
});
