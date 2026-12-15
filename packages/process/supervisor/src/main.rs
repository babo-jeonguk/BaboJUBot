mod attempt;
mod leftover;
#[cfg(unix)]
mod marked;
mod protocol;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

fn main() {
    std::process::exit(system::run());
}
