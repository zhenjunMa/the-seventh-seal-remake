function position(actor) {
  return {x: actor.native_x_raw, y: actor.native_y_raw};
}

const samePoint = (left, right) => left.x === right.x && left.y === right.y;

// 51D960 samples the dominant axis every eight pixels and appends the exact
// endpoint. The minor-axis accumulator is updated before each sample.
function pathBetween(from, to) {
  const deltaX = to.x - from.x, deltaY = to.y - from.y;
  const width = Math.abs(deltaX), height = Math.abs(deltaY);
  const directionX = Math.sign(deltaX), directionY = Math.sign(deltaY);
  const horizontal = width >= height, length = Math.max(width, height);
  const points = [];
  let {x, y} = from, error = 0;

  for (let progress = 0; progress < length; progress++) {
    if (width !== height && width && height) {
      error += horizontal ? height : width;
      // 51DDF3 uses the signed Y delta in the Y-dominant branch.
      const limit = horizontal ? width : deltaY;
      if (error >= limit) {
        error -= limit;
        if (horizontal) y += directionY;
        else x += directionX;
      }
    }
    if (progress % 8 === 0) points.push({x, y});
    if (horizontal) x += directionX;
    if (!horizontal || width === height) y += directionY;
  }
  points.push(to);
  return points;
}

function approachDestination(actor, target) {
  const player = actor.side === 'player';
  if (!target) return player ? {x: -200, y: 220} : {x: 160, y: 200};
  return {x: target.native_x_raw + (player ? 128 : -128), y: target.native_y_raw + 1};
}

/** Advance one ordinary 51A4F0 path visit. Keep the returned path between
 * records, including records that hold position. Sprite frames advance on
 * the same visits, but the next record waits for the path's terminal visit. */
export function advanceNativeBattleMotion(previousPath, {actor, target, movementStep, mode = 0, pathRelativeStep = false}) {
  if (mode !== 0 || !Number.isInteger(movementStep) || movementStep === 0)
    throw new Error('原近战移动模式或步长无效');

  const direction = Math.sign(movementStep);
  let points, cursor, stride;
  if (direction > 0) {
    if (previousPath?.direction === direction) ({points, cursor, stride} = previousPath);
    else {
      points = pathBetween(position(actor), approachDestination(actor, target));
      cursor = 0;
      // CHR +23 selects a fraction of the entire path (51AE99/51AF2F).
      stride = pathRelativeStep ? Math.max(1, points.length >>> 2) : movementStep;
    }
  } else {
    const home = {x: actor.native_home_x_raw, y: actor.native_home_y_raw};
    if (previousPath?.direction === direction) ({points, cursor, stride} = previousPath);
    else {
      // A separate ID10 return action reconstructs home → position, then
      // traverses it backward. An existing path can retain its sample points.
      points = previousPath && samePoint(previousPath.points[0], home)
        ? previousPath.points : pathBetween(home, position(actor));
      cursor = points.length - 1;
      stride = -Math.max(1, points.length >>> 2);
    }
  }

  const endpoint = direction > 0 ? points.length - 1 : 0;
  const complete = cursor === endpoint;
  cursor = Math.max(0, Math.min(points.length - 1, cursor + stride));
  // 51B98B slows a long return when the path cursor crosses a group boundary.
  if (direction < 0 && stride < -8 && cursor % 4 === 0) stride >>= 1;
  return {points, cursor, stride, mode, direction, point: points[cursor], complete};
}
