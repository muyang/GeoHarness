//! The bridge between the two layers of the knowledge graph.
//!
//! GeoKG holds geo-entities (`Place`, `AdminRegion`, `Country`, `Instrument`…);
//! this catalogue holds cards and concepts (`settlement.place`, `admin.boundary`,
//! `imagery.optical`…). They describe the same world in different vocabularies,
//! and a graph that shows them side by side without edges is two graphs, not one.
//!
//! The bridge is a **type-level** mapping, curated like the alias table: GeoKG's
//! `Place` is this catalogue's `settlement.place` because someone decided that.
//! It is not inferred, and a type with no mapping gets no edges — an invented
//! bridge between two knowledge bases is worse than an unbridged pair, because it
//! looks like a fact.

use serde_json::{json, Value};

/// `(GeoKG type, this catalogue's concept, why)`.
pub const TYPES: [(&str, &str, &str); 6] = [
    ("Country", "admin.boundary.l0", "a country is the first-level admin unit"),
    ("AdminRegion", "admin.boundary", "administrative regions are admin boundaries"),
    ("Place", "settlement.place", "a named settlement is a populated place"),
    ("Satellite", "imagery.optical", "an Earth-observation satellite serves optical imagery"),
    ("Instrument", "imagery.optical", "an imaging instrument serves optical imagery"),
    ("SDG_Indicator", "analysis.composite_index", "an SDG indicator is a composite measure"),
];

/// The concept a GeoKG entity type stands for, if the mapping exists.
pub fn concept_of(geo_type: &str) -> Option<&'static str> {
    TYPES
        .iter()
        .find(|(kind, _, _)| kind.eq_ignore_ascii_case(geo_type))
        .map(|(_, concept, _)| *concept)
}

/// Build the cross-layer edges for a set of GeoKG entity types.
///
/// Each edge runs from the platform concept to the GeoKG type, marked `x: true`
/// so the page can draw it differently from the same-layer edges.
pub fn edges_for(types: &[Value], entities_per_type: u64) -> (Vec<Value>, Vec<Value>) {
    let mut cross: Vec<Value> = Vec::new();
    let mut entities: Vec<Value> = Vec::new();
    for entry in types {
        let Some(geo_type) = entry.get("type").and_then(Value::as_str) else { continue };
        let count = entry.get("entities").and_then(Value::as_u64).unwrap_or(0);
        let Some(concept) = concept_of(geo_type) else { continue };
        cross.push(json!({
            "s": concept,
            "p": "bridged_to",
            "o": geo_type,
            "x": true,
            "why": TYPES
                .iter()
                .find(|(kind, _, _)| kind.eq_ignore_ascii_case(geo_type))
                .map(|(_, _, why)| *why),
        }));
        // Only a sample of entities is listed: the point is that the type is
        // bridged, and a graph does not need 70,169 place nodes to show it.
        entities.push(json!({
            "type": geo_type,
            "concept": concept,
            "count": count,
            "sample": entities_per_type.min(count),
        }));
    }
    (cross, entities)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_known_type_bridges_to_one_concept() {
        assert_eq!(concept_of("Place"), Some("settlement.place"));
        assert_eq!(concept_of("country"), Some("admin.boundary.l0"), "case is not meaning");
        assert_eq!(concept_of("MadeUp"), None, "no invented bridges");
    }

    #[test]
    fn edges_are_marked_cross_layer() {
        let types = vec![
            json!({ "type": "Place", "entities": 70169 }),
            json!({ "type": "MadeUp", "entities": 3 }),
        ];
        let (cross, entities) = edges_for(&types, 5);
        assert_eq!(cross.len(), 1, "an unmapped type produces no edge");
        assert_eq!(cross[0]["x"], true);
        assert_eq!(cross[0]["s"], "settlement.place");
        assert_eq!(cross[0]["o"], "Place");
        assert_eq!(entities[0]["count"], 70169);
        assert_eq!(entities[0]["sample"], 5);
    }

    #[test]
    fn a_type_the_catalogue_does_not_know_gets_no_bridge() {
        let (cross, entities) = edges_for(&[json!({ "type": "SDG_Target", "entities": 169 })], 3);
        assert!(cross.is_empty());
        assert!(entities.is_empty());
    }
}