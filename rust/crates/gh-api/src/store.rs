//! The shared, in-process view of the state file.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use gh_store::{State, StoreError};

/// The last known liveness fields for `/api/health`.
#[derive(Debug, Clone, Copy)]
pub struct HealthSnapshot {
    pub users: usize,
    pub cards: usize,
    pub llm_available: bool,
}

pub struct SharedState {
    pub state: Mutex<State>,
    pub path: PathBuf,
    /// Last known `(users, cards, llm)` liveness snapshot.
    ///
    /// `/api/health` must stay responsive while a long-running importer or
    /// save holds the main state mutex. The cache is updated on construction,
    /// on successful saves, and whenever health can read the live state
    /// non-blockingly.
    health: Mutex<HealthSnapshot>,
}

impl SharedState {
    pub fn new(state: State, path: impl Into<PathBuf>) -> Self {
        let health = HealthSnapshot {
            users: state.users.len(),
            cards: state.cards.len(),
            llm_available: crate::llm::available_in_state(&state),
        };
        Self {
            state: Mutex::new(state),
            path: path.into(),
            health: Mutex::new(health),
        }
    }

    /// Take the state lock, recovering from a poisoned mutex.
    ///
    /// A panic in one request must not brick the server: the state it left
    /// behind is still a valid value to serve from, and refusing every later
    /// request would turn one bug into an outage. The data is reloaded from
    /// disk on the next start, so a poisoned write is not silently trusted.
    pub fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Load the file at `path` (missing is an empty state).
    pub fn load(path: impl Into<PathBuf>) -> Result<Arc<Self>, StoreError> {
        let path = path.into();
        let state = State::load(&path)?;
        Ok(Arc::new(Self::new(state, path)))
    }

    pub fn save(&self, state: &State) -> Result<(), StoreError> {
        let result = state.save(&self.path);
        if result.is_ok() {
            if let Ok(mut health) = self.health.lock() {
                *health = HealthSnapshot {
                    users: state.users.len(),
                    cards: state.cards.len(),
                    llm_available: crate::llm::available_in_state(state),
                };
            }
        }
        result
    }

    /// Counts and LLM liveness for `/api/health` without waiting for the main
    /// state lock.
    pub fn health_snapshot(&self) -> HealthSnapshot {
        if let Ok(state) = self.state.try_lock() {
            let health = HealthSnapshot {
                users: state.users.len(),
                cards: state.cards.len(),
                llm_available: crate::llm::available_in_state(&state),
            };
            if let Ok(mut cached) = self.health.lock() {
                *cached = health;
            }
            return health;
        }
        self.health
            .lock()
            .map(|counts| *counts)
            .unwrap_or(HealthSnapshot {
                users: 0,
                cards: 0,
                llm_available: false,
            })
    }
}

pub type Shared = Arc<SharedState>;
