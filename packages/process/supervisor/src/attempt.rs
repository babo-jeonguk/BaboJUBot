use std::time::{Duration, Instant};

#[cfg(unix)]
pub fn all_of<F>(results: impl IntoIterator<Item = Result<(), F>>) -> Result<(), Vec<F>> {
    let failures: Vec<F> = results.into_iter().filter_map(Result::err).collect();
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures)
    }
}

/// Kept once each: a signal repeated on every look fails the same way each time.
pub struct Failures<F: PartialEq>(Vec<F>);

impl<F: PartialEq> Default for Failures<F> {
    fn default() -> Self {
        Failures(Vec::new())
    }
}

impl<F: PartialEq> Failures<F> {
    pub fn note(&mut self, result: Result<(), Vec<F>>) {
        if let Err(failures) = result {
            for failure in failures {
                self.add(failure);
            }
        }
    }

    pub fn add(&mut self, failure: F) {
        if !self.0.contains(&failure) {
            self.0.push(failure);
        }
    }

    pub fn into_vec(self) -> Vec<F> {
        self.0
    }
}

#[derive(Debug, PartialEq)]
pub enum Left<L, F> {
    Nothing,
    Some(L),
    Unknown(F),
}

/// Sleeps before the next look, but never past `until`. Gives how long it slept.
pub fn pause(until: Instant) -> Duration {
    let rest = crate::protocol::POLL.min(until.saturating_duration_since(Instant::now()));
    std::thread::sleep(rest);
    rest
}

/// A failed look is tried again until then: it tells nothing about whether the tree ended. It stays among the failures.
/// `look` gives `None` when nothing is left.
pub fn wait_until_empty<L, F: Clone + PartialEq>(
    until: Instant,
    mut look: impl FnMut() -> Result<Option<L>, F>,
    mut between: impl FnMut() -> Result<(), Vec<F>>,
    failures: &mut Failures<F>,
) -> Left<L, F> {
    loop {
        let left = match look() {
            Ok(None) => return Left::Nothing,
            Ok(Some(left)) => Left::Some(left),
            Err(why) => {
                failures.add(why.clone());
                Left::Unknown(why)
            }
        };
        if Instant::now() >= until {
            return left;
        }
        failures.note(between());
        pause(until);
    }
}

#[cfg(test)]
mod tests {
    use super::{Failures, Left, pause, wait_until_empty};
    use crate::protocol::POLL;
    use std::cell::Cell;
    use std::time::{Duration, Instant};

    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    enum TestFailure {
        #[default]
        Refused,
        #[cfg_attr(windows, allow(dead_code))]
        Failed(usize),
        CouldNotLook,
    }

    #[cfg(unix)]
    #[test]
    fn every_step_runs_and_every_failure_is_kept() {
        use super::all_of;
        let ran = Cell::new(0);
        let step = |fails: bool| {
            ran.set(ran.get() + 1);
            if fails {
                Err(TestFailure::Failed(ran.get()))
            } else {
                Ok(())
            }
        };
        assert_eq!(
            all_of([true, false, true].map(step)),
            Err(vec![TestFailure::Failed(1), TestFailure::Failed(3)])
        );
        assert_eq!(ran.get(), 3);
        assert_eq!(all_of([Ok::<(), TestFailure>(()), Ok(())]), Ok(()));
    }

    #[test]
    fn a_failed_look_is_tried_again_until_the_limit() {
        let looks = Cell::new(0);
        let mut failures: Failures<TestFailure> = Failures::default();
        let left = wait_until_empty(
            Instant::now() + Duration::from_secs(5),
            || {
                looks.set(looks.get() + 1);
                if looks.get() == 1 {
                    Err(TestFailure::CouldNotLook)
                } else {
                    Ok(None::<()>)
                }
            },
            || Ok(()),
            &mut failures,
        );
        assert_eq!(left, Left::Nothing);
        assert_eq!(failures.0, vec![TestFailure::CouldNotLook]);
        let left = wait_until_empty(
            Instant::now(),
            || Err::<Option<()>, _>(TestFailure::CouldNotLook),
            || Ok(()),
            &mut failures,
        );
        assert_eq!(left, Left::Unknown(TestFailure::CouldNotLook));
    }

    #[test]
    fn work_that_used_up_the_time_is_followed_by_one_last_look_without_a_sleep() {
        let until = Instant::now() + Duration::from_secs(1);
        let looks = Cell::new(0);
        let left = wait_until_empty(
            until,
            || {
                looks.set(looks.get() + 1);
                Ok::<_, TestFailure>(Some(()))
            },
            || {
                std::thread::sleep(until.saturating_duration_since(Instant::now()));
                Ok(())
            },
            &mut Failures::default(),
        );
        assert_eq!(left, Left::Some(()));
        assert_eq!(looks.get(), 2);
        assert_eq!(pause(until), Duration::ZERO);
        assert_eq!(pause(Instant::now() + Duration::from_secs(60)), POLL);
    }

    #[test]
    fn a_repeated_failure_is_kept_once() {
        let mut failures: Failures<TestFailure> = Failures::default();
        failures.note(Err(vec![TestFailure::Refused, TestFailure::Refused]));
        failures.note(Ok(()));
        failures.note(Err(vec![TestFailure::Refused]));
        assert_eq!(failures.0, vec![TestFailure::Refused]);
    }
}
