//! The supervisor a server recorded and lost: it ends its own tree once its control channel closes, so it is waited for, not signalled.
//! docs/providers.md › Run Launch, Cancellation, Recovery, and Background Tasks.

use crate::leftover::{Leftover, StopFailure};
use std::time::Duration;

/// Holds one process, checked to be the recorded one.
pub trait Recorded {
    fn ended_within(&self, limit: Duration) -> Result<bool, StopFailure>;
    /// Ends the very process held. `None` on a system that can only signal by number.
    fn end(&self) -> Option<Result<(), StopFailure>>;
}

#[derive(Debug, PartialEq, Eq)]
pub struct Waited {
    pub ended: bool,
    pub failures: Vec<StopFailure>,
}

/// `own_limit` is how long a supervisor may take to end its own tree. One that still runs then has stopped working.
pub fn await_end(
    recorded: &impl Recorded,
    own_limit: Duration,
    limit: Duration,
) -> Result<Waited, Leftover> {
    if recorded
        .ended_within(own_limit)
        .map_err(|why| Leftover::uncounted(why, Vec::new()))?
    {
        return Ok(Waited {
            ended: true,
            failures: Vec::new(),
        });
    }
    let Some(sent) = recorded.end() else {
        return Ok(Waited {
            ended: false,
            failures: Vec::new(),
        });
    };
    let failures: Vec<StopFailure> = sent.err().into_iter().collect();
    match recorded.ended_within(limit) {
        Ok(ended) => Ok(Waited { ended, failures }),
        Err(why) => Err(Leftover::uncounted(why, failures)),
    }
}

#[cfg(test)]
mod tests {
    use super::{Recorded, Waited, await_end};
    use crate::leftover::{Leftover, StopFailure};
    use std::cell::{Cell, RefCell};
    use std::time::Duration;

    const OWN: Duration = Duration::from_secs(3);
    const LIMIT: Duration = Duration::from_secs(7);

    struct Fake {
        ends_itself: bool,
        ends_when_told: bool,
        can_be_ended: Option<Result<(), StopFailure>>,
        wait_fails: Option<StopFailure>,
        told: Cell<bool>,
        waits: RefCell<Vec<Duration>>,
    }

    impl Recorded for Fake {
        fn ended_within(&self, limit: Duration) -> Result<bool, StopFailure> {
            self.waits.borrow_mut().push(limit);
            match &self.wait_fails {
                Some(why) => Err(why.clone()),
                None => Ok(self.ends_itself || (self.told.get() && self.ends_when_told)),
            }
        }
        fn end(&self) -> Option<Result<(), StopFailure>> {
            self.told.set(self.can_be_ended.is_some());
            self.can_be_ended.clone()
        }
    }

    fn stuck() -> Fake {
        Fake {
            ends_itself: false,
            ends_when_told: true,
            can_be_ended: Some(Ok(())),
            wait_fails: None,
            told: Cell::new(false),
            waits: RefCell::default(),
        }
    }

    fn judge(fake: &Fake) -> Result<Waited, Leftover> {
        await_end(fake, OWN, LIMIT)
    }

    fn waited(ended: bool, failures: Vec<StopFailure>) -> Result<Waited, Leftover> {
        Ok(Waited { ended, failures })
    }

    #[test]
    fn a_supervisor_that_ends_its_own_tree_in_time_is_not_told_to_end() {
        let ending = Fake {
            ends_itself: true,
            ..stuck()
        };
        assert_eq!(judge(&ending), waited(true, Vec::new()));
        assert!(!ending.told.get());
        assert_eq!(*ending.waits.borrow(), [OWN]);
    }

    #[test]
    fn a_supervisor_past_its_own_limit_is_ended_and_its_end_checked() {
        let past = stuck();
        assert_eq!(judge(&past), waited(true, Vec::new()));
        assert!(past.told.get());
        assert_eq!(*past.waits.borrow(), [OWN, LIMIT]);
    }

    #[test]
    fn a_supervisor_that_does_not_end_is_reported_with_what_failed() {
        let refused = StopFailure::RecordedEnd { error: 5 };
        let kept = Fake {
            ends_when_told: false,
            can_be_ended: Some(Err(refused.clone())),
            ..stuck()
        };
        assert_eq!(judge(&kept), waited(false, vec![refused]));
    }

    #[test]
    fn a_supervisor_that_only_its_number_could_reach_is_left_running() {
        let numbered = Fake {
            can_be_ended: None,
            ..stuck()
        };
        assert_eq!(judge(&numbered), waited(false, Vec::new()));
        assert_eq!(*numbered.waits.borrow(), [OWN]);
    }

    #[test]
    fn a_wait_that_fails_does_not_tell_that_the_supervisor_still_runs() {
        let why = StopFailure::RecordedWait { error: 6 };
        let unread = Fake {
            wait_fails: Some(why.clone()),
            ..stuck()
        };
        assert_eq!(judge(&unread), Err(Leftover::uncounted(why, Vec::new())));
        assert!(!unread.told.get());
    }
}
