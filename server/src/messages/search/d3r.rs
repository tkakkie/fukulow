use super::*;
use ring::aead::LessSafeKey;

const PAGE_SQL: &str = include_str!("page.sql");
pub(in crate::messages) const EDIT_TERMS_SQL: &str = include_str!("edit_terms.sql");
const DRIVING_CANDIDATE_LIMIT: usize = 8;

pub(in crate::messages) fn driving_candidates<'a>(
    tokens: &[&'a str],
    longest: &'a str,
) -> Vec<&'a str> {
    let first = longest
        .char_indices()
        .nth(3)
        .map_or(longest, |(end, _)| &longest[..end]);
    let mut last_grams = Vec::new();
    let mut bigrams = Vec::new();
    let mut remaining = Vec::new();
    for (token_index, &token) in tokens.iter().enumerate() {
        let offsets: Vec<_> = token
            .char_indices()
            .map(|(offset, _)| offset)
            .chain(std::iter::once(token.len()))
            .collect();
        if offsets.len() == 3 {
            bigrams.push(token);
        }
        let mut grams = offsets.windows(4).enumerate();
        if let Some((_, last)) = grams.next_back() {
            last_grams.push(&token[last[0]..last[3]]);
        }
        for (position, window) in grams {
            let gram = &token[window[0]..window[3]];
            // Start with each token's prefix, then visit interior positions at decreasing spacing.
            let spacing = position.trailing_zeros();
            let has_digit = gram.bytes().any(|byte| byte.is_ascii_digit());
            remaining.push((
                !has_digit,
                std::cmp::Reverse(spacing),
                token_index,
                position,
                gram,
            ));
        }
    }
    remaining.sort_unstable();
    let mut ranked = Vec::with_capacity(DRIVING_CANDIDATE_LIMIT);
    for gram in std::iter::once(first)
        .chain(last_grams)
        .chain(bigrams)
        .chain(remaining.into_iter().map(|(_, _, _, _, gram)| gram))
    {
        if !ranked.contains(&gram) {
            ranked.push(gram);
            if ranked.len() == DRIVING_CANDIDATE_LIMIT {
                break;
            }
        }
    }
    ranked
}

pub struct D3rEngine {
    pub(super) admission: admission::Limiter,
    pub(super) cursor_key: LessSafeKey,
}

impl D3rEngine {
    pub(super) async fn search(
        &self,
        tx: &mut PgConnection,
        scopes: &[Uuid],
        request: EngineQuery<'_>,
    ) -> Result<CandidatePage, SearchError> {
        // Generic plans do not see the probe value when choosing the plan.
        sqlx::query("SET LOCAL plan_cache_mode = force_generic_plan")
            .execute(&mut *tx)
            .await?;
        let normalized: String = sqlx::query_scalar("SELECT public.fukulow_search_normalize($1)")
            .bind(request.raw)
            .fetch_one(&mut *tx)
            .await?;
        let tokens: Vec<_> = normalized.split_whitespace().collect();
        let longest = tokens
            .iter()
            .copied()
            .max_by_key(|token| token.chars().count())
            .filter(|token| token.chars().count() >= 2)
            .ok_or_else(query_too_short)?;

        let scope = cursor::Scope::new(
            request.organization,
            request.member,
            request.filter,
            &normalized,
        );
        let position = request
            .cursor
            .map(|token| scope.decode(&self.cursor_key, token))
            .transpose()?;
        let (before_at, before_id) = match position.as_ref() {
            Some(position) => (position.created_at.as_str(), position.id),
            None => ("infinity", Uuid::max()),
        };

        let mut candidates: Vec<(Uuid, String)> = if scopes.is_empty() {
            Vec::new()
        } else {
            sqlx::query_as(PAGE_SQL)
                .bind(request.organization)
                .bind(scopes)
                .bind(driving_candidates(&tokens, longest))
                .bind(tokens)
                .bind(before_at)
                .bind(before_id)
                .bind(request.page_size as i64)
                .fetch_all(tx)
                .await?
        };
        let next_cursor = if candidates.len() > request.page_size {
            candidates.pop();
            candidates
                .last()
                .map(|(id, created_at)| {
                    scope.encode(
                        &self.cursor_key,
                        &cursor::Position {
                            created_at: created_at.clone(),
                            id: *id,
                        },
                    )
                })
                .transpose()?
        } else {
            None
        };
        Ok(CandidatePage {
            candidates,
            next_cursor,
        })
    }

    pub(super) async fn index_send(
        tx: &mut commit::Transaction,
        organization: Uuid,
        message: &Message,
        terms: &super::extractor::Terms,
    ) -> Result<(), sqlx::Error> {
        let terms = terms.iter();
        if terms.len() == 0 {
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
             SELECT $1, $2, term, $3::text::timestamptz, $4
             FROM unnest($5::text[]) AS terms(term)",
        )
        .bind(organization)
        .bind(message.channel_id)
        .bind(&message.created_at)
        .bind(message.id)
        .bind(terms.collect::<Vec<_>>())
        .execute(tx.connection()?)
        .await?;
        Ok(())
    }

    pub(super) fn index_move(_tx: &mut commit::Transaction, _event: &MessageMoveEvent) {
        // Move changes Topic and version in the same Channel. Neither is indexed.
    }

    pub(super) async fn index_edit(
        tx: &mut PgConnection,
        organization: Uuid,
        (channel, created_at, message): (Uuid, &str, Uuid),
        old_terms: &extractor::Terms,
        new_terms: &extractor::Terms,
    ) -> Result<EditTermCounts, crate::database::InternalError> {
        let (deleted, inserted, unchanged, expected_deleted) =
            sqlx::query_as::<_, (i64, i64, i64, i64)>(EDIT_TERMS_SQL)
                .bind(organization)
                .bind(channel)
                .bind(created_at)
                .bind(message)
                .bind(old_terms.iter().collect::<Vec<_>>())
                .bind(new_terms.iter().collect::<Vec<_>>())
                .fetch_one(tx)
                .await?;
        if deleted != expected_deleted {
            return Err(crate::database::InternalError::Invariant);
        }
        Ok(EditTermCounts {
            deleted,
            inserted,
            unchanged,
        })
    }

    #[cfg(test)]
    pub(super) async fn index_fixture_edit(
        mut tx: commit::Transaction,
        organization: Uuid,
        message: Uuid,
        new_body: &str,
    ) -> Result<(commit::Transaction, EditTermCounts), crate::database::InternalError> {
        use crate::database::InternalError;

        let (channel, created_at, old_body): (Uuid, String, String) = sqlx::query_as(
            "SELECT channel_id, created_at::text, body FROM messages
             WHERE organization_id=$1 AND id=$2 AND NOT deleted FOR UPDATE",
        )
        .bind(organization)
        .bind(message)
        .fetch_one(tx.connection_mut()?)
        .await?;
        let extract = |body| {
            let normalized =
                extractor::normalize(body, || false).ok_or(InternalError::Invariant)?;
            extractor::Terms::new(normalized, || false).ok_or(InternalError::Invariant)
        };
        let old_terms = extract(&old_body)?;
        let new_terms = extract(new_body)?;

        sqlx::query(
            "UPDATE messages SET body=$3, version=version+1 WHERE organization_id=$1 AND id=$2",
        )
        .bind(organization)
        .bind(message)
        .bind(new_body)
        .execute(tx.connection_mut()?)
        .await?;

        let counts = match Self::index_edit(
            tx.connection_mut()?,
            organization,
            (channel, &created_at, message),
            &old_terms,
            &new_terms,
        )
        .await
        {
            Ok(counts) => counts,
            Err(error) => {
                tx.rollback().await?;
                return Err(error);
            }
        };
        Ok((tx, counts))
    }

    #[cfg(test)]
    pub(in crate::messages) async fn insert_terms(
        tx: &mut PgConnection,
        organization: Uuid,
        messages: &[Uuid],
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
             SELECT m.organization_id, m.channel_id, term, m.created_at, m.id
             FROM messages m CROSS JOIN LATERAL public.fukulow_search_terms(m.body) AS terms(term)
             WHERE m.organization_id=$1 AND m.id=ANY($2) AND NOT m.deleted",
        )
        .bind(organization)
        .bind(messages)
        .execute(tx)
        .await?;
        Ok(())
    }
}
