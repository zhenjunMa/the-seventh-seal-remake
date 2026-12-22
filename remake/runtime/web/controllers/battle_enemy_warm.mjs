const MiB=1024*1024;
export const scriptedEnemyBudget=1024*MiB;
export const fieldEnemyBudget=384*MiB;
export const partyWheelBudget=512*MiB;
const bytes=page=>page.width*page.height*4;

// Keeps atlas pages in the shared pool while the owning fight or encounter
// area is active. One bitmap and one GPU texture serve every borrower.
export function createEnemyWarm({pool,label,budget,upload,batchSize,reserveEntry=false,reserveHeadroom=fieldEnemyBudget,onReady,onError}){
  const scope=pool.createScope(label),controller=new AbortController(),signal=controller.signal;
  const retained=new Map(),paths=new Set(),loading=new Set(),bitmapSet=new Set();
  let retainedBytes=0;

  function syncBitmaps(){
    bitmapSet.clear();
    for(const index of retained.keys()){
      const bmp=pool.pages.get(index)?.bitmap;
      if(bmp)bitmapSet.add(bmp);
    }
  }

  function remove(index){
    retainedBytes-=retained.get(index);
    retained.delete(index);
    const bmp=pool.pages.get(index)?.bitmap;
    if(bmp)bitmapSet.delete(bmp);
  }

  function hold(index,size){
    if(retained.has(index))remove(index);
    retained.set(index,size);retainedBytes+=size;
    const bmp=pool.pages.get(index)?.bitmap;
    if(bmp)bitmapSet.add(bmp);
  }

  return {
    async prepare(input){
      try{
        const {base,commands}=await input;
        signal.throwIfAborted();
        const descriptors=await pool.pageDescriptors([...base,...commands.flatMap(command=>command.paths)]);
        signal.throwIfAborted();
        const basePages=new Map();
        for(const path of base)for(const page of descriptors.get(path))basePages.set(...page);
        const limit=Math.min(budget,Math.max(0,pool.budgetBytes-reserveHeadroom-
          [...basePages.values()].reduce((sum,page)=>sum+bytes(page),0)));
        const cost=(id,size)=>reserveEntry&&basePages.has(id)?0:size;
        const charged=()=>[...retained].reduce((sum,[id,size])=>sum+cost(id,size),0);
        for(const path of descriptors.keys())paths.add(path);
        const planned=new Set();
        for(const {paths:command} of commands){
          const additional=new Map();
          for(const path of command)for(const [id,page] of descriptors.get(path))
            if(!planned.has(id)&&!retained.has(id))additional.set(id,page);
          const extra=[...additional].reduce((sum,[id,page])=>sum+cost(id,bytes(page)),0);
          if(charged()+extra>limit)continue;
          for(const id of additional.keys())planned.add(id);

          const pages=[...additional];
          for(let start=0;start<pages.length;start+=batchSize){
            signal.throwIfAborted();
            const batch=[];
            for(const [id,page] of pages.slice(start,start+batchSize)){
              if(retained.has(id)||charged()+cost(id,bytes(page))>limit)continue;
              hold(id,bytes(page));loading.add(id);batch.push([id,page]);
            }
            if(!batch.length)continue;
            scope.hold(retained.keys());
            const images=new Map();
            try{
              await Promise.all(batch.map(async([id,page])=>{
                try{const bmp=await pool.page(id,page);images.set(id,bmp);if(retained.has(id))bitmapSet.add(bmp);}
                catch(error){
                  if(signal.aborted)return;
                  if(retained.has(id))remove(id);
                  scope.hold(retained.keys());onError(error);
                }
              }));
              signal.throwIfAborted();
              await upload(images,signal);
            }finally{
              for(const [id] of batch)loading.delete(id);
            }
          }
        }
        onReady({pages:retained.size,decoded_bytes:retainedBytes});
      }catch(error){if(!signal.aborted)onError(error);}
    },
    image(path){return paths.has(path)?pool.residentImage(path):null;},
    remember(images){
      if(signal.aborted)return;
      for(const [path,image] of images){
        if(image.pool!==pool)continue;
        paths.add(path);
        for(const [, , , , index] of image.regions){
          const size=pool.pages.get(index)?.bytes;
          if(size===undefined||size>budget)continue;
          hold(index,size);
        }
      }
      for(const id of retained.keys()){
        if(retainedBytes<=budget)break;
        if(!loading.has(id))remove(id);
      }
      scope.hold(retained.keys());
    },
    bitmaps(){syncBitmaps();return new Set(bitmapSet);},
    hasBitmap(bitmap){return Boolean(bitmap&&bitmapSet.has(bitmap));},
    release({evict=true}={}){controller.abort();bitmapSet.clear();scope.release({evict});},
  };
}
