use crate::*;
use serde_json::{Value, json};
use std::rc::Rc;

fn feed(core: &mut Core, input: Value) -> StepResult {
    core.step(serde_json::from_value(input).unwrap())
}

#[test]
fn clamp_and_generation_reset_cancel_retry_waits_in_pending_order() {
    let self_id = Uuid::from_u128(1);
    let channel = Uuid::from_u128(2);
    let generation = Uuid::from_u128(3);
    for reset_generation in [false, true] {
        let mut core = Core::new(self_id);
        feed(&mut core, json!({"type":"session_start","selfId":self_id}));
        let connection = core.session().connection.unwrap();
        feed(
            &mut core,
            json!({"type":"connection_ready","connection":connection}),
        );
        feed(&mut core, json!({"type":"watch","channel":channel}));
        let history = core.channel(channel).unwrap().latest.unwrap();
        feed(
            &mut core,
            json!({"type":"history_result","request":history,"page":{
                "history_generation":generation,"as_of_seq":10,"observed_seq":10,"messages":[],"has_more":false
            }}),
        );

        for key in 10..15 {
            feed(
                &mut core,
                json!({
                    "type":"user_send","channel":channel,"clientMessageId":Uuid::from_u128(key),
                    "body":key.to_string(),"topic_name":"Topic"
                }),
            );
        }
        let pending = core.channel(channel).unwrap().pending.clone();
        for (index, status) in [
            (1, json!(429)),
            (0, json!(429)),
            (3, json!("network")),
            (4, json!(400)),
        ] {
            feed(
                &mut core,
                json!({
                    "type":"send_failed","request":pending[index].request,"status":status
                }),
            );
        }
        let pending = core.channel(channel).unwrap().pending.clone();
        let first = pending[0].retry_wait.unwrap();
        let second = pending[1].retry_wait.unwrap();
        assert!(first > second);
        assert_eq!(pending[2].state, PendingState::Sending);
        assert_eq!(pending[3].state, PendingState::Unknown);
        assert_eq!(pending[4].state, PendingState::Failed);

        let result = if reset_generation {
            feed(
                &mut core,
                json!({"type":"history_generation","generation":Uuid::from_u128(4)}),
            )
        } else {
            feed(
                &mut core,
                json!({"type":"event","connection":connection,"event":{
                    "type":"subscribed","channel_id":channel,"history_generation":generation,
                    "caught_up_seq":5
                }}),
            )
        };
        let [
            Effect::Unsubscribe { .. },
            Effect::CancelTimer { id: a },
            Effect::CancelTimer { id: b },
            rest @ ..,
        ] = result.effects.as_slice()
        else {
            panic!("unexpected reset effects: {:?}", result.effects);
        };
        assert_eq!((*a, *b), (first, second));
        if reset_generation {
            assert!(matches!(
                rest,
                [
                    Effect::Connect { .. },
                    Effect::FetchHistory {
                        page: Page::Latest,
                        ..
                    }
                ]
            ));
        } else {
            assert!(matches!(
                rest,
                [Effect::FetchHistory {
                    page: Page::Latest,
                    ..
                }]
            ));
        }
        assert!(result.records.is_empty());
        assert_eq!(result.changed_channels, [channel]);
        assert!(result.state_changed);
        assert!(core.timer(first).is_none());
        assert!(core.timer(second).is_none());
        assert!(core.request(pending[2].request).unwrap().stale());

        let after = &core.channel(channel).unwrap().pending;
        let mut expected = (*pending).clone();
        for send in &mut expected[..3] {
            send.state = PendingState::Unknown;
            send.evidence = SendEvidence::Uncertain;
            send.retry_wait = None;
        }
        assert_eq!(**after, expected);
        assert!(!Rc::ptr_eq(after, &pending));
    }
}

const CHANNEL: Uuid = Uuid::from_u128(1);
const MEMBER: Uuid = Uuid::from_u128(2);
const GENERATION: Uuid = Uuid::from_u128(3);
const FIRST: Uuid = Uuid::from_u128(4);
const SECOND: Uuid = Uuid::from_u128(5);

fn boot() -> Core {
    let mut core = Core::new(MEMBER);
    feed(&mut core, json!({"type":"session_start","selfId":MEMBER}));
    let connection = core.session().connection.unwrap();
    feed(
        &mut core,
        json!({"type":"connection_ready","connection":connection}),
    );
    feed(&mut core, json!({"type":"watch","channel":CHANNEL}));
    let request = core.channel(CHANNEL).unwrap().latest.unwrap();
    feed(
        &mut core,
        json!({"type":"history_result","request":request,"page":{
            "history_generation":GENERATION,"as_of_seq":100,"observed_seq":100,"has_more":false,"messages":[]
        }}),
    );
    core
}

fn message(seq: u128, key: Uuid) -> Value {
    let mut message = crate::test_support::message(seq, seq);
    message["channel_id"] = json!(CHANNEL);
    message["sender"] = json!(MEMBER);
    message["client_message_id"] = json!(key);
    message["history_generation"] = json!(GENERATION);
    message
}

fn send(core: &mut Core, key: Uuid) -> Token {
    let queued = feed(
        core,
        json!({"type":"user_send","channel":CHANNEL,"clientMessageId":key,"body":"shared body"}),
    );
    assert_transition(
        &queued,
        key,
        SendAdmission::Awaiting,
        SendConfirmation::Unconfirmed,
    );
    core.channel(CHANNEL)
        .unwrap()
        .pending
        .last()
        .unwrap()
        .request
}

fn assert_transition(
    result: &StepResult,
    key: Uuid,
    admission: SendAdmission,
    confirmation: SendConfirmation,
) {
    assert_eq!(
        result.send_transitions,
        [SendTransition {
            channel_id: CHANNEL,
            client_message_id: key,
            admission,
            confirmation,
            attempt: None
        }]
    );
}

fn ack(core: &mut Core, request: Token, message: Value) -> StepResult {
    feed(
        core,
        json!({"type":"ack","request":request,"message":message}),
    )
}

fn echo(core: &mut Core, message: Value) -> StepResult {
    let connection = core.session().connection.unwrap();
    feed(
        core,
        json!({"type":"event","connection":connection,"event":{
            "type":"message","kind":"create","seq":message["created_seq"],"message":message
        }}),
    )
}

fn subscribed(core: &mut Core, seq: i64) {
    let connection = core.session().connection.unwrap();
    feed(
        core,
        json!({"type":"event","connection":connection,"event":{
            "type":"subscribed","history_generation":GENERATION,"channel_id":CHANNEL,"caught_up_seq":seq
        }}),
    );
}

fn projection(core: &mut Core, messages: Vec<Value>) -> StepResult {
    feed(
        core,
        json!({"type":"settle_history","channel":CHANNEL,"messages":messages}),
    )
}

fn deadline(core: &mut Core, request: Token) -> StepResult {
    feed(core, json!({"type":"send_deadline","request":request}))
}

fn failure(core: &mut Core, request: Token, status: Value) -> StepResult {
    feed(
        core,
        json!({"type":"send_failed","request":request,"status":status,"retryAfterMs":2000}),
    )
}

#[test]
fn c5_reports_first_proof_once_in_each_order() {
    for proof in ["echo", "replay", "history", "projection"] {
        for ack_first in [true, false] {
            let mut core = boot();
            let first = send(&mut core, FIRST);
            let second = send(&mut core, SECOND);
            let canonical = message(101, FIRST);
            let confirmed = SendConfirmation::Confirmed {
                message_id: Uuid::from_u128(101),
            };
            let mut other = message(99, FIRST);
            other["sender"] = json!(Uuid::nil());
            assert!(
                projection(&mut core, vec![other])
                    .send_transitions
                    .is_empty()
            );
            if ack_first {
                let result = ack(&mut core, first, canonical.clone());
                assert_transition(&result, FIRST, SendAdmission::Admitted, confirmed);
                assert_eq!(core.channel(CHANNEL).unwrap().cursor, Some(100));
            }
            let out = match proof {
                "echo" => echo(&mut core, canonical.clone()),
                "replay" => {
                    subscribed(&mut core, 101);
                    let request = core.channel(CHANNEL).unwrap().fill.unwrap();
                    feed(
                        &mut core,
                        json!({"type":"events_result","request":request,"page":{
                            "history_generation":GENERATION,"has_more":false,"events":[
                                {"type":"message","kind":"create","seq":101,"message":canonical}
                            ]
                        }}),
                    )
                }
                "history" => {
                    feed(&mut core, json!({"type":"refresh","channel":CHANNEL}));
                    let request = core.channel(CHANNEL).unwrap().latest.unwrap();
                    feed(
                        &mut core,
                        json!({"type":"history_result","request":request,"page":{
                            "history_generation":GENERATION,"as_of_seq":101,"observed_seq":101,"has_more":false,"messages":[canonical]
                        }}),
                    )
                }
                _ => {
                    let result = projection(&mut core, vec![canonical.clone(), canonical.clone()]);
                    assert!(result.records.is_empty());
                    result
                }
            };
            assert_eq!(
                core.channel(CHANNEL).unwrap().cursor,
                Some(if matches!(proof, "echo" | "replay") {
                    101
                } else {
                    100
                })
            );
            if ack_first {
                assert!(out.send_transitions.is_empty());
            } else {
                assert_transition(&out, FIRST, SendAdmission::Admitted, confirmed);
                let mut newer = canonical.clone();
                newer["version"] = json!(103);
                assert!(ack(&mut core, first, newer).send_transitions.is_empty());
                assert_eq!(
                    core.channel(CHANNEL)
                        .unwrap()
                        .messages
                        .last()
                        .unwrap()
                        .version,
                    103
                );
            }
            assert!(echo(&mut core, canonical).send_transitions.is_empty());
            assert!(
                failure(&mut core, first, json!(413))
                    .send_transitions
                    .is_empty()
            );
            assert_eq!(
                core.channel(CHANNEL).unwrap().pending[0].client_message_id,
                SECOND
            );
            assert_transition(
                &failure(&mut core, second, json!(413)),
                SECOND,
                SendAdmission::Refused,
                SendConfirmation::Unconfirmed,
            );
        }
    }
}

#[test]
fn current_mismatched_ack_leaves_same_key_unknown_and_retryable() {
    for mismatch in [
        "ticket",
        "channel_id",
        "sender",
        "client_message_id",
        "reply_to",
    ] {
        let mut core = boot();
        let first = send(&mut core, FIRST);
        send(&mut core, SECOND);
        let mut invalid = message(101, FIRST);
        if mismatch == "ticket" {
            invalid["client_message_id"] = json!(SECOND);
        } else {
            invalid[mismatch] = json!(Uuid::nil());
        }
        let result = ack(&mut core, first, invalid);
        assert!(result.records.is_empty(), "{mismatch}");
        let pending = &core.channel(CHANNEL).unwrap().pending;
        assert_eq!(pending[0].client_message_id, FIRST, "{mismatch}");
        assert_eq!(pending[0].state, PendingState::Unknown, "{mismatch}");
        assert_eq!(pending[1].state, PendingState::Sending, "{mismatch}");
        assert_transition(
            &result,
            FIRST,
            SendAdmission::Unknown,
            SendConfirmation::Unconfirmed,
        );
        assert!(core.request(first).is_none(), "{mismatch}");
        let retry = feed(
            &mut core,
            json!({"type":"user_retry","channel":CHANNEL,"clientMessageId":FIRST}),
        );
        assert_transition(
            &retry,
            FIRST,
            SendAdmission::Awaiting,
            SendConfirmation::Unconfirmed,
        );
        assert!(
            matches!(retry.effects.as_slice(), [Effect::Send { id, client_message_id: FIRST, .. }] if *id != first)
        );
    }
}

#[test]
fn c5_fences_ticket_sender_channel_generation_and_access_lifetime() {
    let mut core = boot();
    let first = send(&mut core, FIRST);
    send(&mut core, SECOND);
    let unknown_ticket = ack(&mut core, Token::MAX, message(101, FIRST));
    assert!(unknown_ticket.send_transitions.is_empty() && unknown_ticket.records.is_empty());
    assert!(core.request(first).is_some());
    for (field, value) in [
        ("sender", json!(Uuid::nil())),
        ("channel_id", json!(Uuid::nil())),
        ("history_generation", json!(Uuid::nil())),
    ] {
        let mut invalid = message(101, FIRST);
        invalid[field] = value;
        // The first row qualifies the projection generation, but every proof must match it.
        let result = projection(&mut core, vec![message(99, Uuid::nil()), invalid]);
        assert!(result.send_transitions.is_empty(), "{field}");
    }
    let lost = feed(
        &mut core,
        json!({"type":"channel_unavailable","channel":CHANNEL}),
    );
    assert_eq!(lost.send_transitions.len(), 2);
    assert!(
        lost.send_transitions
            .iter()
            .all(|delta| delta.admission == SendAdmission::Closed)
    );
    feed(&mut core, json!({"type":"watch","channel":CHANNEL}));
    assert!(
        projection(&mut core, vec![message(101, FIRST)])
            .send_transitions
            .is_empty()
    );
    assert_eq!(core.channel(CHANNEL).unwrap().pending.len(), 2);
}

#[test]
fn late_ack_is_fenced_before_merge_after_clamp_unwatch_or_c9() {
    for fence in [
        "none",
        "clamp",
        "unwatch before deadline",
        "unwatch after deadline",
        "c9",
        "session",
        "organization",
    ] {
        let mut core = boot();
        let first = send(&mut core, FIRST);
        let rewatch = |core: &mut Core| {
            feed(core, json!({"type":"unwatch","channel":CHANNEL}));
            feed(core, json!({"type":"watch","channel":CHANNEL}));
        };
        if fence == "unwatch before deadline" {
            rewatch(&mut core);
        }
        assert_transition(
            &deadline(&mut core, first),
            FIRST,
            SendAdmission::Unknown,
            SendConfirmation::Unconfirmed,
        );
        assert!(matches!(
            core.request(first),
            Some(Request::Send {
                timed_out: true,
                ..
            })
        ));
        assert!(deadline(&mut core, first).send_transitions.is_empty());
        match fence {
            "clamp" => subscribed(&mut core, 90),
            "unwatch after deadline" => rewatch(&mut core),
            "c9" => {
                feed(
                    &mut core,
                    json!({"type":"channel_unavailable","channel":CHANNEL}),
                );
            }
            "session" => {
                feed(
                    &mut core,
                    json!({"type":"session_replaced","selfId":MEMBER}),
                );
            }
            "organization" => {
                feed(&mut core, json!({"type":"organization_unavailable"}));
            }
            _ => {}
        }
        let result = ack(&mut core, first, message(101, FIRST));
        assert!(core.request(first).is_none());
        if fence == "none" {
            assert_transition(
                &result,
                FIRST,
                SendAdmission::Admitted,
                SendConfirmation::Confirmed {
                    message_id: Uuid::from_u128(101),
                },
            );
            assert_eq!(result.records.len(), 1);
            assert_eq!(core.channel(CHANNEL).unwrap().cursor, Some(100));
        } else {
            assert!(
                result.send_transitions.is_empty() && result.records.is_empty(),
                "{fence}"
            );
            if let Some(channel) = core.channel(CHANNEL) {
                assert!(channel.messages.is_empty(), "{fence}");
                assert_eq!(
                    channel.pending[0].state,
                    if matches!(fence, "c9" | "organization") {
                        PendingState::Failed
                    } else {
                        PendingState::Unknown
                    },
                    "{fence}"
                );
            }
        }
    }
}

#[test]
fn deadline_entries_release_on_retry_settlement_discard_or_late_failure() {
    for end in [
        "retry",
        "settlement",
        "discard",
        "failure",
        "mismatched ACK",
    ] {
        let mut core = boot();
        let request = send(&mut core, FIRST);
        deadline(&mut core, request);
        match end {
            "retry" => {
                let result = feed(
                    &mut core,
                    json!({"type":"user_retry","channel":CHANNEL,"clientMessageId":FIRST}),
                );
                assert_transition(
                    &result,
                    FIRST,
                    SendAdmission::Awaiting,
                    SendConfirmation::Unconfirmed,
                );
                let retry = core.channel(CHANNEL).unwrap().pending[0].request;
                assert_ne!(retry, request);
                let refusal = failure(&mut core, retry, json!(413));
                assert_eq!(
                    refusal.send_transitions[0].attempt,
                    Some(SendAdmission::Refused)
                );
                assert_eq!(
                    refusal.send_transitions[0].admission,
                    SendAdmission::Unknown
                );
                assert_eq!(
                    core.channel(CHANNEL).unwrap().pending[0].state,
                    PendingState::Failed
                );
                assert_eq!(
                    echo(&mut core, message(101, FIRST)).send_transitions[0].admission,
                    SendAdmission::Admitted
                );
            }
            "settlement" => {
                assert_eq!(
                    echo(&mut core, message(101, FIRST)).send_transitions[0].admission,
                    SendAdmission::Admitted
                );
                assert!(
                    failure(&mut core, request, json!(413))
                        .send_transitions
                        .is_empty()
                );
            }
            "discard" => {
                let result = feed(
                    &mut core,
                    json!({"type":"user_discard","channel":CHANNEL,"clientMessageId":FIRST}),
                );
                assert_transition(
                    &result,
                    FIRST,
                    SendAdmission::Closed,
                    SendConfirmation::Unconfirmed,
                );
            }
            _ => {
                let result = if end == "mismatched ACK" {
                    ack(&mut core, request, message(101, SECOND))
                } else {
                    failure(&mut core, request, json!(429))
                };
                assert!(result.send_transitions.is_empty() && result.records.is_empty());
                assert_eq!(
                    core.channel(CHANNEL).unwrap().pending[0].state,
                    PendingState::Unknown
                );
            }
        }
        assert!(core.request(request).is_none(), "{end}");
        assert!(
            ack(&mut core, request, message(101, FIRST))
                .records
                .is_empty()
        );
    }
}
