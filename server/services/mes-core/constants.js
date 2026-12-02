// MES core: resources, vocabulary, events and search types. Keep this file free of imports so manifests and tests can read it.
export const SOURCE_MODULE = "mes_core";

export const MES_CORE_RESOURCES = Object.freeze({
  module: "iam.mes-core",
  overview: "iam.mes-core.overview",
  admin: "iam.mes-core.admin",
  factory: "iam.mes-core.factory",
  resources: "iam.mes-core.resources",
});

// Factory structure. A node's rank says where it may sit: a child always has a higher rank than its parent (so the
// tree cannot loop), and only a SITE is a root. Departments inside a factory are NOT nodes: they are the organizations
// of the platform (the PDM department model); a node names the organization that owns it.
export const NODE_TYPES = Object.freeze({
  SITE: 0, // a factory / plant
  AREA: 1, // a building, hall or department area
  FLOOR: 2, // a floor or bay
  LINE: 3, // a production line
  CELL: 4, // a work centre / cell
});
export const ROOT_NODE_TYPE = "SITE";
export const NODE_STATUSES = ["ACTIVE", "INACTIVE"];

// What a resource is. OPERATOR resources may point at a platform user.
export const RESOURCE_TYPES = ["MACHINE", "TOOL", "FIXTURE", "GAUGE", "OPERATOR", "OTHER"];
export const RESOURCE_STATUSES = ["ACTIVE", "MAINTENANCE", "OUT_OF_SERVICE", "RETIRED"];

export const OBJECT_TYPES = Object.freeze({ node: "mes_factory_node", resource: "mes_resource" });

export const EVENT_CODES = Object.freeze({
  NODE_CREATED: "MesFactoryNodeCreated",
  NODE_UPDATED: "MesFactoryNodeUpdated",
  NODE_DELETED: "MesFactoryNodeDeleted",
  RESOURCE_CREATED: "MesResourceCreated",
  RESOURCE_UPDATED: "MesResourceUpdated",
  RESOURCE_STATUS_CHANGED: "MesResourceStatusChanged",
  RESOURCE_DELETED: "MesResourceDeleted",
});

// { code, description } each.
export const MES_CORE_EVENT_TYPES = [
  { code: EVENT_CODES.NODE_CREATED, description: "A factory node (site, area, floor, line or cell) was created." },
  { code: EVENT_CODES.NODE_UPDATED, description: "A factory node was changed or moved." },
  { code: EVENT_CODES.NODE_DELETED, description: "A factory node was deleted." },
  { code: EVENT_CODES.RESOURCE_CREATED, description: "A resource (machine, tool, fixture, gauge, operator) was created." },
  { code: EVENT_CODES.RESOURCE_UPDATED, description: "A resource was changed." },
  { code: EVENT_CODES.RESOURCE_STATUS_CHANGED, description: "A resource changed status (for example into maintenance)." },
  { code: EVENT_CODES.RESOURCE_DELETED, description: "A resource was deleted." },
];

// { code, name, description } each. Search registration comes with the digital thread / AI sync item.
export const SEARCH_OBJECT_TYPES = [];
