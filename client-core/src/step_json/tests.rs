use super::*;
use crate::test_support::message;
use serde_json::Value;
use std::hint::black_box;
use uuid::Uuid;

const CHANNEL: &str = "00000000-0000-0000-0000-000000000001";

fn socket(event: &str) -> String {
    format!(r#"{{"type":"socket_frame","connection":1,"event":{event}}}"#)
}

fn state_event(kind: &str) -> String {
    format!(
        r#"{{"type":"message","seq":2,"kind":"{kind}","message":{}}}"#,
        message(1, 2)
    )
}

fn move_event() -> String {
    serde_json::to_string(&ServerEvent::Move(fukulow_api::MessageMoveEvent {
        event_type: fukulow_api::MessageEventType::Message,
        kind: fukulow_api::MoveEventKind::Move,
        history_generation: Uuid::nil(),
        channel_id: Uuid::from_u128(1),
        seq: 3,
        version: 3,
        root_id: Uuid::from_u128(2),
        source_topic_id: None,
        destination_topic_id: Uuid::from_u128(4),
        operation_id: Uuid::from_u128(5),
    }))
    .unwrap()
}

fn event_page(events: &[String]) -> String {
    format!(
        r#"{{"type":"events_result","request":1,"page":{{"history_generation":"{CHANNEL}","events":[{}],"has_more":false}}}}"#,
        events.join(",")
    )
}

fn base(json: &str) -> serde_json::Result<StepInput> {
    serde_json::from_str(json)
}

fn assert_accepts(json: &str) -> StepInput {
    let expected = base(json).unwrap_or_else(|error| panic!("base rejected {json}: {error}"));
    let actual = decode(json).unwrap_or_else(|error| panic!("candidate rejected {json}: {error}"));
    assert_eq!(format!("{actual:?}"), format!("{expected:?}"), "{json}");
    actual
}

#[test]
fn accepts_reordered_keys_escaped_tags_and_controller_hint() {
    let tag_last = format!(
        r#"{{"event":{{"channel_id":"{CHANNEL}","t\u0079pe":"channel_access_los\u0074"}},"connection":1,"refreshMentionNames":true,"\u0074ype":"socket_fr\u0061me"}}"#
    );
    for (input, hint) in [
        (tag_last, true),
        (
            socket(&format!(
                r#"{{"type":"channel_access_lost","channel_id":"{CHANNEL}"}}"#
            )),
            false,
        ),
    ] {
        let step = assert_accepts(&input);
        assert_eq!(step.refresh_mention_names, hint);
        assert!(matches!(
            step.input,
            Input::SocketFrame {
                connection: 1,
                event: ServerEvent::ChannelAccessLost { channel_id },
            } if channel_id == Uuid::from_u128(1)
        ));
    }
}

#[test]
fn accepts_numeric_variant_aliases() {
    assert!(matches!(assert_accepts(r#"{"type":4}"#).input, Input::Stop));
    assert!(matches!(
        assert_accepts(&socket(r#"{"type":0}"#)).input,
        Input::SocketFrame {
            event: ServerEvent::DmListChanged,
            ..
        }
    ));
}

#[test]
fn accepts_positional_channel_access() {
    assert_accepts(&socket(r#"["dm_list_changed"]"#));
    let positional = format!(r#" ["channel_access_lost","{CHANNEL}"]"#);
    assert!(matches!(
        assert_accepts(&socket(&positional)).input,
        Input::SocketFrame {
            event: ServerEvent::ChannelAccessLost { channel_id },
            ..
        } if channel_id == Uuid::from_u128(1)
    ));
}

#[test]
fn accepts_positional_and_externally_tagged_move_fields() {
    let moved: Value = serde_json::from_str(&move_event()).unwrap();
    let fields = [
        "type",
        "kind",
        "history_generation",
        "channel_id",
        "seq",
        "version",
        "root_id",
        "source_topic_id",
        "destination_topic_id",
        "operation_id",
    ];
    let positional: Vec<_> = fields.iter().map(|field| &moved[field]).collect();
    assert_accepts(&socket(&serde_json::to_string(&positional).unwrap()));

    let mut moved = moved;
    moved["type"] = serde_json::json!({"message": null});
    moved["kind"] = serde_json::json!({"move": null});
    assert_accepts(&socket(&moved.to_string()));
}

#[test]
fn accepts_null_and_empty_map_as_externally_tagged_unit_fields() {
    for empty in [serde_json::json!({}), Value::Null] {
        let mut state: Value = serde_json::from_str(&state_event("create")).unwrap();
        state["kind"] = serde_json::json!({"create": empty});
        assert_accepts(&socket(&state.to_string()));

        let input = serde_json::json!({
            "type": "observe_history_generation",
            "lifetime": {"current": empty},
            "result": {"kind": "success"}
        });
        assert_accepts(&input.to_string());
    }
}

#[test]
fn accepts_message_state_move_and_mixed_event_pages() {
    let states = [
        state_event("create"),
        state_event("edit"),
        state_event("delete"),
        move_event(),
    ];
    for state in &states {
        let live = socket(state);
        let replay =
            format!(r#"{{"type":"event","connection":1,"subscription":2,"event":{state}}}"#);
        assert_accepts(&live);
        assert_accepts(&replay);
    }
    let mixed = event_page(&states);
    let step = assert_accepts(&mixed);
    let Input::EventsResult { page, .. } = step.input else {
        panic!("expected EventsResult");
    };
    assert_eq!(page.events.len(), states.len());
    assert!(matches!(page.events[3], ServerEvent::Move(_)));
}

#[test]
fn accepts_duplicate_unknown_fields_where_serde_ignores_them() {
    let event =
        format!(r#"{{"type":"channel_access_lost","channel_id":"{CHANNEL}","extra":0,"extra":1}}"#);
    assert_accepts(&socket(&event));
    assert_accepts(r#"{"type":"stop","extra":0,"extra":1}"#);
}

fn malformed_inputs() -> Vec<(&'static str, String)> {
    let bad_message_id = state_event("create").replace(
        r#""id":"00000000-0000-0000-0000-000000000001""#,
        r#""id":"bad""#,
    );
    let dup_message_id = state_event("create").replace(
        r#""id":"00000000-0000-0000-0000-000000000001""#,
        &format!(r#""id":"{CHANNEL}","id":"{CHANNEL}""#),
    );
    let move_event = move_event();
    let extra_move = move_event.replacen('{', r#"{"extra":1,"#, 1);
    let duplicate_move = move_event.replacen('{', r#"{"seq":3,"#, 1);
    let move_unit_with_object = move_event.replace(r#""kind":"move""#, r#""kind":{"move":{}}"#);
    let wrong_move_type = move_event.replace(r#""type":"message""#, r#""type":"move""#);
    vec![
        ("step UUID", r#"{"type":"watch","channel":"bad"}"#.into()),
        (
            "event UUID",
            socket(r#"{"type":"channel_access_lost","channel_id":"bad"}"#),
        ),
        ("Message UUID", socket(&bad_message_id)),
        ("page Message UUID", event_page(&[bad_message_id])),
        (
            "duplicate step tag",
            r#"{"type":"stop","t\u0079pe":"stop"}"#.into(),
        ),
        (
            "duplicate hint",
            r#"{"type":"stop","refreshMentionNames":false,"refreshMentionNames":true}"#.into(),
        ),
        (
            "duplicate step field",
            r#"{"type":"socket_closed","connection":1,"connection":2,"code":1000}"#.into(),
        ),
        (
            "duplicate nested tag",
            socket(r#"{"type":"dm_list_changed","type":"dm_list_changed"}"#),
        ),
        (
            "duplicate event field",
            socket(&format!(
                r#"{{"type":"channel_access_lost","channel_id":"{CHANNEL}","channel_id":"{CHANNEL}"}}"#
            )),
        ),
        ("duplicate Message field", socket(&dup_message_id)),
        ("duplicate Move field", socket(&duplicate_move)),
        ("invalid step tag", r#"{"type":"invalid"}"#.into()),
        ("invalid numeric step tag", r#"{"type":999}"#.into()),
        ("missing step tag", r#"{"connection":1}"#.into()),
        ("null step tag", r#"{"type":null}"#.into()),
        ("invalid nested tag", socket(r#"{"type":"invalid"}"#)),
        ("invalid numeric nested tag", socket(r#"{"type":999}"#)),
        ("missing nested tag", socket("{}")),
        ("invalid Message kind", socket(&state_event("invalid"))),
        (
            "numeric Message kind",
            socket(&state_event("create").replace(r#""kind":"create""#, r#""kind":0"#)),
        ),
        (
            "external Message kind with an array",
            socket(&state_event("create").replace(r#""kind":"create""#, r#""kind":{"create":[]}"#)),
        ),
        (
            "external lifetime with an array",
            r#"{"type":"observe_history_generation","lifetime":{"current":[]},"result":{"kind":"success"}}"#.into(),
        ),
        ("invalid Move tag", socket(&wrong_move_type)),
        (
            "non-null external Move kind",
            socket(&move_unit_with_object),
        ),
        ("unknown Move field", socket(&extra_move)),
        ("unknown Move field on page", event_page(&[extra_move])),
        (
            "malformed positional event",
            socket(r#"["channel_access_lost","bad"]"#),
        ),
        ("empty positional event", socket("[]")),
        (
            "extra positional unit field",
            socket(r#"["dm_list_changed",1]"#),
        ),
        (
            "extra positional event field",
            socket(&format!(r#"["channel_access_lost","{CHANNEL}",1]"#)),
        ),
        (
            "wrong hint type",
            r#"{"type":"stop","refreshMentionNames":null}"#.into(),
        ),
        ("non-object step", r#"["stop"]"#.into()),
        ("trailing value", r#"{"type":"stop"} {}"#.into()),
        (
            "ignored out-of-range number",
            r#"{"type":"stop","extra":1e999}"#.into(),
        ),
        (
            "ignored unpaired surrogate",
            r#"{"type":"stop","extra":{"deep":"\ud800"}}"#.into(),
        ),
        (
            "ignored excessive depth",
            format!(
                r#"{{"type":"stop","extra":{}0{}}}"#,
                "[".repeat(128),
                "]".repeat(128)
            ),
        ),
    ]
}

#[test]
fn malformed_inputs_are_rejected() {
    for (name, json) in malformed_inputs() {
        assert!(base(&json).is_err(), "base accepted {name}: {json}");
        assert!(decode(&json).is_err(), "candidate accepted {name}: {json}");
    }
}

fn decode_repeatedly(
    inputs: &[String],
    iterations: usize,
    decoder: fn(&str) -> serde_json::Result<StepInput>,
) {
    for _ in 0..iterations {
        for input in inputs {
            black_box(decoder(black_box(input)).unwrap());
        }
    }
}

fn live_workload(decoder: fn(&str) -> serde_json::Result<StepInput>) {
    let events = [
        state_event("create"),
        state_event("edit"),
        state_event("delete"),
        move_event(),
        format!(r#"{{"type":"channel_access_lost","channel_id":"{CHANNEL}"}}"#),
    ];
    decode_repeatedly(&events.map(|event| socket(&event)), 50_000, decoder);
}

fn replay_workload(decoder: fn(&str) -> serde_json::Result<StepInput>) {
    let events: Vec<_> = [
        state_event("create"),
        state_event("edit"),
        state_event("delete"),
        move_event(),
    ]
    .into_iter()
    .cycle()
    .take(50)
    .collect();
    decode_repeatedly(&[event_page(&events)], 3_000, decoder);
}

#[test]
#[ignore = "release-mode decode workload"]
fn decode_live_base() {
    live_workload(base);
}

#[test]
#[ignore = "release-mode decode workload"]
fn decode_live_candidate() {
    live_workload(decode);
}

#[test]
#[ignore = "release-mode decode workload"]
fn decode_replay_base() {
    replay_workload(base);
}

#[test]
#[ignore = "release-mode decode workload"]
fn decode_replay_candidate() {
    replay_workload(decode);
}
