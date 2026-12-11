use std::sync::LazyLock;

use uuid::Uuid;

use super::preparation::PreparedSend;
use super::receipt::{committed, receipt};
use crate::{
    AppState, channels,
    messages::{
        Message, MessageError, SendMessageRequest, admission, commit, guards::check_visibility,
        history, log, mentions, message_from_row, replies, require_visible, row::MESSAGE_COLUMNS,
        search, topics,
    },
};

pub(in crate::messages) async fn existing<'e, E: sqlx::PgExecutor<'e>>(
    executor: E,
    organization_id: Uuid,
    sender: Uuid,
    client_message_id: Uuid,
) -> Result<Option<Message>, sqlx::Error> {
    static SQL: LazyLock<String> = LazyLock::new(|| {
        mentions::page_sql(
            &format!(
                "SELECT {} FROM messages WHERE organization_id = $1 AND sender = $2 AND client_message_id = $3",
                MESSAGE_COLUMNS.as_str(),
            ),
            "p.seq",
        )
    });
    sqlx::query(SQL.as_str())
        .bind(organization_id)
        .bind(sender)
        .bind(client_message_id)
        .try_map(|row| message_from_row(&row))
        .fetch_optional(executor)
        .await
}

pub(in crate::messages) async fn persist(
    state: &AppState,
    organization_id: Uuid,
    sender: (Uuid, i64),
    channel_id: Uuid,
    input: SendMessageRequest,
    waiter: admission::SendWaiter,
) -> Result<Message, MessageError> {
    let delivery = &state.message_delivery;
    let lane = waiter.enter_channel().await?;
    let (permit, prepared) = delivery
        .send_preparation
        .prepare(lane, input, &delivery.work)
        .await?
        .admit()
        .await?;
    tokio::time::timeout(
        admission::WORK_TIMEOUT,
        persist_admitted(state, organization_id, sender, channel_id, prepared, permit),
    )
    .await
    .map_err(|_| {
        tracing::warn!(target: "fukulow", event = "work_deadline_expired", operation = "send");
        crate::database::InternalError::Deadline
    })?
}

async fn persist_admitted(
    state: &AppState,
    organization_id: Uuid,
    sender: (Uuid, i64),
    channel_id: Uuid,
    prepared: PreparedSend,
    permit: admission::SendPermit,
) -> Result<Message, MessageError> {
    persist_admitted_with(
        state,
        None,
        organization_id,
        sender,
        channel_id,
        prepared,
        permit,
    )
    .await
}

pub(super) async fn persist_admitted_with(
    state: &AppState,
    fallback: Option<&crate::messages::fifo::Ticket>,
    organization_id: Uuid,
    sender: (Uuid, i64),
    channel_id: Uuid,
    prepared: PreparedSend,
    permit: admission::SendPermit,
) -> Result<Message, MessageError> {
    let mut tx = commit::Transaction::begin(permit, "BEGIN", Some(organization_id)).await?;
    let PreparedSend {
        input,
        terms,
        targets,
    } = prepared;
    require_visible(tx.connection_mut()?, organization_id, sender, channel_id).await?;
    let history_generation = history::validate(
        tx.connection_mut()?,
        organization_id,
        channel_id,
        input.history_generation,
        None,
    )
    .await?;
    let member = sender;
    let sender = sender.0;
    if existing(
        tx.connection_mut()?,
        organization_id,
        sender,
        input.client_message_id,
    )
    .await?
    .is_some()
    {
        drop(terms);
        tx.rollback().await?;
        // Reauthorize and resolve names together in the canonical read snapshot.
        #[cfg(test)]
        crate::messages::tests::send_preflight::after_rollback(input.client_message_id).await;
        return committed(
            &state.send_preflight_pool,
            organization_id,
            member,
            channel_id,
            &input,
        )
        .await?
        .ok_or_else(|| crate::database::InternalError::Invariant.into());
    }
    let accepted = if let Some((grants, accepted)) = channels::dms::send_locks(
        tx.connection_mut()?,
        organization_id,
        member,
        channel_id,
        &targets,
    )
    .await?
    {
        if input.topic_name.is_some() {
            return Err(MessageError::DmTopicsNotAllowed);
        }
        channels::dms::eligible_peer(tx.connection_mut()?, organization_id, sender, &grants)
            .await?;
        channels::dms::discovery::bump(tx.connection_mut()?, organization_id, channel_id, &grants)
            .await?;
        accepted
    } else {
        let access = channels::authorize_send_targets(
            tx.connection_mut()?,
            organization_id,
            member,
            channel_id,
            &targets,
        )
        .await?;
        check_visibility(access.sender_visible)?;
        if access.archived {
            // Another send can commit before our Channel lock is granted.
            // Resolve its receipt in the locked state before refusing new work.
            let canonical = receipt(
                tx.connection_mut()?,
                organization_id,
                sender,
                channel_id,
                &input,
            )
            .await?;
            drop(terms);
            tx.rollback().await?;
            return match canonical {
                Some((message, true)) => Ok(message),
                Some((_, false)) => Err(MessageError::Conflict),
                None => Err(MessageError::ChannelArchived),
            };
        }
        access.accepted_targets
    };
    #[cfg(test)]
    crate::messages::tests::removal::pause(input.client_message_id).await;
    // Read before waiting for the Channel barrier: an uncommitted parent is absent,
    // never a foreign-key wait or an implicitly accepted optimistic client id.
    let parent = replies::parent_location(
        tx.connection_mut()?,
        organization_id,
        channel_id,
        input.reply_to,
    )
    .await?;
    let parent = if parent.is_some_and(|parent| parent.deleted) {
        parent
    } else {
        #[cfg(test)]
        crate::messages::tests::history::pause(input.client_message_id, "reply_parent").await;
        // A committed parent may have moved or been deleted while this Reply waited.
        commit::lock(tx.connection_mut()?, organization_id, channel_id, false).await?;
        replies::parent_location(
            tx.connection_mut()?,
            organization_id,
            channel_id,
            input.reply_to,
        )
        .await?
    };
    if parent.is_some_and(|parent| parent.deleted) {
        // A Reply may have committed after our first receipt check but before its
        // parent was deleted. Both observations now see that committed Reply.
        let canonical = receipt(
            tx.connection_mut()?,
            organization_id,
            sender,
            channel_id,
            &input,
        )
        .await?;
        tx.rollback().await?;
        return match canonical {
            Some((message, true)) => Ok(message),
            Some((_, false)) => Err(MessageError::Conflict),
            None => Err(MessageError::MessageDeleted),
        };
    }
    let seq = log::allocate(tx.connection_mut()?, organization_id, channel_id).await?;
    let topic_id = if let Some(parent) = parent {
        parent.topic_id
    } else {
        topics::join(
            tx.connection_mut()?,
            organization_id,
            channel_id,
            Some(seq),
            input.topic_name.as_deref(),
        )
        .await?
    };
    let reply_root_id = parent.map(|parent| parent.root);
    static INSERT_SQL: LazyLock<String> = LazyLock::new(|| {
        format!(
            "INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body, topic_id, reply_to_id, reply_root_id) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
             ON CONFLICT (organization_id, sender, client_message_id) DO NOTHING \
             RETURNING {}, '[]'::text AS mentions, $11::uuid AS history_generation",
            MESSAGE_COLUMNS.as_str(),
        )
    });
    let message = sqlx::query(INSERT_SQL.as_str())
        .bind(organization_id)
        .bind(Uuid::new_v4())
        .bind(channel_id)
        .bind(seq)
        .bind(sender)
        .bind(input.client_message_id)
        .bind(&input.body)
        .bind(topic_id)
        .bind(input.reply_to)
        .bind(reply_root_id)
        .bind(history_generation)
        .try_map(|row| message_from_row(&row))
        .fetch_optional(tx.connection_mut()?)
        .await?;
    if let Some(mut message) = message {
        search::SearchEngine::index_send(&mut tx, organization_id, &message, &terms).await?;
        drop(terms);
        mentions::store(
            tx.connection_mut()?,
            organization_id,
            &mut message,
            &accepted,
        )
        .await?;
        topics::record(tx.connection_mut()?, organization_id, topic_id, seq).await?;
        let delivery = &state.message_delivery;
        let notification = delivery
            .commit_for_publication(
                tx,
                input.client_message_id,
                organization_id,
                channel_id,
                message.created_seq,
            )
            .await?;
        delivery.channel_access.activity.message(
            state.pool.clone(),
            organization_id,
            channel_id,
            sender,
            message.created_seq,
        );
        notification.spawn(state.pool.clone(), message.clone());
        if let Some(turn) = fallback {
            turn.record_fallback_commit();
        }
        return Ok(message);
    }
    drop(terms);
    tx.rollback().await?;
    // The unique-key conflict implies a committed winner; absence is an invariant failure.
    #[cfg(test)]
    crate::messages::tests::send_preflight::after_rollback(input.client_message_id).await;
    committed(
        &state.send_preflight_pool,
        organization_id,
        member,
        channel_id,
        &input,
    )
    .await?
    .ok_or_else(|| crate::database::InternalError::Invariant.into())
}
