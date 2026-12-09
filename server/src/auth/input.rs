use super::ApiError;

const MAX_PASSWORD_BYTES: usize = 1024;

pub(super) fn valid_new_password(value: &str) -> bool {
    value.chars().count() >= 12 && value.len() <= MAX_PASSWORD_BYTES
}

pub(super) fn validate_current_password(value: &str) -> Result<(), ApiError> {
    if value.is_empty() || value.len() > MAX_PASSWORD_BYTES {
        return Err(ApiError::bad_request());
    }
    Ok(())
}

pub(super) fn validate_name_length(trimmed: &str) -> Result<(), ApiError> {
    if trimmed.is_empty() || trimmed.chars().count() > 200 {
        return Err(ApiError::bad_request());
    }
    Ok(())
}

// PostgreSQL text cannot represent NUL. Check raw input before normalization or DB work.
pub(crate) fn validate_text(value: &str) -> Result<(), ApiError> {
    if value.contains('\0') {
        return Err(ApiError::bad_request());
    }
    Ok(())
}

pub(super) fn email(value: &str) -> Result<String, ApiError> {
    validate_text(value)?;
    let value = value.trim().to_lowercase();
    let Some((local, domain)) = value.split_once('@') else {
        return Err(ApiError::bad_request());
    };
    if value.len() > 254
        || local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || value.chars().any(char::is_whitespace)
    {
        return Err(ApiError::bad_request());
    }
    Ok(value)
}
