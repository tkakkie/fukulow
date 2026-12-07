use super::ApiError;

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
