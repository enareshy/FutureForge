import { useEffect, useState } from "react";
import { iam } from "../api.js";

// Who a record can be shared with: users, groups, roles or organizations of the caller's tenant. Loaded on demand
// for the chosen kind and cached for the life of the component.
const LOADERS = {
  user: async () => (await iam.users("?pageSize=200")).items.map((u) => ({ id: u.id, label: `${u.display_name || u.username} (${u.username})` })),
  group: async () => (await iam.groups("?pageSize=200")).items.map((g) => ({ id: g.id, label: g.name })),
  role: async () => (await iam.roles("?pageSize=200")).items.map((r) => ({ id: r.id, label: `${r.name} (${r.code})` })),
  organization: async () => (await iam.orgs("?pageSize=500")).items.map((o) => ({ id: o.id, label: `${o.name} [${o.kind}]` })),
};

export const SUBJECT_TYPES = [
  { value: "user", label: "A user" },
  { value: "group", label: "A group" },
  { value: "role", label: "A role" },
  { value: "organization", label: "A department / organization" },
];

export default function useSubjectOptions(type) {
  const [cache, setCache] = useState({});
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!type || cache[type]) return undefined;
    let cancelled = false;
    LOADERS[type]()
      .then((options) => !cancelled && setCache((current) => ({ ...current, [type]: options })))
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, [type, cache]);
  return { options: cache[type] || [], loading: Boolean(type) && !cache[type] && !error, error };
}
