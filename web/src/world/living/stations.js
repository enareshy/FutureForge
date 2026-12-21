// Where people stand and where things are kept (D9), worked out from the layout: the front of a machine is where its operator works,
// racks hold stock, "goods in" is where pallets arrive and "break" is where people wait when there is nothing to do.
/** Width and depth on the floor of a box-form item once it is turned (a quarter turn swaps them). */
export function footprint(item) {
  const turned = item.r === 90 || item.r === 270;
  return turned ? { w: item.d, d: item.w } : { w: item.w, d: item.d };
}

const STAND_OFF = 0.9; // metres from the machine's edge to where a person stands

/** The point in front of a machine (its depth side, turned with the machine) where its operator works. */
export function stationPoint(item) {
  const f = footprint(item);
  const cx = item.x + f.w / 2;
  const cz = item.y + f.d / 2;
  switch (item.r || 0) {
    case 90: return { x: cx - f.w / 2 - STAND_OFF, z: cz };
    case 180: return { x: cx, z: cz - f.d / 2 - STAND_OFF };
    case 270: return { x: cx + f.w / 2 + STAND_OFF, z: cz };
    default: return { x: cx, z: cz + f.d / 2 + STAND_OFF };
  }
}

/** The places of the layout by what they are for. `items` are the layout items (machines and fixtures) with their `zone` and `model`. */
export function placesOf(items) {
  const racks = items.filter((i) => i.zone === "storage" || i.model === "rack");
  return {
    machines: items.filter((i) => i.isMachine),
    racks,
    goodsIn: items.find((i) => i.zone === "goods_in") || null,
    breakArea: items.find((i) => i.zone === "break") || null,
  };
}

const gap = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

/** The rack nearest to a point, or null when the plant has none. */
export function nearestRack(racks, point) {
  let best = null;
  let bestGap = Infinity;
  for (const r of racks) {
    const s = stationPoint(r);
    const g = gap(s, point);
    if (g < bestGap) {
      best = r;
      bestGap = g;
    }
  }
  return best;
}

/** The solid things the floor must go around: machines, racks, goods-in and the break table. */
export const obstaclesOf = (items) => items.filter((i) => i.solid !== false).map((i) => { const f = footprint(i); return { x: i.x, y: i.y, w: f.w, d: f.d }; }); // painted areas and docks are floor
