const owners=new WeakMap(),listeners=new Set(),uploadedSizes=new WeakMap(),cpuReleased=new WeakSet();
export function ownBitmap(bitmap,pool,index){owners.set(bitmap,{pool,index});}
export function bitmapOwner(bitmap){return bitmap?owners.get(bitmap)??null:null;}
export function bitmapResident(bitmap){const owner=owners.get(bitmap);return owner?owner.pool.pages.get(owner.index)?.bitmap===bitmap:null;}
export function markBitmapUploaded(bitmap,width,height){
  if(bitmap&&Number.isFinite(width)&&Number.isFinite(height)&&width>0&&height>0)uploadedSizes.set(bitmap,{width,height});
}
export function bitmapSize(bitmap){
  if(!bitmap)return {width:0,height:0};
  const saved=uploadedSizes.get(bitmap);
  return saved??{width:bitmap.width??0,height:bitmap.height??0};
}
export function isBitmapCpuReleased(bitmap){return Boolean(bitmap&&cpuReleased.has(bitmap));}
export function releaseBitmapCpu(bitmap){
  if(!bitmap||cpuReleased.has(bitmap)||typeof bitmap.close!=='function'||!uploadedSizes.has(bitmap))return false;
  cpuReleased.add(bitmap);
  bitmap.close();
  return true;
}
export function onBitmapEvicted(listener){listeners.add(listener);return ()=>listeners.delete(listener);}
export function evictBitmap(bitmap){
  let references=1;
  const release=()=>{if(--references===0&&!cpuReleased.has(bitmap)){cpuReleased.add(bitmap);bitmap.close?.();}};
  const retain=()=>{references++;return release;};
  for(const listener of listeners)listener(bitmap,retain);
  release();
}
