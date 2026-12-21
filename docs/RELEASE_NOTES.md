# Release notes

Newest first. Each entry says what changed for the people who use the product and what an administrator may need to do.

## D13: missions, the sample company and the walkthrough

### Receiving can make returns and raise non-conformances (access change)

**What changed.** When Receiving rejects a lot at the dock, the product makes the return to the supplier and raises the non-conformance for Quality, as the person who rejects. Until now the standard Receiving persona could decide the lot but not do either, so both were refused with "You are not allowed to do that". Receiving inspectors raising non-conformances and starting supplier returns is standard practice, so the standard Receiving persona now may.

**How it is given.** The two rights are in their own standard role, **Receiving: returns and non-conformances** (`persona.receiving.returns`):

| Right | Actions |
|---|---|
| Purchase returns (`iam.procurement.returns`) | create, read, update |
| Quality issues (`iam.manufacturing-quality.issues`) | create, read |

Every customer's **Receiving** persona has this role next to its main role (`persona.receiving`), which is unchanged.

- **New customers** get it with their standard personas.
- **Existing customers** get it once, when the API starts after the upgrade (or the first time their personas are used). It is added only to the persona made from the standard Receiving persona; personas a customer made itself are not touched. The standard set of personas is now version 2.

**Taking it away for one customer.** A customer's administrator opens **People & roles** (`/personas`), presses **More** on the **Receiving** card, clears **Receiving: returns and non-conformances** under **What they can do**, and presses **Save access**. Everybody in that customer's Receiving persona then loses both rights at once, and nothing else changes. Other customers keep the role. The product never gives it back: the upgrade runs once per customer, so a removal stays removed. Without the role, a rejected lot is still held back from stock, and the screen says that the return and the non-conformance could not be made, so Purchasing and Quality make them.

### Also in D13

- **Walkthrough script** (`docs/WALKTHROUGH_SCRIPT.md`): the 25-minute story now shows the 3D factory at `/factory`: the layout editor (Edit), the living factory (Live), and simulation with what-if compare (Simulate). It has a table of what each sample-panel button should do, and a rehearsal checklist for laptop, tablet and phone, with offline fallbacks.
- **Sample company:** every routing step needs the machine of its work centre, so **Machine down** now makes that machine's jobs late and the planner gets an alert. The living-factory work orders are made for the company's open customer orders, so that alert names a customer order (for example DM-000001). The operator Anita Rao is `sample.operator`'s own sign-in.
- **Sample panel:** **Reset to the start** rebuilds the database the API itself uses, and the panel also counts factory layouts, so a layout draft saved during a showing is listed until the next reset.
