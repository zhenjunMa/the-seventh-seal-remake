// Load and validate a destination before replacing the current world or scene.
import {validateWorld} from '../world/world.mjs';
export class SceneController {
  constructor({world, prepare, validateEntry, prepareView, commitView, enter = null, captureView = () => null, rollbackView = () => {}, onPhase = () => {},afterCommit=null}) {
    Object.assign(this, {world, prepare, validateEntry, prepareView, commitView, enter, captureView, rollbackView, onPhase,afterCommit});
    this.current = null; this.phase = 'boot'; this.request = 0;
  }
  setPhase(phase) { this.phase = phase; this.onPhase(phase); }
  async loadLocation(location, {restoredWorld = null, reason = 'exit',nativeSortCode,onProgress} = {}) {
    if (!['boot','map'].includes(this.phase)) throw new Error('当前操作尚未完成');
    const request = ++this.request, previous = this.current, checkpoint = this.captureView(), before = this.world.snapshot();
    const checkCurrent = () => {
      if (request !== this.request || this.world.value.revision !== before.revision) throw new Error('场景加载期间世界状态已变化');
    };
    let viewAttempted = false,prepared,resumeExploration = true;
    // Ordinary entry reloads DAT/setup. Only a restored world supplies an
    // actor snapshot; a snapshot never follows the player to another map.
    if(!restoredWorld)delete before.map_npc_state;
    this.setPhase('loading');
    try {
      prepared = await this.prepare(location.map_id,{world:restoredWorld??before,onProgress,
        entry:reason==='exit'&&!restoredWorld?location:undefined});
      checkCurrent();
      if(restoredWorld)location=prepared.objectRuntime?.restoreLocation?.(location)??location;
      this.validateEntry(prepared, location);
      const next = structuredClone(restoredWorld ?? before);
      next.location = {...location};
      if(nativeSortCode!==undefined)next.native_map_sort_code=nativeSortCode;
      if (!restoredWorld) next.revision = (next.revision + 1) >>> 0;
      validateWorld(next, this.world.mapIds);
      if(this.prepareView){await this.prepareView(prepared,next,{isCurrent:()=>request===this.request});checkCurrent();}
      // commitView must be synchronous and must not mutate persistent data.
      viewAttempted = true;
      this.commitView(prepared, location, reason);
      this.current = prepared;
      checkCurrent();
      const entered = this.enter && await this.enter(prepared, next, reason);
      if (entered) {
        checkCurrent();
        resumeExploration = entered.resume_exploration !== false;
        if(resumeExploration){
          this.validateEntry(this.current, next.location);
          this.commitView(this.current, next.location, reason);
        }
      }
      checkCurrent();
      if (!restoredWorld) next.revision = (before.revision + 1) >>> 0;
      this.world.replace(validateWorld(next, this.world.mapIds));
      // A terminal entry commits its world before afterCommit presents the
      // title, without exposing exploration or validating a cinematic pose.
      this.setPhase(resumeExploration ? 'map' : 'event');
    } catch (error) {
      this.current = previous;
      if (viewAttempted) this.rollbackView(checkpoint);
      this.setPhase(previous ? 'map' : 'boot'); throw error;
    }
    // A terminal presentation observes a committed world. Its failure must
    // not roll the scene back while leaving the new world already committed.
    this.afterCommit?.({world:this.world,scene:this.current,reason});return prepared;
  }
  canSave() { return this.phase === 'map' && this.current !== null; }
}
