import {drawImageRegion} from './core/resources/image_regions.mjs';
import {setImageSource} from './core/ui/image_dom.mjs';
import {drawingContext} from './phaser/rendering/recorded_surface.mjs';
// Original Game_Save_01/02/03 pixels and hit rectangles on a 640x480 plane.
import {MANUAL_SAVE_SLOTS} from './core/world/save_slots.mjs';
import {appendSavePreview} from './save_preview_view.mjs';
import {renderSaveSlotText,SAVE_MENU_FONT_SIZE} from './save_slot_view.mjs';
import {inlineMenuText} from './menu_dom.mjs';
export class SaveMenuView {
  static async create(options){const view=new SaveMenuView(options);await Promise.all(options.manifest.menus.flatMap(menu=>menu.images).map(async record=>view.images.set(record.image,await options.image(record.image))));return view;}
  constructor({manifest,root,image,textRenderer,onConfirm,onClose,log=()=>{}}){
    if(manifest?.schema!=='seventh-seal-save-menu'||manifest.slot_count!==20)throw new Error('存档页面来源无效');
    Object.assign(this,{manifest,root,image,textRenderer,onConfirm,onClose,log});
    this.menus=new Map(manifest.menus.map(menu=>[menu.id,menu]));this.images=new Map();
    this.ctx=drawingContext(root.querySelector('canvas'));this.buttons=root.querySelector('.save-menu-buttons');this.message=root.querySelector('.save-menu-message');
    this.ink=[root.ownerDocument.createElement('canvas'),root.ownerDocument.createElement('canvas')];
    this.active=false;this.epoch=0;this.pending=false;this.confirming=false;this.top=0;this.selected=0;
    this.observer=new ResizeObserver(()=>this.resize());this.observer.observe(root);
    root.addEventListener('wheel',event=>{if(this.active){event.preventDefault();if(!this.pending&&!this.loading&&!this.confirming)this.move(event.deltaY<0?-1:1);}},{passive:false});
  }
  resize(){const rect=this.root.getBoundingClientRect();this.root.style.setProperty('--save-menu-scale',String(Math.min(rect.width/640,rect.height/480)));}
  show({mode='save',entries=[],summary={}}={}){this.active=true;this.epoch++;Object.assign(this,{mode,summary,entries,selected:0,top:0,pending:false,confirming:false,loading:true});this.root.hidden=false;this.resize();this.render();this.root.focus({preventScroll:true});}
  hide(){this.active=false;this.epoch++;this.root.hidden=true;this.buttons.replaceChildren();}
  setEntries(entries){
    const slot=this.loading?null:this.row().slot;this.entries=entries;const slots=this.slotIds();
    this.selected=slot===null?0:Math.max(0,slots.indexOf(slot));this.top=Math.min(this.top,Math.max(0,slots.length-3),this.selected);
    if(this.selected>=this.top+3)this.top=this.selected-2;
    this.loading=false;this.render();
  }
  slotIds(){return this.mode==='load'&&this.entries.some(row=>row.slot==='quick'&&row.summary)?['quick',...MANUAL_SAVE_SLOTS]:MANUAL_SAVE_SLOTS;}
  row(index=this.selected){const slot=this.slotIds()[index];return this.entries.find(row=>row.slot===slot)??{slot,summary:null,error:null};}
  select(index){if(this.pending||this.loading||this.confirming)return;this.selected=Math.max(0,Math.min(this.slotIds().length-1,index));if(this.selected<this.top)this.top=this.selected;if(this.selected>=this.top+3)this.top=this.selected-2;this.render();}
  move(delta){this.select(this.selected+delta);}
  key(key,repeat=false){
    if(!this.active)return false;if(this.pending||this.loading)return true;
    if(key==='Escape'){if(!repeat){if(this.confirming){this.confirming=false;this.render();}else this.onClose();}return true;}
    if(this.confirming){
      if(['ArrowUp','ArrowDown'].includes(key)){this.confirmIndex=key==='ArrowDown'?1:0;this.render();}
      else if(!repeat&&key===' '){if(this.confirmIndex===1){this.confirming=false;this.render();}else this.submit();}return true;
    }
    const steps={ArrowUp:-1,ArrowDown:1,PageUp:-3,PageDown:3};
    if(key in steps)this.move(steps[key]);else if(key==='Home')this.select(0);else if(key==='End')this.select(this.slotIds().length-1);else if(!repeat&&key===' ')this.confirm();return true;
  }
  async confirm(){
    if(this.pending||this.loading||this.confirming)return;const row=this.row();
    if(row.error){this.setMessage(`栏位 ${row.slot} 无法读取，请选择其他栏位。`);return;}
    if(this.mode==='load'&&!row.summary){this.setMessage(`栏位 ${row.slot} 为空。`);return;}
    if(this.mode==='save'&&row.summary){this.confirming=true;this.confirmIndex=0;this.render();return;}return this.submit();
  }
  async submit(){
    if(this.pending||this.loading)return;const row=this.row(),epoch=this.epoch;this.confirming=false;this.pending=true;this.render();
    try{await this.onConfirm(row);}catch(error){if(this.active&&epoch===this.epoch){this.setMessage(error.message);this.log({type:'save-menu-failed',slot:row.slot,error:error.message});}}
    finally{if(this.active&&epoch===this.epoch){this.pending=false;this.render(false);}}
  }
  setMessage(text){inlineMenuText(this.message,text,this.textRenderer,{fontSize:SAVE_MENU_FONT_SIZE,maxWidth:515,shadow:'#000',smooth:true});}
  drawImage(path,x=0,y=0){const bitmap=this.images.get(path);if(bitmap)drawImageRegion(this.ctx,bitmap,x,y);}
  overlayImage(path,x=0,y=0){if(this.images.has(path)){const image=document.createElement('img');image.alt='';setImageSource(image,path);Object.assign(image.style,{left:x+'px',top:y+'px'});this.buttons.append(image);}}
  page(id){this.drawImage(this.menus.get(id).images[0].image);}
  button(label,rect,handler,{className='',text='',disabled=false}={}){
    const button=document.createElement('button');button.type='button';button.className=className;button.setAttribute('aria-label',label);Object.assign(button.style,{left:rect.left+'px',top:rect.top+'px',width:rect.right-rect.left+'px',height:rect.bottom-rect.top+'px'});
    button.textContent=text;button.disabled=this.pending||this.loading||disabled;button.onclick=()=>{if(!this.pending&&!this.loading)handler();};this.buttons.append(button);return button;
  }
  widgetButton(id,name,label,handler,options){return this.button(label,this.menus.get(id).widgets.find(row=>row.name===name).rect,handler,options);}
  render(resetMessage=true){
    if(!this.active)return;this.buttons.replaceChildren();this.ctx.clearRect(0,0,640,480);this.ctx.imageSmoothingEnabled=false;this.page('game_save_02');this.page('game_save_01');
    const menu=this.menus.get('game_save_02'),count=this.slotIds().length;
    for(let visible=0;visible<3&&this.top+visible<count;visible++){
      const index=this.top+visible,row=this.row(index),widget=menu.widgets.find(item=>item.name===String(visible+1).padStart(2,'0'));
      if(index===this.selected)this.drawImage(widget.active_images[0],widget.draw_point_raw.x,widget.draw_point_raw.y);
      const summary=row.summary;
      const button=this.button(`存档栏位 ${row.slot}`,widget.rect,()=>this.select(index),{className:'save-slot',disabled:this.confirming});button.dataset.slot=row.slot;button.setAttribute('aria-current',String(index===this.selected));
      renderSaveSlotText(button,{label:row.slot==='quick'?'快速存档':row.slot,summary,error:row.error,
        textRenderer:this.textRenderer,foreground:index===this.selected?'#ffff60':'#fff'});
      appendSavePreview(this.buttons,summary,26,82+visible*105);
    }
    this.widgetButton('game_save_02','UP','向上翻动存档栏位',()=>this.move(-3),{disabled:this.confirming||this.selected===0});this.widgetButton('game_save_02','DN','向下翻动存档栏位',()=>this.move(3),{disabled:this.confirming||this.selected===count-1});
    this.widgetButton('game_save_01','OK',this.mode==='save'?'保存所选栏位':'读取所选栏位',()=>this.confirm(),{disabled:this.confirming});this.widgetButton('game_save_01','EXIT','离开存档页面',()=>this.onClose(),{disabled:this.confirming});
    [this.summary.name??'',String(this.summary.money??0)].forEach((value,index)=>{
      const canvas=this.ink[index];
      const bounds=this.textRenderer.paint(canvas,value,{fontSize:SAVE_MENU_FONT_SIZE,shadow:null,embedded:true,smooth:true});
      drawImageRegion(this.ctx,canvas,(index?523:522)+bounds.offsetX,(index?406:355)+bounds.offsetY);
    });
    if(this.mode==='load'){const background=this.images.get(menu.images[0].image);if(background)drawImageRegion(this.ctx,background,151,3,43,30,43,3,43,30);}
    if(this.confirming){this.overlayImage(this.menus.get('game_save_03').images[0].image);const selected=this.menus.get('game_save_03').widgets.find(row=>row.name===(this.confirmIndex===1?'CANCEL':'OK'));this.overlayImage(selected.active_images[0],selected.draw_point_raw.x,selected.draw_point_raw.y);this.widgetButton('game_save_03','OK',`覆盖存档 ${this.row().slot}`,()=>this.submit());this.widgetButton('game_save_03','CANCEL','取消覆盖存档',()=>{this.confirming=false;this.render();});}
    if(resetMessage)this.setMessage(this.loading?'正在读取存档栏位…':this.pending?'正在存取进度…':this.confirming?`覆盖栏位 ${this.row().slot} 的现有存档？`:`${this.mode==='save'?'保存':'读取'}${this.row().slot==='quick'?'快速存档':`栏位 ${this.row().slot}`}　方向键选择，空格确认，Esc返回（${this.selected+1}/${count}）`);
    this.root.dataset.mode=this.mode;this.root.dataset.slot=this.row().slot;this.root.dataset.state=this.pending?'pending':this.confirming?'overwrite':'list';
  }
}
