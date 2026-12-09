use super::queries;
use crate::auth::{
    AccountAuth, Action, Actor, ApiError, Digest, Resource, Role, Sha256, activity, authorization,
    hash_password,
    input::{email, valid_new_password, validate_name_length, validate_text},
    members, organizations,
};
use crate::{AppState, database};
use axum::http::StatusCode;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub(super) async fn accept(
    state: AppState,
    org: Uuid,
    account: Option<AccountAuth>,
    token: &str,
    supplied_email: &str,
    name: &str,
    password: Option<String>,
) -> Result<(Uuid, String, Role, String), ApiError> {
    let (hash, supplied_email, name) = check_input(token, supplied_email, name)?;
    let invited_email =
        check_invite_before_hashing(&state.pool, org, &hash, &supplied_email).await?;
    let password_hash =
        prepare_password(&state, account.is_some(), &invited_email, password).await?;
    let name = name.to_owned();

    // Request cancellation must leave the transaction and its post-commit signal running.
    tokio::spawn(commit_acceptance(
        state,
        org,
        account,
        hash,
        name,
        password_hash,
    ))
    .await?
}

fn check_input<'a>(
    token: &str,
    supplied_email: &str,
    name: &'a str,
) -> Result<(Vec<u8>, String, &'a str), ApiError> {
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid_invite());
    }
    let hash = Sha256::digest(token.as_bytes()).to_vec();
    let supplied_email = email(supplied_email)?;
    let name = name.trim();
    validate_name_length(name)?;
    validate_text(name)?;
    Ok((hash, supplied_email, name))
}

async fn check_invite_before_hashing(
    pool: &PgPool,
    org: Uuid,
    hash: &[u8],
    supplied_email: &str,
) -> Result<String, ApiError> {
    // Validate before expensive hashing, then validate again under the consumption lock.
    let (invited_email, _, _) =
        database::organization_read_only(pool, org, async |tx: &mut PgConnection| {
            valid_invite(tx, org, hash, false).await
        })
        .await?;
    if supplied_email != invited_email {
        return Err(invalid_invite());
    }
    Ok(invited_email)
}

async fn prepare_password(
    state: &AppState,
    signed_in: bool,
    invited_email: &str,
    password: Option<String>,
) -> Result<Option<String>, ApiError> {
    if signed_in {
        if password.is_some() {
            return Err(ApiError::bad_request());
        }
        return Ok(None);
    }
    if queries::account_exists(&state.pool, invited_email).await? {
        return Err(sign_in_required());
    }
    let password = password.ok_or_else(ApiError::bad_request)?;
    if !valid_new_password(&password) {
        return Err(ApiError::bad_request());
    }
    Ok(Some(
        hash_password(password, state.password_workers, state.entropy.clone()).await?,
    ))
}

async fn commit_acceptance(
    state: AppState,
    org: Uuid,
    account: Option<AccountAuth>,
    hash: Vec<u8>,
    name: String,
    password_hash: Option<String>,
) -> Result<(Uuid, String, Role, String), ApiError> {
    let (id, name, role, organization_name, notice) =
        database::organization(&state.pool, org, async |tx: &mut PgConnection| {
            // Order matches Role changes; concurrent acceptances and Owner transitions serialize.
            organizations::lock_organization(&mut *tx, org).await?;
            let (invited_email, role, created_by) =
                valid_invite(&mut *tx, org, &hash, true).await?;
            authorize_issuer(tx, org, created_by, role).await?;
            let account_id = resolve_account(tx, account, invited_email, password_hash).await?;

            // Reactivation preserves id, revision and history. Historical Channel grants stay stale.
            let existing = queries::existing_member(tx, org, account_id).await?;
            let notice = if let Some(id) = existing {
                state
                    .session_changes
                    .capture_activity(tx, org, id, activity::ChangeScope::Membership)
                    .await?
            } else {
                None
            };
            let (id, name, role) = activate_member(tx, org, account_id, name, role).await?;

            // The expiry check is repeated at consumption, so time spent hashing/waiting grants nothing.
            if queries::consume_invite(tx, org, hash).await? != 1 {
                return Err(invalid_invite());
            }
            let organization_name = queries::organization_name(tx, org).await?;
            Ok::<_, ApiError>((id, name, role, organization_name, notice))
        })
        .await?;

    if let Some(notice) = notice {
        notice.committed(state.pool.clone());
    } else {
        state
            .session_changes
            .directory_changed(state.pool.clone(), org, id);
    }
    Ok((id, name, role, organization_name))
}

async fn resolve_account(
    tx: &mut PgConnection,
    account: Option<AccountAuth>,
    invited_email: String,
    password_hash: Option<String>,
) -> Result<Uuid, ApiError> {
    if let Some(account) = account {
        if !queries::account_matches(tx, account.account_id, &invited_email, account.token_hash)
            .await?
        {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "invite_account_mismatch",
                None,
            ));
        }
        Ok(account.account_id)
    } else {
        queries::insert_account(tx, invited_email, password_hash)
            .await?
            .ok_or_else(sign_in_required)
    }
}

async fn authorize_issuer(
    tx: &mut PgConnection,
    org: Uuid,
    created_by: Uuid,
    role: Role,
) -> Result<(), ApiError> {
    // The Organization lock fences Role/deactivation writes, including their DB trigger.
    let issuer_role = queries::active_issuer_role(tx, org, created_by)
        .await?
        .ok_or_else(unauthorized_issuer)?;
    authorization::require(
        Actor::Member {
            organization: org,
            role: issuer_role,
            channel_member: false,
            channel_manager: false,
        },
        Action::Invite(role),
        Resource::Organization(org),
    )
    .map_err(|_| unauthorized_issuer())
}

async fn activate_member(
    tx: &mut PgConnection,
    org: Uuid,
    account_id: Uuid,
    name: String,
    role: Role,
) -> Result<(Uuid, String, Role), ApiError> {
    queries::upsert_member(tx, org, account_id, name, role)
        .await
        .map_err(members::member_write_error)?
        .ok_or(ApiError(
            StatusCode::CONFLICT,
            "member_already_active",
            None,
        ))
}

async fn valid_invite(
    tx: &mut PgConnection,
    org: Uuid,
    hash: &[u8],
    lock: bool,
) -> Result<(String, Role, Uuid), ApiError> {
    queries::find_valid_invite(tx, org, hash, lock)
        .await?
        .ok_or_else(invalid_invite)
}

pub(in crate::auth::invites) fn invalid_invite() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, "invite_unavailable", None)
}

fn unauthorized_issuer() -> ApiError {
    ApiError(StatusCode::FORBIDDEN, "invite_issuer_unauthorized", None)
}

fn sign_in_required() -> ApiError {
    ApiError(StatusCode::CONFLICT, "invite_sign_in_required", None)
}
