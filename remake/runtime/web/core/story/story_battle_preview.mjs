const flowPlans = new WeakMap();

// A null result returns to the caller without fighting. Undefined means that
// the actual execution must advance before the first fight can be identified.
function firstBattle(position, outcomes, advance) {
  if (outcomes.has(position)) return outcomes.get(position);
  outcomes.set(position, undefined);
  const next = advance(position);
  let result = next;
  if (Array.isArray(next)) {
    result = firstBattle(next[0], outcomes, advance);
    for (let i = 1; result !== undefined && i < next.length; i++) {
      if (firstBattle(next[i], outcomes, advance) !== result) result = undefined;
    }
  }
  outcomes.set(position, result);
  return result;
}

export function nextBattleInFlow(flow, position) {
  let plan = flowPlans.get(flow);
  if (!plan) {
    plan = {positions: new Map(flow.commands.map((command, pc) => [command.id, pc])), outcomes: new Map()};
    flowPlans.set(flow, plan);
  }
  const at = id => plan.positions.get(id);
  return firstBattle(typeof position === 'string' ? at(position) : position, plan.outcomes, pc => {
    const command = flow.commands[pc];
    if (!command) return;
    switch (command.op) {
      case 'native_battle': return `${flow.map_id}:${command.record_id}`;
      case 'end': return null;
      case 'animation': case 'transfer_native_map': case 'unsupported': return;
      case 'jump': return [at(command.target)];
      case 'if_flag': return [at(command.target), pc + 1];
      case 'test_flag_bit': case 'test_all_flag_bits':
      case 'test_native_condition': case 'test_native_combination':
        return [at(command.if_true), at(command.if_false)];
      case 'choice': return command.choices.map(choice => at(choice.target));
      case 'random_jump': {
        const options = command.branches.map(branch => at(branch.target));
        if (command.branches.reduce((total, branch) => total + branch.weight, 0) < 100)
          options.push(at(command.otherwise));
        return options;
      }
      default: return [pc + 1];
    }
  });
}

export function nextBattleInAnimation(commands, position, mapId, story, keepMap) {
  const at = (pc, map) => `${pc}:${map}`;
  return firstBattle(at(position, mapId), new Map(), key => {
    const [index, map] = key.split(':');
    const pc = Number(index), command = commands[pc];
    if (!command) return null;
    if (command.opcode === 10 && !keepMap) return [at(pc + 1, command.filename.slice(0, -4).toUpperCase())];
    if (command.opcode === 14) {
      const flow = story.flows[`${map}:tlk`];
      const result = flow && nextBattleInFlow(flow, flow.entries?.[command.u32_plus5]);
      if (result !== null) return result;
    }
    if (command.opcode === 20 && command.byte_plus29 >= 2 &&
        (command.u32_plus5 || story.maps[map]?.map_flag_index)) {
      const yes = at(command.u32_plus13 ? command.u32_plus13 - 1 : pc + 1, map);
      const no = at(command.u32_plus17 ? command.u32_plus17 - 1 : pc + 1, map);
      return command.u32_plus25 ? [yes, no] : [yes];
    }
    return [at(pc + 1, map)];
  });
}
