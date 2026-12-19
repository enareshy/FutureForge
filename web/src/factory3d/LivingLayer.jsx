import React, { useMemo } from "react";
import { FpsMeter, Pallets, People } from "../world/living/Living3D.jsx";
import { placesOf } from "../world/living/stations.js";

/**
 * The living factory (D9) inside the factory scene: the people on shift walking the published layout (or the records' layout), the pallets at goods in and
 * on the racks, and the frame-rate meter. `items` are the layout's machines and fixtures in the box form D9 reads (from the server's published plan).
 */
export default function LivingLayer({ items, bounds, people, pallets, stored, selectedId, onPickPerson, onStored }) {
  const places = useMemo(() => placesOf(items), [items]);
  return (
    <>
      <People items={items} bounds={bounds} people={people} pallets={pallets} stored={stored} selectedId={selectedId} onPickPerson={onPickPerson} onStored={onStored} />
      <Pallets pallets={pallets} places={places} stored={stored} />
      <FpsMeter />
    </>
  );
}
