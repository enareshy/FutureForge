"""Knowledge graph type catalog (Stage 7).

The catalog is data, not behaviour: entity and relationship types are declared
once here and consumed by the ingestion, validation and traversal services. A
tenant can extend or override entries through the registry API; the built-in
entries below are the platform defaults used to seed a tenant on demand.

Keeping the catalog out of the API routes is deliberate — routes only adapt HTTP
to the services, so a new entity/relationship type never requires touching a
handler.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True, slots=True)
class EntityTypeSpec:
    code: str
    name: str
    category: str
    description: str = ""
    property_schema: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class RelationshipTypeSpec:
    code: str
    name: str
    description: str
    # Empty tuples mean "any entity type".
    source_types: tuple[str, ...] = ()
    target_types: tuple[str, ...] = ()
    directed: bool = True
    property_schema: dict[str, Any] = field(default_factory=dict)


# --- Built-in entity types ------------------------------------------------
ENTITY_TYPES: tuple[EntityTypeSpec, ...] = (
    EntityTypeSpec("product", "Product", "commercial", "A saleable product or platform."),
    EntityTypeSpec("part", "Part / Item / Material", "engineering", "A design or purchased item."),
    EntityTypeSpec("document", "Document", "content", "A controlled document or specification."),
    EntityTypeSpec("cad_model", "CAD Model", "engineering", "A 3D model or drawing artifact."),
    EntityTypeSpec("ebom", "Engineering BOM", "bom", "The engineering bill of materials."),
    EntityTypeSpec("mbom", "Manufacturing BOM", "bom", "The manufacturing bill of materials."),
    EntityTypeSpec("bom_line", "BOM Line", "bom", "A single line within a BOM structure."),
    EntityTypeSpec(
        "engineering_change", "Engineering Change", "change", "An approved change record."
    ),
    EntityTypeSpec("change_request", "Change Request", "change", "A request to change an item."),
    EntityTypeSpec("release", "Release", "lifecycle", "A released configuration or revision."),
    EntityTypeSpec("requirement", "Requirement", "requirements", "A stated requirement."),
    EntityTypeSpec("specification", "Specification", "requirements", "A specification document."),
    EntityTypeSpec(
        "design_decision", "Design Decision", "engineering", "A recorded design rationale."
    ),
    EntityTypeSpec(
        "manufacturing_process", "Manufacturing Process", "manufacturing", "A production process."
    ),
    EntityTypeSpec("operation", "Operation", "manufacturing", "A step within a process."),
    EntityTypeSpec(
        "work_instruction", "Work Instruction", "manufacturing", "Instructions for an operation."
    ),
    EntityTypeSpec("plant", "Plant", "manufacturing", "A manufacturing site."),
    EntityTypeSpec("work_center", "Work Center", "manufacturing", "A production resource."),
    # MES core (synced from the enterprise platform; docs/MES_CORE.md).
    EntityTypeSpec(
        "mes_factory_node",
        "Factory node",
        "manufacturing",
        "A site, area, floor, line or cell of the factory.",
    ),
    EntityTypeSpec(
        "mes_resource",
        "MES resource",
        "manufacturing",
        "A machine, tool, fixture, gauge or operator.",
    ),
    EntityTypeSpec(
        "mes_process_plan",
        "Process plan",
        "manufacturing",
        "A revision of how a product is made: operations, work centres, resources.",
    ),
    EntityTypeSpec(
        "mes_work_order",
        "Work order",
        "manufacturing",
        "An order to make a quantity of a product from a process plan revision.",
    ),
    EntityTypeSpec(
        "mes_lot",
        "Lot",
        "manufacturing",
        "A lot of material, received from a supplier or produced by a work order.",
    ),
    EntityTypeSpec(
        "mes_serial",
        "Serial number",
        "manufacturing",
        "One produced unit with its own serial number.",
    ),
    EntityTypeSpec(
        "mes_operation_execution",
        "Operation execution",
        "manufacturing",
        "An operator doing an operation of a work order, from start to end.",
    ),
    EntityTypeSpec(
        "mes_service_request",
        "Service request",
        "manufacturing",
        "Work on a unit already in the field: the parts put in and taken out.",
    ),
    EntityTypeSpec(
        "mes_dispatch_list",
        "Dispatch list",
        "manufacturing",
        "Finished goods leaving for a customer: the serial numbers and lots on the list.",
    ),
    EntityTypeSpec(
        "mes_vendor",
        "Vendor",
        "supply",
        "A vendor of the factory with its qualification status.",
    ),
    EntityTypeSpec(
        "mes_sourcing_event",
        "Sourcing event",
        "supply",
        "Something to buy: items, invited vendors and their bids, up to the award.",
    ),
    EntityTypeSpec(
        "mes_purchase_agreement",
        "Purchase agreement",
        "supply",
        "An agreement awarded from a sourcing event, with its lines and what has been received.",
    ),
    EntityTypeSpec(
        "proc_requisition",
        "Purchase requisition",
        "supply",
        "A request to buy: its items, where it came from (shortage, reorder, change, service)"
        " and its approval state.",
    ),
    EntityTypeSpec(
        "proc_order",
        "Purchase order",
        "supply",
        "An order to a vendor with its lines, what has been received and the requisitions"
        " it fulfils.",
    ),
    EntityTypeSpec(
        "proc_invoice",
        "Vendor invoice",
        "supply",
        "A vendor's invoice against purchase orders, with its match result and payment.",
    ),
    EntityTypeSpec("supplier", "Supplier", "supply", "An external supplier."),
    EntityTypeSpec("quality_issue", "Quality Issue", "quality", "A quality problem."),
    EntityTypeSpec("nonconformance", "Nonconformance", "quality", "A nonconforming item."),
    EntityTypeSpec(
        "corrective_action", "Corrective Action", "quality", "A corrective action record."
    ),
    EntityTypeSpec(
        "prediction",
        "Prediction",
        "predictive",
        "An explainable risk prediction produced by a versioned strategy.",
    ),
    EntityTypeSpec(
        "recommendation",
        "Recommendation",
        "predictive",
        "A suggested action derived from a prediction and its evidence.",
    ),
)

ENTITY_TYPE_CODES: frozenset[str] = frozenset(spec.code for spec in ENTITY_TYPES)
ENTITY_TYPE_BY_CODE: dict[str, EntityTypeSpec] = {spec.code: spec for spec in ENTITY_TYPES}


# --- Built-in relationship types -----------------------------------------
RELATIONSHIP_TYPES: tuple[RelationshipTypeSpec, ...] = (
    RelationshipTypeSpec(
        "contains", "CONTAINS", "A product contains a part.", ("product",), ("part",)
    ),
    RelationshipTypeSpec(
        "has_cad_model", "HAS_CAD_MODEL", "A part has a CAD model.", ("part",), ("cad_model",)
    ),
    # MES core. A BOP is held as an "ebom" entity, so a plan follows an "ebom" and builds an "mbom".
    RelationshipTypeSpec(
        "mes_contains",
        "MES_CONTAINS",
        "A factory node contains a node.",
        ("mes_factory_node",),
        ("mes_factory_node",),
    ),
    RelationshipTypeSpec(
        "mes_located_at",
        "MES_LOCATED_AT",
        "A resource stands at a factory node.",
        ("mes_resource",),
        ("mes_factory_node",),
    ),
    RelationshipTypeSpec(
        "mes_builds",
        "MES_BUILDS",
        "A process plan builds the product of a manufacturing BOM.",
        ("mes_process_plan",),
        ("mbom",),
    ),
    RelationshipTypeSpec(
        "mes_follows_bop",
        "MES_FOLLOWS_BOP",
        "A process plan follows a bill of process.",
        ("mes_process_plan",),
        ("ebom",),
    ),
    RelationshipTypeSpec(
        "mes_performed_at",
        "MES_PERFORMED_AT",
        "A process plan is performed at a work centre.",
        ("mes_process_plan",),
        ("mes_factory_node",),
    ),
    RelationshipTypeSpec(
        "mes_requires_resource",
        "MES_REQUIRES_RESOURCE",
        "A process plan names a resource in one of its operations.",
        ("mes_process_plan",),
        ("mes_resource",),
    ),
    RelationshipTypeSpec(
        "mes_executes",
        "MES_EXECUTES",
        "A work order executes a process plan revision.",
        ("mes_work_order",),
        ("mes_process_plan",),
    ),
    RelationshipTypeSpec(
        "mes_books",
        "MES_BOOKS",
        "A work order has a resource booked for one of its operations.",
        ("mes_work_order",),
        ("mes_resource",),
    ),
    RelationshipTypeSpec(
        "mes_produces",
        "MES_PRODUCES",
        "A work order made a lot or a serial number.",
        ("mes_work_order",),
        ("mes_lot", "mes_serial"),
    ),
    RelationshipTypeSpec(
        "mes_performs",
        "MES_PERFORMS",
        "An execution is work done on a work order.",
        ("mes_operation_execution",),
        ("mes_work_order",),
    ),
    RelationshipTypeSpec(
        "mes_consumes",
        "MES_CONSUMES",
        "An execution used up a lot or a serial number (genealogy).",
        ("mes_operation_execution",),
        ("mes_lot", "mes_serial"),
    ),
    RelationshipTypeSpec(
        "mes_split_from",
        "MES_SPLIT_FROM",
        "A lot was split off another lot.",
        ("mes_lot",),
        ("mes_lot",),
    ),
    RelationshipTypeSpec(
        "mes_services",
        "MES_SERVICES",
        "A service request is for a unit (a serial number) in the field.",
        ("mes_service_request",),
        ("mes_serial",),
    ),
    RelationshipTypeSpec(
        "mes_installs",
        "MES_INSTALLS",
        "A service request put a lot or a serial number into the unit.",
        ("mes_service_request",),
        ("mes_lot", "mes_serial"),
    ),
    RelationshipTypeSpec(
        "mes_removes",
        "MES_REMOVES",
        "A service request took a lot or a serial number out of the unit.",
        ("mes_service_request",),
        ("mes_lot", "mes_serial"),
    ),
    RelationshipTypeSpec(
        "mes_carries",
        "MES_CARRIES",
        "A dispatch list carries a lot or a serial number leaving for a customer.",
        ("mes_dispatch_list",),
        ("mes_lot", "mes_serial"),
    ),
    RelationshipTypeSpec(
        "mes_fulfils",
        "MES_FULFILS",
        "A dispatch list sends goods of a work order.",
        ("mes_dispatch_list",),
        ("mes_work_order",),
    ),
    RelationshipTypeSpec(
        "mes_sources_for",
        "MES_SOURCES_FOR",
        "A sourcing event buys material for a work order.",
        ("mes_sourcing_event",),
        ("mes_work_order",),
    ),
    RelationshipTypeSpec(
        "mes_invites",
        "MES_INVITES",
        "A sourcing event invites a vendor to bid.",
        ("mes_sourcing_event",),
        ("mes_vendor",),
    ),
    RelationshipTypeSpec(
        "mes_awards",
        "MES_AWARDS",
        "A purchase agreement was awarded from a sourcing event.",
        ("mes_purchase_agreement",),
        ("mes_sourcing_event",),
    ),
    RelationshipTypeSpec(
        "mes_with_vendor",
        "MES_WITH_VENDOR",
        "A purchase agreement is with a vendor.",
        ("mes_purchase_agreement",),
        ("mes_vendor",),
    ),
    RelationshipTypeSpec(
        "proc_with_vendor",
        "PROC_WITH_VENDOR",
        "A purchase order or invoice is with a vendor.",
        ("proc_order", "proc_invoice"),
        ("mes_vendor",),
    ),
    RelationshipTypeSpec(
        "proc_fulfils",
        "PROC_FULFILS",
        "A purchase order fulfils a requisition.",
        ("proc_order",),
        ("proc_requisition",),
    ),
    RelationshipTypeSpec(
        "proc_for_work_order",
        "PROC_FOR_WORK_ORDER",
        "A requisition or purchase order is for a work order (material or outside processing).",
        ("proc_requisition", "proc_order"),
        ("mes_work_order",),
    ),
    RelationshipTypeSpec(
        "proc_received",
        "PROC_RECEIVED",
        "A lot was received against a purchase order.",
        ("proc_order",),
        ("mes_lot",),
    ),
    RelationshipTypeSpec(
        "proc_bills",
        "PROC_BILLS",
        "A vendor invoice bills a purchase order.",
        ("proc_invoice",),
        ("proc_order",),
    ),
    RelationshipTypeSpec(
        "mes_received",
        "MES_RECEIVED",
        "A lot was received against a purchase agreement.",
        ("mes_purchase_agreement",),
        ("mes_lot",),
    ),
    RelationshipTypeSpec(
        "has_bom", "HAS_BOM", "A product has an engineering BOM.", ("product",), ("ebom", "mbom")
    ),
    RelationshipTypeSpec(
        "has_line", "HAS_LINE", "A BOM has a line.", ("ebom", "mbom"), ("bom_line",)
    ),
    RelationshipTypeSpec(
        "maps_to", "MAPS_TO", "An EBOM line maps to an MBOM line.", ("bom_line",), ("bom_line",)
    ),
    RelationshipTypeSpec(
        "describes",
        "DESCRIBES",
        "A document describes an entity.",
        ("document", "specification"),
        ("part", "product", "cad_model"),
    ),
    RelationshipTypeSpec(
        "affects",
        "AFFECTS",
        "A change affects an entity.",
        ("engineering_change", "change_request"),
        ("part", "product", "ebom", "mbom", "bom_line", "document"),
    ),
    RelationshipTypeSpec(
        "results_in",
        "RESULTS_IN",
        "A change results in a release.",
        ("engineering_change", "change_request"),
        ("release",),
    ),
    RelationshipTypeSpec(
        "satisfied_by",
        "SATISFIED_BY",
        "A requirement is satisfied by a part.",
        ("requirement",),
        ("part",),
    ),
    RelationshipTypeSpec(
        "verified_by",
        "VERIFIED_BY",
        "A requirement is verified by a document.",
        ("requirement",),
        ("document",),
    ),
    RelationshipTypeSpec(
        "process_contains",
        "CONTAINS",
        "A manufacturing process contains an operation.",
        ("manufacturing_process",),
        ("operation",),
    ),
    RelationshipTypeSpec(
        "uses_instruction",
        "USES",
        "An operation uses a work instruction.",
        ("operation",),
        ("work_instruction",),
    ),
    RelationshipTypeSpec(
        "manufactured_at",
        "MANUFACTURED_AT",
        "A part is manufactured at a plant.",
        ("part",),
        ("plant",),
    ),
    RelationshipTypeSpec(
        "quality_affects",
        "AFFECTS",
        "A quality issue affects a part or product.",
        ("quality_issue", "nonconformance"),
        ("part", "product"),
    ),
    RelationshipTypeSpec(
        "resolves",
        "RESOLVES",
        "A corrective action resolves a quality issue.",
        ("corrective_action",),
        ("quality_issue", "nonconformance"),
    ),
    RelationshipTypeSpec(
        "supplied_by",
        "SUPPLIED_BY",
        "A part is supplied by a supplier.",
        ("part",),
        ("supplier",),
    ),
    RelationshipTypeSpec(
        "derived_from",
        "DERIVED_FROM",
        "A requirement is derived from another.",
        ("requirement",),
        ("requirement",),
    ),
    RelationshipTypeSpec(
        "predicts",
        "PREDICTS",
        "A prediction concerns an assessed entity.",
        ("prediction",),
        (),
    ),
    RelationshipTypeSpec(
        "recommends_for",
        "RECOMMENDS_FOR",
        "A recommendation addresses an affected entity.",
        ("recommendation",),
        (),
    ),
    RelationshipTypeSpec(
        "derived_from_prediction",
        "DERIVED_FROM",
        "A recommendation is derived from a prediction.",
        ("recommendation",),
        ("prediction",),
    ),
    RelationshipTypeSpec(
        "references", "REFERENCES", "A generic, explicit cross-reference.", (), ()
    ),
)

RELATIONSHIP_TYPE_CODES: frozenset[str] = frozenset(spec.code for spec in RELATIONSHIP_TYPES)
RELATIONSHIP_TYPE_BY_CODE: dict[str, RelationshipTypeSpec] = {
    spec.code: spec for spec in RELATIONSHIP_TYPES
}

# Entity types whose records are considered "confirmed facts" from a source
# system; traversal results still report confidence so inferred links are never
# presented as authoritative.
UNDIRECTED_CODES: frozenset[str] = frozenset(
    spec.code for spec in RELATIONSHIP_TYPES if not spec.directed
)
