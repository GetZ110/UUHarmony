use std::time::{Duration, Instant};

const MIN_INTERVAL: Duration = Duration::from_millis(250);
const SILENCE: Duration = Duration::from_millis(500);

/// A stalled RTCP write must not delay peer teardown or block the other
/// video routes indefinitely. False means the processor should exit.
pub(crate) async fn send_while_open(
    done: &mut tokio::sync::watch::Receiver<bool>,
    write: impl std::future::Future<Output = ()>,
) -> bool {
    tokio::select! {
        biased;
        _ = done.changed() => false,
        _ = tokio::time::timeout(MIN_INTERVAL, write) => true,
    }
}

/// One per Mac video route. Only a new presentation proves recovery: an
/// accepted AU, RTP padding or an unchanged picture cannot stop the timer.
#[derive(Default, Clone)]
pub(crate) struct Watchdog {
    last_frame: Option<Instant>,
    rendered: u32,
    last_pli: Option<Instant>,
    attempts: u8,
    urgent: bool,
    unlock_used: bool,
}

impl Watchdog {
    pub fn reset_route(&mut self) {
        // Keep the rate limit even across rapid screen/SSRC changes.
        *self = Self {
            last_pli: self.last_pli,
            ..Self::default()
        };
    }

    pub fn poll(
        &mut self,
        now: Instant,
        rendered: u32,
        need_idr: bool,
        loss: bool,
        unlocked: bool,
    ) -> bool {
        if rendered != 0 && self.rendered != rendered {
            self.reset_route();
            self.rendered = rendered;
            self.last_frame = Some(now);
            return false;
        }
        // A single unlock edge can shorten an existing long lock-screen
        // backoff. Repeated reports or rejected P-frames cannot restart it.
        if unlocked && !self.unlock_used {
            self.urgent = true;
            self.unlock_used = true;
        }
        let quiet = now.saturating_duration_since(*self.last_frame.get_or_insert(now));
        let since_pli = self
            .last_pli
            .map_or(Duration::MAX, |t| now.saturating_duration_since(t));
        if since_pli < MIN_INTERVAL {
            return false;
        }
        if !self.urgent {
            if self.attempts == 0 {
                let delay = if need_idr || self.rendered == 0 {
                    MIN_INTERVAL
                } else {
                    SILENCE
                };
                if !loss && quiet < delay {
                    return false;
                }
            } else {
                let delay = match self.attempts {
                    _ if self.rendered == 0 && quiet < Duration::from_secs(12) => {
                        crate::multistream::startup_pli_delay(self.attempts)
                    }
                    1 | 2 => crate::multistream::startup_pli_delay(self.attempts),
                    3 => Duration::from_secs(2),
                    _ => Duration::from_secs(4),
                };
                if since_pli < delay {
                    return false;
                }
            }
        }
        if self.urgent {
            self.attempts = 0;
            self.urgent = false;
        }
        self.last_pli = Some(now);
        self.attempts = self.attempts.saturating_add(1);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn teardown_cancels_blocked_feedback_and_wins_over_ready_write() {
        let (stop, mut done) = tokio::sync::watch::channel(false);
        assert!(send_while_open(&mut done, async {}).await);
        let blocked = send_while_open(&mut done, async {
            stop.send(true).unwrap();
            std::future::pending::<()>().await;
        });
        assert!(!blocked.await);
        stop.send(true).unwrap();
        assert!(!send_while_open(&mut done, async { panic!("sent after close") }).await);
    }

    #[test]
    fn smooth_playback_then_silence_after_startup_recovers_on_render() {
        let start = Instant::now();
        let mut w = Watchdog::default();
        let mut sample = |ms, n| w.poll(start + Duration::from_millis(ms), n, false, false, false);
        for frame in 1..=400 {
            assert!(!sample(u64::from(frame) * 40, frame));
        }
        assert!(!sample(16499, 400));
        assert!(sample(16500, 400));
        assert!(!sample(16999, 400));
        assert!(sample(17000, 400));
        assert!(!sample(18000, 401)); // recovery wins over a due retry
        assert!(!sample(18499, 401));
        assert!(sample(18500, 401));
    }

    #[test]
    fn decoder_resync_is_bounded_even_with_continuous_rejections() {
        let start = Instant::now();
        let mut w = Watchdog::default();
        assert!(!w.poll(start, 8, false, false, false));
        let sent: Vec<_> = (1..=16000)
            .filter(|&ms| w.poll(start + Duration::from_millis(ms), 8, true, ms > 250, false))
            .collect();
        assert_eq!(sent, [250, 750, 1750, 3750, 7750, 11750, 15750]);
        assert!(!w.poll(start + Duration::from_secs(16), 9, false, true, false));
    }

    #[test]
    fn unlock_expedites_stalled_track_once_and_keeps_minimum_interval() {
        let start = Instant::now();
        let mut w = Watchdog::default();
        let mut sample = |ms, frame, unlock| {
            w.poll(
                start + Duration::from_millis(ms),
                frame,
                false,
                false,
                unlock,
            )
        };
        assert!(!sample(0, 1, false));
        for ms in [500, 1000, 2000, 4000, 8000, 12000] {
            assert!(sample(ms, 1, false));
        }
        assert!(!sample(12001, 1, true));
        assert!(sample(12250, 1, false));
        assert!(!sample(12500, 1, true));
        assert!(!sample(12750, 2, false));
        assert!(sample(12760, 2, true));
        assert!(!sample(12770, 3, false));
        assert!(!sample(13269, 3, false));
    }

    #[test]
    fn route_change_discards_old_frame_and_keeps_throttle() {
        let start = Instant::now();
        let mut w = Watchdog::default();
        assert!(!w.poll(start, 0, true, false, false));
        assert!(w.poll(start + MIN_INTERVAL, 0, true, false, false));
        w.reset_route();
        assert!(!w.poll(start + MIN_INTERVAL, 0, true, true, false));
        assert!(w.poll(start + SILENCE, 0, true, true, false));
        assert!(!w.poll(start + Duration::from_secs(1), 1, false, false, false));
    }
}
