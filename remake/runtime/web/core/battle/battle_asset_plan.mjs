// Runtime dependencies are independent of atlas packing and combat eligibility.
// Exporters keep the full inventory; live battles prepare base poses first.
export function effectReferences(value, result = new Set()) {
  if (Array.isArray(value)) value.forEach(row => effectReferences(row, result));
  else if (value && typeof value === 'object' && !value.missing_source_file) {
    for (const key of ['asset_id', 'effect_asset_id', 'effect_id', 'carrier_asset_id']) {
      if (typeof value[key] === 'string') result.add(value[key]);
    }
    if (value.command_raw === 4 && /^(?:[a-f0-9]{2}){176}$/i.test(value.raw_hex ?? '')) {
      const bytes = Uint8Array.from(value.raw_hex.match(/../g), byte => parseInt(byte, 16));
      const id = new TextDecoder().decode(bytes.slice(0x4e, 0x62)).split('\0')[0].replace(/\.dgp$/i, '');
      if (id) result.add(id);
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'deferred_effects' && child && typeof child === 'object') effectReferences(child, result);
    }
  }
  return result;
}

const canonical = path => '/' + path.replace(/^\/+/, '');

export class BattleAssetPlan {
  constructor({meta, itemMeta, lifecycleMeta, descriptors, layers, pairs, actors, skills, inventory}) {
    Object.assign(this, {meta, itemMeta, lifecycleMeta, skills});
    this.descriptors = new Map(descriptors.map(asset => [asset.path, asset]));
    this.actors = new Map(actors.map(actor => [actor.id, actor.resource_id ?? actor.id]));
    this.roles = new Map(meta.roles.map(role => [role.id, role]));
    this.effects = new Map();
    for (const effect of meta.effects) if (!this.effects.has(effect.id)) this.effects.set(effect.id, effect);
    this.pairs = pairs ?? new Map(layers.flatMap(bank => bank.frames.map(pair => [`${bank.role_id}:${pair.source_frame}`, pair])));
    this.itemIds = new Set(inventory.filter(item => item.quantity > 0).map(item => String(item.id)));
    const activeStatusIds = new Set();
    const startingStatusIds = new Set();
    const recordStartingStatus = (id, mode = 0) => {
      if (Number.isInteger(id) && id > 0 && mode !== 6) {
        activeStatusIds.add(id);
        startingStatusIds.add(id);
      }
    };
    for (const actor of actors ?? []) {
      for (const effect of actor.native_status_effects ?? []) {
        recordStartingStatus(effect?.id_raw, effect?.mode_raw);
      }
      for (const passive of actor.equipment_passives ?? []) {
        recordStartingStatus(passive?.effect_id_raw, passive?.mode_raw);
      }
      for (const slot of actor.native_status_slots ?? []) {
        const raw = slot?.raw_hex;
        if (typeof raw !== 'string' || raw.length < 24 || raw.slice(2, 4) === '00') continue;
        recordStartingStatus(parseInt(raw.slice(2, 4), 16), parseInt(raw.slice(22, 24), 16));
      }
    }
    const statusSkills = Object.values(skills ?? {});
    for (const skill of statusSkills) {
      if (Number.isInteger(skill?.effect_id_raw) && skill.effect_id_raw > 0) activeStatusIds.add(skill.effect_id_raw);
      const hex = skill?.fixed_raw_hex;
      if (typeof hex !== 'string' || hex.length !== 0x41d * 2) continue;
      for (const offset of [0x16c, 0x232]) {
        const id = parseInt(hex.slice(offset * 2, offset * 2 + 2), 16);
        if (id > 0) activeStatusIds.add(id);
      }
    }
    const filterStatuses = statusSkills.length > 0;
    this.base = new Set();
    this.opening = new Set();
    this.deferredReactions = new Set();
    this.startingStatuses = new Set();
    this.deferredStatuses = new Set();
    for (const asset of descriptors) {
      if (!asset.owners.includes('shared')) continue;
      const statusMatch = asset.path.match(/^\/assets\/battle_status\/(\d{3})\//);
      if (statusMatch) {
        const statusId = Number(statusMatch[1]);
        if (startingStatusIds.has(statusId)) this.startingStatuses.add(asset.path);
        if (!filterStatuses || activeStatusIds.has(statusId)) this.deferredStatuses.add(asset.path);
      } else if (/^\/assets\/battle_ui\/fight_(?:var_textb?|miss_text)\//.test(asset.path)) {
        this.base.add(asset.path);
        this.deferredReactions.add(asset.path);
      } else {
        this.base.add(asset.path);
        this.opening.add(asset.path);
      }
    }
    this.deferredResponses = new Set();
    this.deferredDeaths = new Set();
    this.entryRegionFilters = new Map();
    this.openingRegionFilters = new Map();
    this.openingShadowFrames = new Map();
    for (const id of new Set(this.actors.values())) {
      const role = this.roles.get(id);
      if (!role) throw new Error(`战斗资源计划缺少角色：${id}`);
      const giantShadow = role.frame_width >= 1000 && role.shadow;
      if (role.shadow) {
        this.base.add(role.shadow.sheet);
        this.opening.add(role.shadow.sheet);
        this.deferredResponses.add(role.shadow.sheet);
      }
      const openingFrames = giantShadow ? new Set() : null;
      const stage0Frames = new Set();
      const recordFrames = (skill, targetSet = openingFrames) => {
        if (!targetSet) return;
        for (const segment of skill?.segments ?? []) {
          const action = role.actions.find(row => row.index === segment.action_index);
          if (!action) continue;
          for (const frame of segment.frames ?? []) targetSet.add(action.first_frame + frame);
        }
      };
      const addSourceFrame = (actionIndex, frame, targetPaths, targetFrames = null, filterSheet = false) => {
        const action = role.actions.find(row => row.index === actionIndex);
        if (!action) return;
        const pair = this.pairs.get(`${role.id}:${action.first_frame + frame}`);
        if (pair) {
          targetPaths.add(canonical(pair.main.path));
          if (pair.intrinsic.active) targetPaths.add(canonical(pair.intrinsic.path));
        } else {
          targetPaths.add(action.sheet);
          if (filterSheet && action.frame_count > 1) {
            const key = canonical(action.sheet);
            let set = openingActionFrames.get(key);
            if (!set) { set = new Set(); openingActionFrames.set(key, set); }
            set.add(frame);
          }
        }
        targetFrames?.add(action.first_frame + frame);
      };
      const openingActionFrames = new Map();
      const idleSegments = role.idle_sequence?.segments ?? [role.idle, role.reaction];
      const idleSkill = {segments: idleSegments};
      const reactionSkill = {segments: [role.reaction]};
      this.sequence(role, idleSkill, this.base);
      this.sequence(role, reactionSkill, this.deferredReactions);
      recordFrames(idleSkill);
      for (const skill of role.response_skills ?? []) {
        const target = skill.skill_id_raw === 12 ? this.deferredDeaths
          : skill.skill_id_raw === 1 ? this.deferredReactions : this.deferredResponses;
        this.sequence(role, skill, target);
      }
      const lifecycle = lifecycleMeta?.roles.find(row => row.id === id);
      const entrySkills = (lifecycle?.skills ?? []).filter(
        skill => skill.source_skill?.battle_handler !== 'native-revival' && skill.skill_id_raw === 11
      );
      const hasKoActor = (actors ?? []).some(a => (a.resource_id ?? a.id) === id && (a.alive === false || a.hp?.current === 0));
      let allEntriesHaveSprites = Boolean(lifecycleMeta && entrySkills.length && !hasKoActor);
      for (const skill of lifecycle?.skills ?? []) {
        if (skill.source_skill?.battle_handler === 'native-revival') continue;
        const idRaw = skill.skill_id_raw;
        if (idRaw === 11) {
          this.sequence(role, skill, this.base);
          recordFrames(skill);
          const timeline = skill.timeline ?? [];
          const firstSpriteIdx = timeline.findIndex(step => step.kind === 'sprite');
          const firstCmd7Idx = timeline.findIndex(step => step.command_raw === 7);
          const firstSprite = firstSpriteIdx >= 0 ? timeline[firstSpriteIdx] : null;
          if (firstSprite) {
            addSourceFrame(firstSprite.action_index, firstSprite.action_frame, this.opening, stage0Frames, true);
            // If native appearance (cmd7) executes before the first entry sprite
            // (e.g. role 002 Kai), _appearanceBounds falls back to role.idle frame 0.
            if (firstCmd7Idx >= 0 && firstCmd7Idx < firstSpriteIdx) allEntriesHaveSprites = false;
          } else if (skill.segments?.[0]?.frames?.length) {
            addSourceFrame(skill.segments[0].action_index, skill.segments[0].frames[0], this.opening, stage0Frames, true);
          } else {
            allEntriesHaveSprites = false;
          }
        } else if (idRaw === 1) {
          this.sequence(role, skill, this.deferredReactions);
        } else if (idRaw === 12 || idRaw === 13 || idRaw === 14) this.sequence(role, skill, this.deferredDeaths);
        else this.sequence(role, skill, this.deferredResponses);
      }
      // Include idle frame 0 in opening when the actor enters via appearance-only
      // command7 (e.g. boss 033), runs command7 before its first sprite (e.g. 002),
      // has no lifecycle entry, or starts KO'd.
      if (!allEntriesHaveSprites) {
        const firstIdleSeg = idleSegments[0];
        if (firstIdleSeg?.frames?.length) {
          addSourceFrame(firstIdleSeg.action_index, firstIdleSeg.frames[0], this.opening, stage0Frames, true);
        }
        if (role.idle?.frames?.length && (role.idle.action_index !== firstIdleSeg?.action_index || role.idle.frames[0] !== firstIdleSeg?.frames?.[0])) {
          addSourceFrame(role.idle.action_index, role.idle.frames[0], this.opening, stage0Frames, true);
        }
      }
      for (const [sheetKey, frames] of openingActionFrames) {
        this.openingRegionFilters.set(sheetKey, this.actionRegionFilter(role, frames));
      }
      if (role.shadow && stage0Frames.size) {
        this.openingShadowFrames.set(id, stage0Frames);
        this.openingRegionFilters.set(canonical(role.shadow.sheet), this.shadowRegionFilter(role.shadow, stage0Frames));
      }
      if (giantShadow && openingFrames.size) {
        this.entryRegionFilters.set(canonical(role.shadow.sheet), this.shadowRegionFilter(role.shadow, openingFrames));
      }
    }
    for (const path of this.opening) {
      if (!this.openingRegionFilters.has(canonical(path))) {
        this.deferredReactions.delete(path);
        this.deferredResponses.delete(path);
      }
      this.deferredDeaths.delete(path);
    }
    for (const path of this.deferredReactions) {
      if (!this.openingRegionFilters.has(canonical(path))) this.deferredResponses.delete(path);
      this.deferredDeaths.delete(path);
    }
    for (const path of this.deferredResponses) this.deferredDeaths.delete(path);
  }

  shadowRegionFilter(shadow, frames) {
    const set = frames instanceof Set ? frames : new Set(frames);
    return ([rx, ry, rw, rh]) => {
      for (const sf of set) {
        const fx = (sf % shadow.columns) * shadow.frame_width, fy = Math.floor(sf / shadow.columns) * shadow.frame_height;
        if (rx < fx + shadow.frame_width && rx + rw > fx && ry < fy + shadow.frame_height && ry + rh > fy) return true;
      }
      return false;
    };
  }

  actionRegionFilter(role, frames) {
    const set = frames instanceof Set ? frames : new Set(frames);
    const fw = role.frame_width;
    return ([rx, , rw]) => {
      for (const frame of set) {
        const fx = frame * fw;
        if (rx < fx + fw && rx + rw > fx) return true;
      }
      return false;
    };
  }

  entryStreamBatches(snapshot) {
    // Build ordered non-blocking batches for Stage 1 streaming right after
    // Stage 0 (opening frame 0) completes. Only the actually selected entry
    // sequence per actor is loaded:
    //   batch 1: appearance-only actors' idle (e.g. boss 033) + early entry frames (1..8) + entry effects
    //   batch 2: remaining entry frames (9..end) so long entries never wait behind giant idle sheets
    //   batch 3: idle_sequence for multi-frame entry actors (e.g. party + boss 034)
    const selectedEntries = new Map();
    for (const event of snapshot?.lifecycle_events ?? []) {
      if (event.kind !== 'entry') continue;
      const roleId = this.actors.get(event.actor_id);
      if (!roleId) continue;
      const lcRole = this.lifecycleMeta?.roles?.find(row => row.id === roleId);
      const skill = lcRole?.skills?.find(row => row.chr_skill_index === event.source_skill_index);
      if (skill) selectedEntries.set(roleId, skill);
    }
    const batch1Paths = new Set(), batch1Frames = new Map();
    const batch2Paths = new Set(), batch2Frames = new Map();
    const batch3Paths = new Set(), batch3Frames = new Map();
    const ensureFrames = (map, roleId) => {
      let set = map.get(roleId);
      if (!set) {
        set = new Set(this.openingShadowFrames.get(roleId) ?? []);
        map.set(roleId, set);
      }
      return set;
    };
    const addStep = (role, actionIndex, frame, paths, frameSet) => {
      const action = role.actions.find(row => row.index === actionIndex);
      if (!action) return;
      this.body(role, actionIndex, frame, paths);
      frameSet.add(action.first_frame + frame);
    };
    for (const roleId of new Set(this.actors.values())) {
      const role = this.roles.get(roleId);
      if (!role) continue;
      const f1 = ensureFrames(batch1Frames, roleId);
      const entrySkill = selectedEntries.get(roleId);
      const entrySprites = (entrySkill?.timeline ?? []).filter(step => step.kind === 'sprite');
      const idleSegments = role.idle_sequence?.segments ?? [role.idle];
      if (!entrySprites.length) {
        // Appearance-only entry (e.g. 033): enters idle immediately after cmd7.
        for (const seg of idleSegments) {
          for (const frame of seg.frames ?? []) addStep(role, seg.action_index, frame, batch1Paths, f1);
        }
        if (entrySkill) this.addEffects(entrySkill, batch1Paths);
      } else {
        // Multi-frame entry: early entry frames first, remaining entry frames second, idle last.
        const split = Math.min(entrySprites.length, 9);
        for (let i = 1; i < split; i++) {
          addStep(role, entrySprites[i].action_index, entrySprites[i].action_frame, batch1Paths, f1);
        }
        this.addEffects(entrySkill, batch1Paths);
        const f2 = new Set(f1);
        for (let i = split; i < entrySprites.length; i++) {
          addStep(role, entrySprites[i].action_index, entrySprites[i].action_frame, batch2Paths, f2);
        }
        batch2Frames.set(roleId, f2);
        const f3 = new Set(f2);
        for (const seg of idleSegments) {
          for (const frame of seg.frames ?? []) addStep(role, seg.action_index, frame, batch3Paths, f3);
        }
        batch3Frames.set(roleId, f3);
      }
    }
    if (this.startingStatuses.size) {
      const target = batch3Paths.size ? batch3Paths : batch1Paths;
      for (const path of this.startingStatuses) target.add(path);
    }
    const emitted = new Set();
    const lastShadowCount = new Map(
      [...this.openingShadowFrames].map(([id, set]) => [id, set.size])
    );
    const buildBatch = (label, paths, framesByRole) => {
      const filtered = new Set();
      for (const p of paths) {
        const key = canonical(p);
        if ((!this.opening.has(p) || this.openingRegionFilters.has(key)) && !emitted.has(key)) {
          filtered.add(p);
          emitted.add(key);
        }
      }
      const regionFilters = new Map();
      for (const [roleId, frames] of framesByRole) {
        const role = this.roles.get(roleId);
        if (!role?.shadow || !frames.size) continue;
        if ((lastShadowCount.get(roleId) ?? 0) === frames.size) continue;
        lastShadowCount.set(roleId, frames.size);
        filtered.add(role.shadow.sheet);
        regionFilters.set(canonical(role.shadow.sheet), this.shadowRegionFilter(role.shadow, frames));
      }
      return filtered.size ? {label, paths: filtered, regionFilters} : null;
    };
    const batches = [];
    for (const [label, paths, frames] of [
      ['battle-entry-stream-1', batch1Paths, batch1Frames],
      ['battle-entry-stream-2', batch2Paths, batch2Frames],
      ['battle-entry-stream-3', batch3Paths, batch3Frames],
    ]) {
      const batch = buildBatch(label, paths, frames);
      if (batch) batches.push(batch);
    }
    return batches;
  }

  body(role, actionIndex, frame, paths) {
    const action = role.actions.find(row => row.index === actionIndex);
    if (!action) throw new Error(`战斗资源计划缺少动作：${role.id}:${actionIndex}`);
    const pair = this.pairs.get(`${role.id}:${action.first_frame + frame}`);
    if (pair) {
      paths.add(canonical(pair.main.path));
      if (pair.intrinsic.active) paths.add(canonical(pair.intrinsic.path));
    } else paths.add(action.sheet);
  }

  addEffects(source, paths) {
    for (const id of effectReferences(source)) {
      const effect = this.effects.get(id);
      if (!effect) {
        if (this.meta.missing_effects?.some(row => row.id === id && row.source_exists === false)) continue;
        throw new Error(`战斗资源计划缺少特效：${id}`);
      }
      for (const path of effect.layer_order ? effect.layer_order.map(layer => effect[`${layer}_sheet`]) : [effect.sheet]) paths.add(path);
    }
  }

  sequence(role, skill, paths = new Set()) {
    for (const segment of skill.segments ?? []) {
      for (const frame of segment.frames) this.body(role, segment.action_index, frame, paths);
    }
    for (const step of skill.timeline ?? []) {
      if (step.kind === 'sprite') this.body(role, step.action_index, step.action_frame, paths);
    }
    this.addEffects(skill, paths);
    return paths;
  }

  skill(actorId, skillId, paths = new Set(), seen = new Set()) {
    if (seen.has(skillId)) return paths;
    seen.add(skillId);
    const skill = this.skills[skillId], role = this.roles.get(this.actors.get(actorId));
    if (!skill || skill.actor_id !== actorId || !role) throw new Error(`本场战斗没有该招式：${skillId}`);
    if (skill.battle_handler === 'combination') {
      for (const id of skill.component_skill_ids.filter(Boolean)) this.skill(actorId, id, paths, seen);
      return paths;
    }
    const source = [role.skill, ...(role.alternate_skills ?? [])].find(row =>
      row.runtime_skill_id === skillId || Number.isInteger(skill.original_skill_index) && (row.chr_skill_index === skill.original_skill_index ||
      row.source_skill?.original_skill_index === skill.original_skill_index));
    if (!source) throw new Error(`招式缺少资源依赖：${skillId}`);
    return this.sequence(role, source, paths);
  }

  item(actorId, itemId, paths = new Set()) {
    if (!this.itemIds.has(String(itemId))) throw new Error(`本场背包没有该道具：${itemId}`);
    const item = this.itemMeta?.items[String(itemId)], id = this.actors.get(actorId);
    const source = this.itemMeta?.roles.find(row => row.id === id);
    if (!item || !source) throw new Error(`道具缺少资源依赖：${itemId}`);
    this.sequence(this.roles.get(id), source.sequence, paths);
    this.addEffects(item, paths);
    return paths;
  }

  action(result, compiled = null) {
    if (result.item_id !== undefined) return this.item(result.actor_id, result.item_id);
    // Validate against the battle's learned/AI command set, including compositions.
    const paths = this.skill(result.actor_id, result.skill_id);
    if (compiled) {
      const role = this.roles.get(this.actors.get(result.actor_id));
      for (const step of compiled.steps) {
        const visual = step.command_raw === undefined ? step : step.visual;
        if (visual) this.body(role, visual.action_index, visual.action_frame, paths);
      }
      this.addEffects(compiled, paths);
    }
    return paths;
  }

  assets(paths) {
    return [...paths].map(path => {
      const asset = this.descriptors.get(canonical(path));
      if (!asset) throw new Error(`战斗资源未登记：${path}`);
      return asset;
    });
  }
}
