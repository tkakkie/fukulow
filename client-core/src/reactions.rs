//! Merge current Reaction aggregates independently of Message body versions.
use crate::{Availability, ChannelView, Core, ReactionUpdate, Token, engine::Step};
use fukulow_api::{Message, MessageReactionEvent, ReactionCount, ReactionResponse};
use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};
use uuid::Uuid;

#[derive(Clone, Debug, Default)]
pub(super) struct Reactions {
    aggregate: Option<(i64, Vec<ReactionCount>)>,
    own_version: Option<i64>,
    pending_baseline: Option<(i64, i64, Vec<String>)>,
    own: BTreeMap<String, (i64, bool)>,
    deleted: bool,
}

impl Reactions {
    fn counts(&mut self, version: i64, incoming: &[ReactionCount]) {
        if self
            .aggregate
            .as_ref()
            .is_none_or(|(held, _)| version > *held)
        {
            self.aggregate = Some((version, incoming.to_vec()));
        }
    }

    fn baseline(&mut self, version: i64, own: &[String]) {
        if self.own_version.is_some_and(|held| held > version) {
            return;
        }
        self.own_version = Some(version);
        self.own.retain(|_, (held, _)| *held > version);
        for emoji in own {
            self.own.entry(emoji.clone()).or_insert((version, true));
        }
    }

    fn delta(&mut self, seq: i64, emoji: String, present: bool) {
        if seq > self.own_version.unwrap_or(0)
            && self.own.get(&emoji).is_none_or(|(held, _)| seq > *held)
        {
            self.own.insert(emoji, (seq, present));
        }
    }

    fn update(&self) -> ReactionUpdate {
        // Preserve the compact zero-version Create encoding until there is an aggregate.
        let my_reactions = self.own_version.zip(self.aggregate.as_ref()).map(|_| {
            self.own
                .iter()
                .filter(|(_, (_, present))| *present)
                .map(|(emoji, _)| emoji.clone())
                .collect()
        });
        ReactionUpdate {
            reactions_version: self.aggregate.as_ref().map(|(version, _)| *version),
            reactions: self
                .aggregate
                .as_ref()
                .map(|(_, reactions)| reactions.clone()),
            my_reactions,
        }
    }

    fn apply(&self, message: &mut Message) {
        let update = self.update();
        message.reactions_version = update.reactions_version;
        message.reactions = update.reactions;
        message.my_reactions = update.my_reactions;
    }

    fn latest_position(&self) -> i64 {
        let aggregate = self.aggregate.as_ref().map_or(0, |(version, _)| *version);
        let own = self.own.values().map(|(seq, _)| *seq).max().unwrap_or(0);
        aggregate.max(own).max(self.own_version.unwrap_or(0))
    }
}

pub(super) fn same_reactions(a: &Message, b: &Message) -> bool {
    a.reactions_version == b.reactions_version
        && a.reactions == b.reactions
        && a.my_reactions == b.my_reactions
}

fn known_deleted(channel: &ChannelView, id: Uuid) -> bool {
    channel
        .versions
        .get(&id)
        .is_some_and(|(_, deleted, _)| *deleted)
        || channel
            .reactions
            .get(&id)
            .is_some_and(|state| state.deleted)
}

fn learn_deletion(channel: &mut ChannelView, id: Uuid) {
    Rc::make_mut(&mut channel.reactions).insert(
        id,
        Reactions {
            deleted: true,
            ..Reactions::default()
        },
    );
}

impl Core {
    pub fn reaction_baseline_stale(&self, channel: Uuid, observed_seq: Option<i64>) -> bool {
        self.channel(channel)
            .and_then(|channel| channel.stream_base)
            .is_some_and(|start| observed_seq.is_none_or(|observed| observed < start))
    }

    pub fn message_known_deleted(&self, channel: Uuid, message: Uuid) -> bool {
        self.channel(channel).is_some_and(|channel| {
            known_deleted(channel, message)
                || channel
                    .messages
                    .iter()
                    .any(|m| m.id == message && m.deleted)
        })
    }
}

impl Step<'_> {
    pub(super) fn observe_message_reactions(
        &mut self,
        channel_id: Uuid,
        messages: &mut [Message],
        observed_seq: Option<i64>,
    ) {
        let self_id = self.core.session.self_id;
        let channel = self.channel(channel_id);
        let covered = observed_seq
            .zip(channel.stream_base)
            .is_some_and(|(observed, start)| observed >= start);
        let awaiting_coverage = channel.stream_base.is_none() && observed_seq.is_some();
        let mut changed = Vec::new();
        let mut deleted_bodies = Vec::new();
        let mut learned_deletion = false;
        for message in messages.iter_mut().filter(|m| m.channel_id == channel_id) {
            let id = message.id;
            if message.deleted {
                if channel
                    .versions
                    .get(&id)
                    .is_some_and(|(version, _, _)| *version > message.version)
                    || {
                        let position = channel
                            .messages
                            .partition_point(|held| held.created_seq < message.created_seq);
                        channel
                            .messages
                            .get(position)
                            .is_some_and(|held| held.id == id && held.version > message.version)
                    }
                {
                    continue;
                }
                if channel
                    .reactions
                    .get(&id)
                    .is_some_and(|state| state.aggregate.is_some())
                {
                    changed.push(id);
                }
                learned_deletion |= !known_deleted(channel, id);
                learn_deletion(channel, id);
                deleted_bodies.push(id);
                if message.sender == self_id {
                    deleted_bodies.push(message.client_message_id);
                }
            } else if !known_deleted(channel, id) {
                let version = message.reactions_version.unwrap_or_default();
                if version > 0 || ((covered || awaiting_coverage) && message.my_reactions.is_some())
                {
                    let state = Rc::make_mut(&mut channel.reactions).entry(id).or_default();
                    if let Some(counts) = &message.reactions {
                        state.counts(version, counts);
                    }
                    if let Some(own) = &message.my_reactions {
                        if covered {
                            state.baseline(version, own);
                        } else if awaiting_coverage
                            && let Some(observed) = observed_seq
                            && state
                                .pending_baseline
                                .as_ref()
                                .is_none_or(|(held, _, _)| observed >= *held)
                        {
                            state.pending_baseline = Some((observed, version, own.clone()));
                        }
                    }
                }
            }
            if let Some(state) = channel.reactions.get(&id) {
                // A projection page may have just installed a stale copy, even if
                // this observation changed none of the retained Reaction evidence.
                if state.aggregate.is_some()
                    || message.reactions.is_some()
                    || message.my_reactions.is_some()
                    || message.reactions_version.is_some()
                {
                    changed.push(id);
                }
                state.apply(message);
            } else {
                message.my_reactions = None;
            }
        }
        self.out.deleted_bodies.extend(deleted_bodies);
        self.out.learned_deletion |= learned_deletion;
        self.refresh_cached_reactions(channel_id, &changed);
    }

    pub(super) fn start_reaction_coverage(&mut self, id: Uuid, start: i64) {
        let channel = self.channel(id);
        channel.stream_base = Some(start);
        if channel.reactions.is_empty() {
            return;
        }
        let mut changed = Vec::new();
        for (&id, state) in Rc::make_mut(&mut channel.reactions) {
            if let Some((observed, version, own)) = state.pending_baseline.take()
                && observed >= start
            {
                state.baseline(version, &own);
                changed.push(id);
            }
        }
        self.refresh_cached_reactions(id, &changed);
    }

    pub(super) fn observe_reaction_ack(
        &mut self,
        id: Uuid,
        response: ReactionResponse,
        issue: Token,
        subscription: Token,
    ) {
        if self.core.history_issue() != Some(issue)
            || response.member_id != self.core.session.self_id
            || self.core.session.history_generation != Some(response.history_generation)
            || !self.core.channel(id).is_some_and(|c| {
                c.watched
                    && c.state != Availability::Unavailable
                    && c.subscription
                        .as_ref()
                        .is_some_and(|s| s.id == subscription)
            })
        {
            return;
        }
        let message = response.message_id;
        if response.deleted {
            self.observe_reaction_deletion(id, message);
            return;
        }
        let stale = self
            .core
            .reaction_baseline_stale(id, Some(response.observed_seq));
        let channel = self.channel(id);
        if known_deleted(channel, message) {
            return;
        }
        let state = Rc::make_mut(&mut channel.reactions)
            .entry(message)
            .or_default();
        state.counts(response.reactions_version, &response.reactions);
        if !stale && channel.stream_base.is_some() {
            state.baseline(response.reactions_version, &response.my_reactions);
        }
        self.refresh_cached_reactions(id, &[message]);
    }

    pub(super) fn observe_reaction_event(&mut self, event: MessageReactionEvent) {
        let Some(counts) = event.reactions else {
            self.observe_reaction_deletion(event.channel_id, event.message_id);
            return;
        };
        let own = event.actor_member_id == self.core.session.self_id;
        let channel = self.channel(event.channel_id);
        if known_deleted(channel, event.message_id) {
            return;
        }
        let state = Rc::make_mut(&mut channel.reactions)
            .entry(event.message_id)
            .or_default();
        state.counts(event.reactions_version, &counts);
        if own {
            // Replay hydrates the aggregate at its latest version, but the delta is historical.
            state.delta(event.seq, event.emoji, event.present);
        }
        self.refresh_cached_reactions(event.channel_id, &[event.message_id]);
    }

    fn observe_reaction_deletion(&mut self, id: Uuid, message: Uuid) {
        let self_id = self.core.session.self_id;
        let channel = self.channel(id);
        let client_id = channel
            .messages
            .iter()
            .find(|held| held.id == message && held.sender == self_id)
            .map(|held| held.client_message_id);
        let learned = !known_deleted(channel, message);
        if learned {
            learn_deletion(channel, message);
        }
        self.out.deleted_bodies.push(message);
        self.out.deleted_bodies.extend(client_id);
        if learned {
            self.out.learned_deletion = true;
            self.refresh_cached_reactions(id, &[message]);
        }
    }

    pub(super) fn cover_reaction_creates(&mut self, id: Uuid, previous: i64, cursor: i64) {
        let channel = self.channel(id);
        let start = channel.stream_base.unwrap_or(previous);
        let first = channel
            .messages
            .partition_point(|m| m.created_seq <= previous.max(start));
        let ids: Vec<_> = channel.messages[first..]
            .iter()
            .take_while(|m| m.created_seq <= cursor)
            .filter(|m| !m.deleted && !known_deleted(channel, m.id))
            .map(|m| (m.id, m.created_seq))
            .collect();
        if ids.is_empty() {
            return;
        }
        let states = Rc::make_mut(&mut channel.reactions);
        let mut changed = Vec::new();
        for (message, position) in ids {
            let state = states.entry(message).or_default();
            state.baseline(position, &[]);
            if state.aggregate.is_some() {
                changed.push(message);
            }
        }
        self.refresh_cached_reactions(id, &changed);
    }

    fn refresh_cached_reactions(&mut self, channel_id: Uuid, ids: &[Uuid]) {
        if ids.is_empty() {
            return;
        }
        let channel = self.channel(channel_id);
        // The owner holds Topic and Reply projections outside the sync window.
        // Publish fields by identity so those projections can update held rows.
        let projection_updates = ids
            .iter()
            .filter_map(|id| channel.reactions.get(id).map(|state| (*id, state.update())))
            .collect::<BTreeMap<_, _>>();
        let mut updated = Vec::new();
        for (index, held) in channel
            .messages
            .iter()
            .enumerate()
            .filter(|(_, m)| ids.contains(&m.id))
        {
            let mut message = (**held).clone();
            if let Some(state) = channel.reactions.get(&message.id) {
                state.apply(&mut message);
                if !same_reactions(&message, held) {
                    updated.push((index, message));
                }
            }
        }
        if !updated.is_empty() {
            let messages = Rc::make_mut(&mut channel.messages);
            for (index, message) in &updated {
                messages[*index] = Rc::new(message.clone());
            }
            self.emit_records(
                channel_id,
                updated.into_iter().map(|(_, message)| message).collect(),
            );
        }
        self.out
            .reaction_updates
            .entry(channel_id)
            .or_default()
            .extend(projection_updates);
    }

    pub(super) fn cap_reactions(&mut self, id: Uuid, limit: usize) {
        let channel = self.channel(id);
        if channel.reactions.len() <= limit {
            return;
        }
        let held: BTreeSet<_> = channel.messages.iter().map(|message| message.id).collect();
        let mut candidates: Vec<_> = channel
            .reactions
            .iter()
            .filter(|(id, _)| !held.contains(id))
            .map(|(&id, state)| (state.latest_position(), id))
            .collect();
        candidates.sort_unstable();
        // Leave headroom on watched Channels so ordinary Creates do not trim evidence each step.
        let target = if channel.watched {
            limit - limit / 4
        } else {
            limit
        };
        let excess = channel.reactions.len() - target;
        let states = Rc::make_mut(&mut channel.reactions);
        for (_, id) in candidates.into_iter().take(excess) {
            states.remove(&id);
        }
    }
}
