use std::io;
use std::process::Output;
use std::time::Duration;

use smol::process::Command;

/// Drain both pipes while waiting. If the timer wins, dropping the output future kills the
/// child and lets async-process reap it, even when a keyring prompt never returns.
pub(crate) fn timed_output(cmd: &mut Command, timeout: Duration) -> io::Result<Output> {
    smol::block_on(smol::future::or(cmd.kill_on_drop(true).output(), async {
        smol::Timer::after(timeout).await;
        Err(io::ErrorKind::TimedOut.into())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stalled_command_returns_a_timeout() {
        let err = timed_output(Command::new("sleep").arg("3"), Duration::from_millis(50)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    }
}
