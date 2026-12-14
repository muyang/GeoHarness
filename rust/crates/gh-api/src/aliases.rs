//! One concept, several names.
//!
//! Each node describes the world in its own vocabulary: GGPG has `water.river`,
//! this catalogue has `water.surface`; a node may say `population.count` where we
//! say the same thing. Without a mapping, a concept that exists cannot be found by
//! the name the other side uses — which is how "acquire this river layer" failed
//! with `unknown concept water.river` even though both sides understood it.
//!
//! The table below is **curated, not learned**. Guessing that two names mean the
//! same thing is how a catalogue quietly serves the wrong data; an alias is added
//! when someone has decided the two names describe the same thing, and the reason
//! is recorded next to it.

use serde_json::Value;

use crate::store::Shared;

/// `(alias, canonical, why)` — the alias is what a node says, the canonical is
/// what this catalogue means.
pub const ALIASES: [(&str, &str, &str); 6] = [
    ("water.river", "water.surface", "rivers and lakes are both surface water"),
    ("water.lake", "water.surface", "lakes are surface water"),
    ("water.reservoir", "water.surface", "reservoirs are surface water"),
    ("population.total", "population.count", "the same quantity under two names"),
    ("population.people", "population.count", "the same quantity under two names"),
    ("landcover.share", "landcover.class", "a share is reported per class"),
];

/// The canonical concept for a name a node used, if one is known.
pub fn canonical(name: &str) -> Option<&'static str> {
    let needle = name.trim().to_lowercase();
    ALIASES
        .iter()
        .find(|(alias, _, _)| *alias == needle)
        .map(|(_, canonical, _)| *canonical)
}

/// Why the two names are considered equal, for the record.
pub fn reason(name: &str) -> Option<&'static str> {
    let needle = name.trim().to_lowercase();
    ALIASES
        .iter()
        .find(|(alias, _, _)| *alias == needle)
        .map(|(_, _, why)| *why)
}

/// Every name that means this concept: the concept itself plus its aliases.
pub fn names_of(canonical_name: &str) -> Vec<String> {
    let mut out = vec![canonical_name.to_string()];
    for (alias, canonical, _) in ALIASES {
        if canonical == canonical_name {
            out.push((*alias).to_string());
        }
    }
    out
}

/// Does this catalogue know the concept, directly or through an alias?
pub fn resolve(store: &Shared, name: &str) -> Option<String> {
    let known = |id: &str| {
        store
            .lock()
            .extra
            .get("concepts")
            .and_then(Value::as_array)
            .map(|list| list.iter().any(|c| c.get("id").and_then(Value::as_str) == Some(id)))
            .unwrap_or(false)
    };
    if known(name) {
        return Some(name.to_string());
    }
    let canonical = canonical(name)?;
    known(canonical).then(|| canonical.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Shared {
        std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-alias-test.json"),
        ))
    }

    #[test]
    fn a_node_name_resolves_to_the_catalogue_concept() {
        assert_eq!(canonical("water.river"), Some("water.surface"));
        assert_eq!(canonical("WATER.RIVER"), Some("water.surface"), "case is not meaning");
        assert_eq!(canonical("population.count"), None, "a canonical name is not an alias");
    }

    #[test]
    fn an_unknown_name_has_no_invented_meaning() {
        assert_eq!(canonical("made.up"), None);
        assert_eq!(canonical(""), None);
    }

    #[test]
    fn a_concept_lists_all_the_names_it_answers_to() {
        let names = names_of("water.surface");
        assert!(names.contains(&"water.surface".to_string()));
        assert!(names.contains(&"water.river".to_string()));
        assert!(names_of("transit.stop") == vec!["transit.stop".to_string()], "no aliases, no extras");
    }

    #[test]
    fn resolution_only_accepts_concepts_that_exist_here() {
        let store = store();
        assert_eq!(resolve(&store, "water.surface").as_deref(), Some("water.surface"));
        // The alias maps to a concept the catalogue has, so it resolves.
        assert_eq!(resolve(&store, "water.river").as_deref(), Some("water.surface"));
        assert_eq!(resolve(&store, "made.up"), None);
    }

    #[test]
    fn every_alias_points_at_a_concept_this_catalogue_has() {
        let store = store();
        for (alias, canonical, _) in ALIASES {
            assert!(
                resolve(&store, canonical).is_some(),
                "alias {alias} points at {canonical}, which the catalogue does not have"
            );
        }
    }
}