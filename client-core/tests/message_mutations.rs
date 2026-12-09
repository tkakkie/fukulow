mod support;

#[cfg(test)]
mod tests {
    use super::support;
    use fukulow_api::{Message, MessageStateKind, ServerEvent};
    use fukulow_client_core::{Core, Effect, Input, Page, StepInput, StepResult};
    use serde_json::{Value, json};
    use uuid::Uuid;

    const CHANNEL: Uuid = Uuid::from_u128(100);
    const MEMBER: Uuid = Uuid::from_u128(200);

    fn step(core: &mut Core, input: Value) -> StepResult {
        core.step(serde_json::from_value(input).unwrap())
    }

    fn view(core: &Core) -> &fukulow_client_core::ChannelView {
        core.channel(CHANNEL).unwrap()
    }

    fn history(core: &mut Core, request: i64, watermark: i64, messages: &[Value]) -> StepResult {
        step(
            core,
            json!({"type":"history_result","request":request,"page":{
                "history_generation":Uuid::nil(),"as_of_seq":watermark,"observed_seq":watermark,
                "messages":messages,"has_more":true
            }}),
        )
    }

    fn boot() -> Core {
        let mut core = Core::new(MEMBER);
        step(&mut core, json!({"type":"session_start","selfId":MEMBER}));
        let connection = core.session().connection.unwrap();
        step(
            &mut core,
            json!({"type":"connection_ready","connection":connection}),
        );
        step(&mut core, json!({"type":"watch","channel":CHANNEL}));
        let request = view(&core).latest.unwrap();
        history(
            &mut core,
            request,
            10,
            &[support::message(CHANNEL, MEMBER, 10, 10)],
        );
        event(
            &mut core,
            ServerEvent::Subscribed {
                channel_id: CHANNEL,
                history_generation: Uuid::nil(),
                caught_up_seq: 10,
            },
        );
        core
    }

    fn event(core: &mut Core, event: ServerEvent) -> StepResult {
        core.step(StepInput {
            input: Input::Event {
                connection: core.session().connection.unwrap(),
                event,
                subscription: None,
            },
            refresh_mention_names: false,
        })
    }

    fn older(core: &mut Core, before: i64) -> i64 {
        let out = step(core, json!({"type":"load_older","channel":CHANNEL}));
        assert!(matches!(out.effects.as_slice(), [Effect::FetchHistory {
        page: Page::Before, seq: Some(seq), ..
    }] if *seq == before));
        view(core).older.unwrap()
    }

    #[test]
    fn unheld_mutations_accept_covering_history() {
        for kind in [MessageStateKind::Edit, MessageStateKind::Delete] {
            for starts_before in [false, true] {
                for (version, deleted) in
                    [(9, false), (11, false), (12, false), (11, true), (12, true)]
                {
                    if matches!(kind, MessageStateKind::Edit) && deleted {
                        continue;
                    }
                    let mut core = boot();
                    let request = starts_before.then(|| older(&mut core, 10));
                    let mut mutation: Message =
                        serde_json::from_value(support::message(CHANNEL, MEMBER, 1, 11)).unwrap();
                    mutation.deleted = matches!(kind, MessageStateKind::Delete);
                    mutation.edited_at =
                        (!mutation.deleted).then(|| "2026-01-02T00:00:00Z".to_owned());
                    let newest = mutation.clone();
                    event(
                        &mut core,
                        ServerEvent::Message {
                            seq: 11,
                            kind,
                            message: mutation,
                        },
                    );
                    assert_eq!(view(&core).cursor, Some(11));
                    assert_eq!(view(&core).mutation_seq, 11);
                    assert_eq!(view(&core).versions[&newest.id], (11, newest.deleted, 1));
                    assert_eq!(
                        view(&core).messages.len(),
                        1,
                        "mutation inserted an unheld Message"
                    );
                    let request = request.unwrap_or_else(|| older(&mut core, 10));
                    let mut incoming = serde_json::to_value(&newest).unwrap();
                    incoming["version"] = json!(version);
                    incoming["deleted"] = json!(deleted);
                    let read = history(
                        &mut core,
                        request,
                        12,
                        &[incoming, support::message(CHANNEL, MEMBER, 9, 9)],
                    );
                    let accepted = version >= 11 && (!newest.deleted || deleted);
                    let returned = read
                        .records
                        .iter()
                        .flat_map(|(_, records)| records)
                        .find(|m| m.id == newest.id);
                    assert_eq!(returned.is_some(), accepted);
                    if let Some(m) = returned {
                        assert_eq!(m.version, version);
                        if deleted {
                            assert!(m.body.is_none() && m.mentions.is_none());
                        } else {
                            assert_eq!(m.edited_at, newest.edited_at);
                        }
                    }
                    older(&mut core, if accepted { 1 } else { 9 });
                }
            }
        }
    }

    #[test]
    fn malformed_mutation_envelopes_recover() {
        for (kind, created_seq, version, deleted) in [
            (MessageStateKind::Edit, 11, 11, false),
            (MessageStateKind::Edit, 12, 12, false),
            (MessageStateKind::Edit, 1, 10, false),
            (MessageStateKind::Delete, 11, 11, true),
            (MessageStateKind::Delete, 1, 10, true),
            (MessageStateKind::Delete, 1, 11, false),
        ] {
            for via_fill in [false, true] {
                let mut core = boot();
                let mut message: Message =
                    serde_json::from_value(support::message(CHANNEL, MEMBER, created_seq, version))
                        .unwrap();
                message.deleted = deleted;
                let bad = ServerEvent::Message {
                    kind,
                    seq: 11,
                    message,
                };
                let out = if via_fill {
                    event(
                        &mut core,
                        ServerEvent::Subscribed {
                            channel_id: CHANNEL,
                            history_generation: Uuid::nil(),
                            caught_up_seq: 12,
                        },
                    );
                    let fill = view(&core).fill.unwrap();
                    step(
                        &mut core,
                        json!({"type":"events_result","request":fill,"page":{
                            "history_generation":Uuid::nil(),"has_more":false,
                            "events":[bad, {"type":"message","kind":"create","seq":12,
                                "message":support::message(CHANNEL, MEMBER, 12, 12)}]
                        }}),
                    )
                } else {
                    event(&mut core, bad)
                };
                assert!(out.records.is_empty());
                assert_eq!(view(&core).cursor, None);
                assert!(view(&core).versions.is_empty());
                let request = view(&core).latest.unwrap();
                history(
                    &mut core,
                    request,
                    10,
                    &[support::message(CHANNEL, MEMBER, 10, 10)],
                );
                let mut valid: Message =
                    serde_json::from_value(support::message(CHANNEL, MEMBER, 1, 13)).unwrap();
                valid.deleted = matches!(kind, MessageStateKind::Delete);
                event(
                    &mut core,
                    ServerEvent::Message {
                        kind,
                        seq: 11,
                        message: valid,
                    },
                );
                assert_eq!(view(&core).cursor, Some(11));
                assert_eq!(view(&core).mutation_seq, 13);
                assert_eq!(view(&core).messages.len(), 1);
            }
        }
    }

    #[test]
    fn access_loss_fences_a_covering_read_for_an_unheld_edit() {
        let mut core = boot();
        let request = older(&mut core, 10);
        let edited = support::message(CHANNEL, MEMBER, 1, 11);
        let connection = core.session().connection;
        step(
            &mut core,
            json!({"type":"event","connection":connection,
                "event":{"type":"message","kind":"edit","seq":11,"message":edited}
            }),
        );
        event(
            &mut core,
            ServerEvent::ChannelAccessLost {
                channel_id: CHANNEL,
            },
        );
        assert!(
            history(&mut core, request, 11, std::slice::from_ref(&edited))
                .records
                .is_empty()
        );
        assert_eq!(
            view(&core).state,
            fukulow_client_core::Availability::Unavailable
        );
        assert_eq!(
            view(&core)
                .messages
                .iter()
                .map(|m| m.created_seq)
                .collect::<Vec<_>>(),
            [10]
        );

        step(&mut core, json!({"type":"watch","channel":CHANNEL}));
        step(&mut core, json!({"type":"refresh","channel":CHANNEL}));
        let request = view(&core).latest.unwrap();
        assert_eq!(
            history(&mut core, request, 11, &[edited]).records[0].1[0].version,
            11
        );
    }
}
