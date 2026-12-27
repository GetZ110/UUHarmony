// SPDX-License-Identifier: GPL-3.0-only
// The ArkTS queue and native storage gate may both be occupied by a send.
// A synchronous, per-peer revision cancels queued and in-flight settings.
use std::{future::Future, time::Duration};
use tokio::sync::watch;

pub struct SettingWait(watch::Sender<u64>);

impl Default for SettingWait {
    fn default() -> Self { Self(watch::channel(0).0) }
}

impl SettingWait {
    pub fn cancel(&self, revision: u64) {
        self.0.send_if_modified(|value| {
            if revision <= *value { return false; }
            *value = revision;
            true
        });
    }

    pub fn stale(&self, revision: Option<u64>) -> bool {
        revision.is_some_and(|r| r != *self.0.borrow())
    }

    pub async fn wait_cancellable<F: Future>(&self, revision: Option<u64>, limit: Duration, send: F) -> Option<F::Output> {
        let Some(revision) = revision else { return tokio::time::timeout(limit, send).await.ok() };
        let mut cancel = self.0.subscribe();
        if *cancel.borrow_and_update() != revision { return None; }
        tokio::select! {
            biased;
            _ = cancel.changed() => None,
            result = tokio::time::timeout(limit, send) => result.ok(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "current_thread")]
    async fn release_interrupts_blocked_send_and_requery_without_a_worker_lock() {
        let waiter = SettingWait::default();
        let limit = Duration::from_secs(3);
        for rev in 0..2 {
            let blocked = waiter.wait_cancellable(Some(rev), limit, std::future::pending::<()>());
            tokio::pin!(blocked);
            tokio::select! {
                biased;
                _ = &mut blocked => panic!("send was not in flight"),
                _ = tokio::task::yield_now() => waiter.cancel(rev + 1),
            }
            assert_eq!(tokio::time::timeout(Duration::from_millis(200), blocked).await.unwrap(), None);
            assert!(waiter.stale(Some(rev)));
            assert!(waiter.wait_cancellable(Some(rev), limit, async { panic!("stale send") }).await.is_none());
        }
        waiter.cancel(1);
        assert_eq!(waiter.wait_cancellable(Some(2), limit, async { 7 }).await, Some(7));
        assert_eq!(SettingWait::default().wait_cancellable(Some(0), limit, async { 9 }).await, Some(9));
    }
}
