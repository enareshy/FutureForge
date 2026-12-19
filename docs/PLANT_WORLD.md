# Plant world (first D8) — replaced

The first plant world (`/world`, with its quick builder, nine models made in code and places kept in each record's `metadata.layout`) has been replaced by the
**factory layout editor** and the factory page with its three modes: see [FACTORY_LAYOUT.md](FACTORY_LAYOUT.md).

- `/world` now opens `/factory?mode=live`; `/simulation` opens `/factory?mode=simulate`.
- What the plant world showed is still there in **Live**: machine state (now a light and a ring: green running, amber idle, red down), labels with the job,
  one action per role in the side panel, the sample company's test events.
- The places kept on factory records (`metadata.layout`) are still read when a site has no published layout yet, so a customer who has not drawn one still
  sees its factory in Live and can still simulate.
- Not carried over: the bottleneck heat and the order-flow line of the old page (see "What is not built" in FACTORY_LAYOUT.md).
- The floor-plan picture (`floor_plan_images`, migration 0030) is kept and is now the picture under a site's layout.
