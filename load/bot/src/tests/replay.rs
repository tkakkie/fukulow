use std::time::Duration;

use fukulow_api::{ChannelEventPage, MessageStateKind, ServerEvent};
use serde_json::{Value, json};
use tokio::time::timeout;
use uuid::Uuid;

use super::{A, GENERATION, MEMBER, ORG, fake, history, message, subscribe, subscribed};
use crate::{Identity, Result, workload};

const READER: Uuid = Uuid::from_u128(7);
const FROM: i64 = 7;
const THROUGH: i64 = 57;
const WITHHELD: i64 = 32;
const BEFORE_GAP: i64 = WITHHELD - 1;
const GAP_INDEX: usize = (BEFORE_GAP - FROM) as usize;

enum ReplayCase {
    Complete,
    MissingWebSocketPosition,
    CorruptHttpBody,
}

fn committed_events(sends: &[Value]) -> impl Iterator<Item = ServerEvent> + '_ {
    assert_eq!(sends.len(), 50);
    (FROM + 1..=THROUGH)
        .zip(sends)
        .map(|(seq, body)| ServerEvent::Message {
            seq,
            kind: MessageStateKind::Create,
            message: fake::apply_send(message(A, seq), body),
        })
}

async fn run(case: ReplayCase) -> Result<workload::Replay> {
    let omit_last_frame = matches!(case, ReplayCase::MissingWebSocketPosition);
    let corrupt_fill = matches!(case, ReplayCase::CorruptHttpBody);
    let initial_watch = || vec![subscribe(A, FROM), subscribed(A, FROM)];
    let mut http = vec![history(A, FROM, None), history(A, FROM, None)];
    http.extend((FROM + 1..=THROUGH).map(|seq| fake::HttpStep::post_receipt(A, message(A, seq))));
    http.push(fake::HttpStep::get_with_sends(
        format!(
            "/channels/{A}/events?limit=50&after_seq={BEFORE_GAP}&history_generation={GENERATION}"
        ),
        move |sends| ChannelEventPage {
            history_generation: GENERATION,
            events: committed_events(sends)
                .skip(GAP_INDEX)
                .map(|mut event| {
                    if let ServerEvent::Message {
                        seq: WITHHELD,
                        message,
                        ..
                    } = &mut event
                        && corrupt_fill
                    {
                        message.body = Some("incorrect HTTP fill body".into());
                    }
                    event
                })
                .collect(),
            has_more: false,
        },
    ));
    let server = fake::Fake::start(
        http,
        vec![
            initial_watch(),
            initial_watch(),
            vec![
                subscribe(A, FROM),
                fake::Action::Events(Box::new(move |sends| {
                    let mut events = committed_events(sends).collect::<Vec<_>>();
                    if omit_last_frame {
                        events.pop();
                    }
                    // The reader must withhold both copies of this position.
                    let duplicate = committed_events(sends).nth(GAP_INDEX).unwrap();
                    events.insert(GAP_INDEX, duplicate);
                    events
                })),
                subscribed(A, THROUGH),
            ],
        ],
    )
    .await;
    let report = timeout(
        Duration::from_secs(6),
        workload::replay(
            &server.origin,
            workload::Fixture {
                organization: ORG,
                channel: A,
                reader: Identity {
                    member: READER,
                    token: fake::TOKEN.into(),
                },
                writer: Identity {
                    member: MEMBER,
                    token: fake::TOKEN.into(),
                },
            },
        ),
    )
    .await
    .expect("scripted replay did not finish");
    assert_eq!(server.verify().await.len(), 50);
    report
}

#[tokio::test]
async fn replay_withholds_duplicate_frames_and_recovers_the_committed_range() {
    let report = serde_json::to_value(run(ReplayCase::Complete).await.unwrap()).unwrap();
    assert_eq!(report["from_seq"], json!(7));
    assert_eq!(report["through_seq"], json!(57));
    assert_eq!(report["withheld_seq"], json!(32));
    assert_eq!(report["websocket_messages"], json!(50));
}

#[tokio::test]
async fn replay_rejects_a_websocket_position_missing_even_after_http_recovers_it() {
    assert_eq!(
        run(ReplayCase::MissingWebSocketPosition)
            .await
            .err()
            .unwrap()
            .to_string(),
        "replay or gap fill did not cover the expected range"
    );
}

#[tokio::test]
async fn replay_rejects_a_recovered_message_that_differs_from_its_receipt() {
    assert_eq!(
        run(ReplayCase::CorruptHttpBody)
            .await
            .err()
            .unwrap()
            .to_string(),
        "recovered Messages differ from committed Messages"
    );
}
