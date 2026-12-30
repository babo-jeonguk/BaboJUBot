//! The supervisor a server recorded and lost: it ends its own tree once its control channel closes, so it is waited for, not signalled.
//! docs/providers.md#run-launch-cancellation-recovery-and-background-tasks.

use crate::leftover::{
    Cause, LeftProgram, Leftover, Place, ProgramsLeft, StopFailure, SupervisorGone,
};
use crate::protocol;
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

/// Windows: the job that holds the run's tree is only its supervisor's, so the supervisor's end is all that can be seen.
/// `None` is one that was already gone.
#[cfg_attr(unix, allow(dead_code))]
pub fn await_gone(
    pid: i32,
    supervisor: Option<&impl Recorded>,
) -> Result<SupervisorGone, Leftover> {
    let Some(supervisor) = supervisor else {
        return Ok(SupervisorGone::default());
    };
    let Waited { ended, failures } =
        await_end(supervisor, protocol::OWN_END_LIMIT, protocol::END_LIMIT)?;
    if ended {
        return Ok(SupervisorGone { failures });
    }
    Err(Leftover {
        cause: Cause::TreeNotEnded(ProgramsLeft {
            listed: vec![LeftProgram {
                place: Place::Outside,
                pid,
                name: None,
            }],
            outside: 1,
            ..ProgramsLeft::default()
        }),
        failures,
    })
}

#[cfg(test)]
mod tests {
    use super::{Recorded, Waited, await_end, await_gone};
    use crate::leftover::{Leftover, StopFailure, gone_messages};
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

    #[test]
    fn a_supervisor_that_ended_or_was_already_gone_is_told_as_gone_and_not_as_an_ended_tree() {
        let answer = |supervisor: Option<&Fake>| gone_messages(&await_gone(42, supervisor));
        assert_eq!(answer(None), ["supervisor-gone"]);
        assert_eq!(answer(Some(&stuck())), ["supervisor-gone"]);
        let refused = Fake {
            can_be_ended: Some(Err(StopFailure::RecordedEnd { error: 5 })),
            ..stuck()
        };
        assert_eq!(
            answer(Some(&Fake {
                ends_when_told: false,
                ..refused
            })),
            [
                "left-program outside 42",
                "left TREE_NOT_ENDED 0 1 0: 1 (the tree did not end: 0 in the process group, 1 outside it, 0 that could not be checked; the recorded process could not be ended: error 5)"
            ]
        );
    }
}
