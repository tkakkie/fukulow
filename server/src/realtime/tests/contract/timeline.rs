use super::*;

impl Runner {
    pub(super) async fn timeline(
        &mut self,
        step: usize,
        spec: TimelineSpec,
    ) -> Result<(), Failure> {
        for label in spec.channel.labels() {
            let channel = self.channels[&label];
            let query = spec
                .query
                .iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect::<Vec<_>>()
                .join("&");
            let (status, page) = http::request(
                self.server.address,
                "GET",
                format!("/api/v1/channels/{channel}/timeline?{query}"),
                &self.members[&spec.member].token,
                Value::Null,
            )
            .await;
            let items = spec.expect.items.iter().map(|item| match item {
                TimelineItem::Message { message } => json!({"kind":"message","message":crate::test_support::with_empty_reactions(self.records[&(channel, message.created_seq)].clone())}),
                TimelineItem::Topic { topic } => {
                    let id = &self.topics[&(channel, topic.name.clone())];
                    let first_seq = self.records.iter().filter(|((id_channel, seq), record)| {
                        *id_channel == channel && *seq <= spec.expect.as_of_seq && record["topic_id"] == *id
                    }).map(|((_, seq), _)| *seq).min().unwrap();
                    json!({"kind":"topic","topic":{
                        "id":id,"name":topic.name,"first_seq":first_seq,"last_seq":topic.last_seq,
                        "message_count":topic.message_count,"latest_message":crate::test_support::with_empty_reactions(self.records[&(channel, topic.last_seq)].clone()),
                        "read_seq":topic.read_seq,"unread_count":topic.unread_count,"mention_unread_count":0
                    }})
                }
            }).collect::<Vec<_>>();
            assert!(Uuid::parse_str(page["history_generation"].as_str().unwrap()).is_ok());
            let senders: std::collections::BTreeSet<_> = items
                .iter()
                .map(|item| {
                    if item["kind"] == "message" {
                        &item["message"]["sender"]
                    } else {
                        &item["topic"]["latest_message"]["sender"]
                    }
                })
                .map(|id| id.as_str().unwrap())
                .collect();
            let identities: Vec<_> = senders
                .into_iter()
                .map(|id| json!({"id":id,"name":"Member","deactivated":false}))
                .collect();
            let expected = json!({
                "history_generation":page["history_generation"], "as_of_seq":spec.expect.as_of_seq,
                "observed_seq":self.recorded_position(channel), "items":items, "has_more":spec.expect.has_more,
                "authors":{"identities":identities}
            });
            if status != spec.expect.status || page != expected {
                eprintln!(
                    "timeline: expected status {} {expected}, got {status} {page}",
                    spec.expect.status
                );
                return Err(Failure::Timeline { step });
            }
        }
        Ok(())
    }
}
