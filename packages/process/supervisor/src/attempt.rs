use std::time::{Duration, Instant};

#[cfg(unix)]
pub fn all_of(results: impl IntoIterator<Item = Result<(), String>>) -> Result<(), String> {
    let failures: Vec<String> = results.into_iter().filter_map(Result::err).collect();
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

/// Kept once each: a signal repeated on every look fails the same way each time.
#[derive(Default)]
pub struct Failures(Vec<String>);

impl Failures {
    pub fn note(&mut self, result: Result<(), String>) {
        if let Err(failure) = result
            && !self.0.contains(&failure)
        {
            self.0.push(failure);
        }
    }

    pub fn reason(&self, head: &str, cause: &str) -> String {
        let mut parts = vec![cause.to_owned()];
        parts.extend(self.0.iter().cloned());
        format!("{head} ({})", parts.join("; "))
    }
}

#[derive(Debug, PartialEq)]
pub enum Left {
    Count(usize),
    Unknown(String),
}

impl Left {
    pub fn is_empty(&self) -> bool {
        *self == Left::Count(0)
    }
}

/// A failed look is tried again until the limit: it tells nothing about whether the tree ended.
pub fn wait_until_empty(
    limit: Duration,
    mut look: impl FnMut() -> Result<usize, String>,
    mut between: impl FnMut() -> Result<(), String>,
    failures: &mut Failures,
) -> Left {
    let deadline = Instant::now() + limit;
    loop {
        let left = match look() {
            Ok(count) => Left::Count(count),
            Err(why) => Left::Unknown(why),
        };
        if left.is_empty() || Instant::now() >= deadline {
            return left;
        }
        failures.note(between());
        std::thread::sleep(crate::protocol::POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::{Failures, Left, wait_until_empty};
    use std::cell::Cell;
    use std::time::Duration;

    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    enum TestFailure {
        #[default]
        Refused,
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
            Duration::from_secs(5),
            || {
                looks.set(looks.get() + 1);
                if looks.get() == 1 {
                    Err(TestFailure::CouldNotLook)
                } else {
                    Ok(0)
                }
            },
            || Ok(()),
            &mut failures,
        );
        assert_eq!(left, Left::Count(0));
        let left = wait_until_empty(
            Duration::ZERO,
            || Err(TestFailure::CouldNotLook),
            || Ok(()),
            &mut failures,
        );
        assert_eq!(left, Left::Unknown(TestFailure::CouldNotLook));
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
