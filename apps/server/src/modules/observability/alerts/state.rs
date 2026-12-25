//! Window-state transitions independent of storage and transport.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::modules::observability) enum Observation {
    Exceeded,
    Normal,
    Unknown,
    Insufficient,
}

impl Observation {
    pub(in crate::modules::observability) fn wire(self) -> &'static str {
        match self {
            Self::Exceeded => "exceeded",
            Self::Normal => "normal",
            Self::Unknown => "unknown",
            Self::Insufficient => "insufficient",
        }
    }
}

#[derive(Default)]
pub(in crate::modules::observability) struct State {
    pub(in crate::modules::observability) firing: bool,
    pub(in crate::modules::observability) streak: i32,
}

impl State {
    // A streak is always relative to the current stable state: high while
    // inactive, normal while firing. Missing windows never imply recovery.
    pub(in crate::modules::observability) fn advance(
        &mut self,
        observation: Observation,
        contiguous: bool,
        trigger: i32,
        recovery: i32,
    ) -> Option<&'static str> {
        let contrary = matches!(
            (self.firing, observation),
            (false, Observation::Exceeded) | (true, Observation::Normal)
        );
        if !contiguous || !contrary {
            self.streak = 0;
        }
        if !contrary {
            return None;
        }
        self.streak += 1;
        if self.streak < if self.firing { recovery } else { trigger } {
            return None;
        }
        self.streak = 0;
        self.firing = !self.firing;
        Some(if self.firing {
            "triggered"
        } else {
            "recovered"
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{Observation, State};

    #[test]
    fn test_should_require_consecutive_samples_and_preserve_incidents_on_data_loss() {
        let mut state = State::default();
        assert_eq!(state.advance(Observation::Exceeded, false, 2, 2), None);
        assert_eq!(state.advance(Observation::Unknown, true, 2, 2), None);
        assert_eq!(state.advance(Observation::Exceeded, true, 2, 2), None);
        assert_eq!(state.advance(Observation::Exceeded, false, 2, 2), None);
        assert_eq!(
            state.advance(Observation::Exceeded, true, 2, 2),
            Some("triggered")
        );
        assert_eq!(state.advance(Observation::Exceeded, true, 2, 2), None);
        assert_eq!(state.advance(Observation::Normal, true, 2, 2), None);
        assert_eq!(state.advance(Observation::Insufficient, true, 2, 2), None);
        assert_eq!(state.advance(Observation::Normal, true, 2, 2), None);
        assert!(state.firing);
        assert_eq!(
            state.advance(Observation::Normal, true, 2, 2),
            Some("recovered")
        );
        assert!(!state.firing);
        assert_eq!(state.advance(Observation::Normal, true, 2, 2), None);
    }
}
