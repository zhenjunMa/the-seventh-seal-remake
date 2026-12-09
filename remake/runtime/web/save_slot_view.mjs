import {inlineMenuText} from './menu_dom.mjs';

export const SAVE_MENU_FONT_SIZE=14;

const dateFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});

function savedDate(summary){
  const date=typeof summary.saved_at==='string'?new Date(summary.saved_at):null;
  if(!date||!Number.isFinite(date.getTime()))return {text:'—',detail:'保存时间未知'};
  const parts=Object.fromEntries(dateFormat.formatToParts(date).map(({type,value})=>[type,value]));
  const text=`${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  return {text,detail:`${summary.saved_at_source==='file'?'旧存档，使用文件修改时间':'保存时间'}：${text}:${parts.second}（北京时间）`};
}

function span(className){
  const node=document.createElement('span');node.className=className;return node;
}

// Shared row content for the title picker and the communications crystal.
export function renderSaveSlotText(button,{label,summary,error,textRenderer,foreground='#fff'}){
  const style=button.ownerDocument.defaultView.getComputedStyle(button);
  const maxWidth=button.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-2;
  function ink(className,value){
    const fontSize=SAVE_MENU_FONT_SIZE;
    const characters=[...value];
    let visible=value;
    if(maxWidth>0&&textRenderer.measure(visible,fontSize)>maxWidth){
      do{
        characters.pop();
        visible=characters.join('')+'…';
      }while(characters.length&&textRenderer.measure(visible,fontSize)>maxWidth);
    }
    const node=span(className);
    inlineMenuText(node,visible,textRenderer,{fontSize,shadow:'#000',shadowOffsets:[[1,1]],foreground,smooth:true});
    return node;
  }
  if(error||!summary){
    const heading=`${label}　${error?'无法读取':'空白存档'}`;
    button.replaceChildren(ink('save-slot-heading',heading));button.setAttribute('aria-label',heading);return;
  }
  const map=summary.location?.map_name||summary.location?.map_id||'';
  const headingText=`${label}${map?'　'+map:''}`,partyText=(summary.party??[]).map(role=>role.name).join('　');
  const heading=ink('save-slot-heading',headingText);heading.setAttribute('title',headingText);
  const party=ink('save-slot-party',partyText);party.setAttribute('title',partyText);
  const saved=savedDate(summary),seconds=Math.floor((summary.play_time_ms??0)/1000);
  const duration=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(value=>String(value).padStart(2,'0')).join(':');
  const dateText=`保存 ${saved.text}`,elapsedText=`时长 ${duration}`;
  const date=ink('save-slot-date',dateText),elapsed=ink('save-slot-duration',elapsedText);
  date.setAttribute('title',saved.detail);
  button.replaceChildren(heading,...(partyText?[party]:[]),date,elapsed);
  button.setAttribute('aria-label',[headingText,partyText,dateText,elapsedText].filter(Boolean).join('，'));
}
