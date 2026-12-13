use crate::notification_positions::NotificationPositions;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct WasmNotificationPositions(NotificationPositions);

#[wasm_bindgen]
impl WasmNotificationPositions {
    #[wasm_bindgen(constructor)]
    pub fn new(floor: f64) -> Self {
        Self(NotificationPositions::new(floor as i64))
    }

    pub fn floor(&self) -> f64 {
        self.0.floor() as f64
    }

    pub fn observe(&mut self, seq: f64, create: bool) -> bool {
        self.0.observe(seq as i64, create)
    }

    pub fn advance(&mut self, through: f64) {
        self.0.advance(through as i64);
    }
}
