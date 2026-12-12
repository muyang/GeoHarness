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
