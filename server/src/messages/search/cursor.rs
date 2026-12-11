use super::*;
use crate::messages::cursor;
use ring::aead::LessSafeKey;

#[derive(Serialize, Deserialize)]
pub(super) struct Position {
    pub created_at: String,
    pub id: Uuid,
}

pub(super) struct Scope(Vec<u8>);

impl Scope {
    pub fn new(organization: Uuid, member: Uuid, channel: Option<Uuid>, query: &str) -> Self {
        let mut scope = Vec::new();
        scope.extend_from_slice(organization.as_bytes());
        scope.extend_from_slice(member.as_bytes());
        scope.push(u8::from(channel.is_some()));
        if let Some(channel) = channel {
            scope.extend_from_slice(channel.as_bytes());
        }
        scope.extend_from_slice(query.as_bytes());
        Self(scope)
    }

    pub fn encode(&self, key: &LessSafeKey, position: &Position) -> Result<String, ApiError> {
        cursor::encode(key, &self.0, position)
    }

    pub fn decode(&self, key: &LessSafeKey, token: &str) -> Result<Position, ApiError> {
        cursor::decode(key, &self.0, token).ok_or_else(invalid_cursor)
    }
}

pub(super) fn new_key() -> Result<LessSafeKey, &'static str> {
    cursor::new_key().map_err(|_| "Cannot initialize Search cursor key")
}

fn invalid_cursor() -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, "invalid_cursor", None)
}
