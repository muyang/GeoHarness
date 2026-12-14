//! The shared, in-process view of the state file.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use gh_store::{State, StoreError};

pub struct SharedState {
    pub state: Mutex<State>,
    pub path: PathBuf,
}

impl SharedState {
    pub fn new(state: State, path: impl Into<PathBuf>) -> Self {
        Self { state: Mutex::new(state), path: path.into() }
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
        state.save(&self.path)
    }
}

pub type Shared = Arc<SharedState>;
