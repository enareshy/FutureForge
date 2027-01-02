// A project's manager and team, chosen from the customer's people: used on the new project form and on a project's Team tab.
// Controlled: the caller keeps the manager ("" for none) and the team (user ids) and saves them.
import * as React from "react";

export type Person = { user_id: number; name: string; username: string };

export function TeamFields({ people, manager, team, onManager, onTeam }: {
  people: Person[];
  manager: string;
  team: number[];
  onManager: (manager: string) => void;
  onTeam: (team: number[]) => void;
}) {
  const [find, setFind] = React.useState("");
  const term = find.trim().toLowerCase();
  // the people already on the team stay in the list while searching, so no one chosen disappears from view
  const shown = people.filter((x) => team.includes(x.user_id) || !term || `${x.name} ${x.username}`.toLowerCase().includes(term));
  const toggle = (id: number) => onTeam(team.includes(id) ? team.filter((x) => x !== id) : [...team, id]);
  return (
    <>
      <label className="field"><span>Project manager</span>
        <select value={manager} onChange={(e) => onManager(e.target.value)}>
          <option value="">No manager</option>
          {people.map((x) => <option key={x.user_id} value={String(x.user_id)}>{x.name}</option>)}
        </select>
      </label>
      <fieldset className="flex flex-col gap-1">
        <legend>Team</legend>
        <label className="field"><span>Find a person</span><input type="search" value={find} onChange={(e) => setFind(e.target.value)} /></label>
        <ul aria-label="People" className="m-0 flex max-h-72 list-none flex-col gap-1 overflow-auto p-0">
          {shown.map((x) => (
            <li key={x.user_id}>
              <label className="flex items-center gap-2"><input type="checkbox" checked={team.includes(x.user_id)} onChange={() => toggle(x.user_id)} />{x.name}</label>
            </li>
          ))}
          {!shown.length ? <li className="text-muted">No one matches.</li> : null}
        </ul>
      </fieldset>
      <p className="m-0 text-sm text-muted">The manager and team get the project's alerts.</p>
    </>
  );
}
