use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

const WAIT_BITS: u32 = 24;
const CHECKOUT_BITS: u32 = 7;
const WAIT_PEAK: u32 = WAIT_BITS;
const CHECKOUT: u32 = 2 * WAIT_BITS;
const CHECKOUT_PEAK: u32 = CHECKOUT + CHECKOUT_BITS;
const WAIT_MAX: u64 = (1 << WAIT_BITS) - 1;
const CHECKOUT_MAX: u64 = (1 << CHECKOUT_BITS) - 1;
const INVALID: u64 = 1 << (CHECKOUT_PEAK + CHECKOUT_BITS);

// Isolate the CAS word from the independently updated legacy counters.
#[repr(align(128))]
#[derive(Default)]
pub(super) struct Peaks(AtomicU64);

impl Peaks {
    // All transitions and the cut share one modification order. A failed CAS
    // recomputes against the whole new word, including any intervening cut.
    #[inline]
    fn update(
        &self,
        mut change: impl FnMut(u64) -> (u64, bool),
        mut retry: impl FnMut(),
    ) -> (u64, bool) {
        let mut old = self.0.load(Relaxed);
        loop {
            let (new, armed) = change(old);
            match self.0.compare_exchange_weak(old, new, Relaxed, Relaxed) {
                Ok(_) => return (old, armed),
                Err(actual) => {
                    old = actual;
                    retry();
                    std::hint::spin_loop();
                }
            }
        }
    }

    #[inline]
    pub(super) fn enter(&self) -> bool {
        self.enter_with(|| {})
    }

    #[inline]
    pub(super) fn enter_with(&self, retry: impl FnMut()) -> bool {
        self.update(
            |old| {
                let current = old & WAIT_MAX;
                if old & INVALID != 0 || current == WAIT_MAX {
                    return (old | INVALID, false);
                }
                let peak = (old >> WAIT_PEAK) & WAIT_MAX;
                (
                    old + 1 + ((current + 1).saturating_sub(peak) << WAIT_PEAK),
                    true,
                )
            },
            retry,
        )
        .1
    }

    #[inline]
    pub(super) fn convert(&self) -> bool {
        self.convert_with(|| {})
    }

    #[inline]
    pub(super) fn convert_with(&self, retry: impl FnMut()) -> bool {
        self.update(
            |old| {
                let next = old - 1;
                let current = (old >> CHECKOUT) & CHECKOUT_MAX;
                if old & INVALID != 0 || current == CHECKOUT_MAX {
                    return (next | INVALID, false);
                }
                let peak = (old >> CHECKOUT_PEAK) & CHECKOUT_MAX;
                (
                    next + (1 << CHECKOUT) + ((current + 1).saturating_sub(peak) << CHECKOUT_PEAK),
                    true,
                )
            },
            retry,
        )
        .1
    }

    #[inline]
    pub(super) fn leave_wait(&self) {
        self.0.fetch_sub(1, Relaxed);
    }

    #[inline]
    pub(super) fn leave_checkout(&self) {
        self.0.fetch_sub(1 << CHECKOUT, Relaxed);
    }

    pub(super) fn cut(&self) -> Counts {
        let (old, _) = self.update(|old| (seed(old), false), || {});
        Counts(old)
    }

    #[cfg(test)]
    pub(super) fn force_maximum_row(&self) {
        self.0.store(
            INVALID
                | WAIT_MAX
                | (WAIT_MAX << WAIT_PEAK)
                | (CHECKOUT_MAX << CHECKOUT)
                | (CHECKOUT_MAX << CHECKOUT_PEAK),
            Relaxed,
        );
    }

    #[cfg(test)]
    pub(super) fn current(&self) -> Counts {
        Counts(self.0.load(Relaxed))
    }
}

fn seed(old: u64) -> u64 {
    let waiting = old & WAIT_MAX;
    let checkout = (old >> CHECKOUT) & CHECKOUT_MAX;
    (old & INVALID)
        | waiting
        | (waiting << WAIT_PEAK)
        | (checkout << CHECKOUT)
        | (checkout << CHECKOUT_PEAK)
}

pub(super) struct Counts(u64);

impl Counts {
    #[cfg(test)]
    pub(super) fn waiting(&self) -> u64 {
        self.0 & WAIT_MAX
    }

    pub(super) fn checkout(&self) -> u64 {
        (self.0 >> CHECKOUT) & CHECKOUT_MAX
    }

    pub(super) fn checkout_peak(&self) -> u64 {
        (self.0 >> CHECKOUT_PEAK) & CHECKOUT_MAX
    }

    pub(super) fn waiting_peak(&self) -> u64 {
        (self.0 >> WAIT_PEAK) & WAIT_MAX
    }

    pub(super) fn valid(&self) -> bool {
        self.0 & INVALID == 0
    }
}

#[cfg(test)]
mod tests;
