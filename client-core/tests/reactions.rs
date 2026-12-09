#[cfg(test)]
mod tests {
    use fukulow_api::Message;
    use fukulow_client_core::{Core, Effect, StepInput, StepResult};
    use serde::Deserialize;
    use serde_json::{Value, json};
    use uuid::Uuid;

    #[derive(Deserialize)]
    struct Contract {
        channel: Uuid,
        viewer: Uuid,
        messages: Value,
        events: Value,
        scenarios: Vec<Scenario>,
    }

    #[derive(Deserialize)]
    struct Scenario {
        name: String,
        steps: Vec<Expectation>,
    }

    #[derive(Deserialize)]
    struct Expectation {
        input: Value,
        cursor: Option<i64>,
        message: Option<Value>,
        fetch: Option<String>,
        #[serde(default)]
        no_fetch: bool,
        #[serde(default)]
        record: bool,
        projection_reactions: Option<Value>,
    }

    impl Contract {
        fn expand(&self, core: &Core, input: &Value) -> Value {
            let view = core.channel(self.channel);
            match input {
                Value::Object(o) if o.len() == 1 && o.contains_key("message") => {
                    self.messages[o["message"].as_str().unwrap()].clone()
                }
                Value::Object(o) if o.len() == 1 && o.contains_key("event") => {
                    self.expand(core, &self.events[o["event"].as_str().unwrap()])
                }
                Value::Object(o) => Value::Object(
                    o.iter()
                        .map(|(k, v)| (k.clone(), self.expand(core, v)))
                        .collect(),
                ),
                Value::Array(a) => Value::Array(a.iter().map(|v| self.expand(core, v)).collect()),
                Value::String(s) => match s.as_str() {
                    "connection" => json!(core.session().connection.unwrap()),
                    "issue" => json!(core.history_issue().unwrap()),
                    "subscription" => json!(view.unwrap().subscription.as_ref().unwrap().id),
                    "latest" => json!(view.unwrap().latest.unwrap()),
                    "older" => json!(view.unwrap().older.unwrap()),
                    "fill" => json!(view.unwrap().fill.unwrap()),
                    _ => input.clone(),
                },
                _ => input.clone(),
            }
        }
    }

    fn reaction_state(message: &Message) -> Value {
        let version = message.reactions_version.unwrap_or_default();
        json!({
            "id": message.id,
            "deleted": message.deleted,
            "reactions_version": version,
            "reactions": if version == 0 {
                json!(message.reactions.as_deref().unwrap_or_default())
            } else {
                json!(message.reactions)
            },
            "my_reactions": message.my_reactions,
        })
    }

    fn step(core: &mut Core, input: Value) -> StepResult {
        core.step(serde_json::from_value::<StepInput>(input).unwrap())
    }

    fn run_scenarios(select: impl Fn(&Scenario) -> bool) {
        let contract: Contract =
            serde_json::from_str(include_str!("../../contract/realtime/reactions.json")).unwrap();
        assert!(contract.scenarios.iter().any(&select));
        for scenario in contract.scenarios.iter().filter(|s| select(s)) {
            let mut core = Core::new(contract.viewer);
            step(
                &mut core,
                json!({"type":"session_start","selfId":contract.viewer}),
            );
            let connection = core.session().connection.unwrap();
            step(
                &mut core,
                json!({"type":"connection_ready","connection":connection}),
            );
            step(
                &mut core,
                json!({"type":"watch","channel":contract.channel}),
            );

            for (index, expected) in scenario.steps.iter().enumerate() {
                let context = format!("{} step {}", scenario.name, index + 1);
                let input = contract.expand(&core, &expected.input);
                let before = core.channel(contract.channel).unwrap().mutation_seq;
                let result = step(&mut core, input.clone());
                let view = core.channel(contract.channel).unwrap();
                assert_eq!(view.cursor, expected.cursor, "{context}");
                if let Some(reactions) = &expected.projection_reactions {
                    assert!(view.messages.is_empty(), "{context}");
                    assert!(result.records.is_empty(), "{context}");
                    let result = serde_json::to_value(&result).unwrap();
                    assert_eq!(
                        result["reactionUpdates"][contract.channel.to_string()],
                        *reactions,
                        "{context}"
                    );
                }
                if input["event"]["kind"] == "reaction" || input["type"] == "reaction_ack" {
                    assert_eq!(view.mutation_seq, before, "{context}");
                }
                if let Some(message_expected) = &expected.message {
                    let id: Uuid = serde_json::from_value(message_expected["id"].clone()).unwrap();
                    let held = view.messages.iter().find(|m| m.id == id).unwrap();
                    assert_eq!(reaction_state(held), *message_expected, "{context}");
                    if held.deleted {
                        assert!(held.body.is_none(), "{context}");
                        assert!(
                            held.reactions.is_none() && held.reactions_version.is_none(),
                            "{context}"
                        );
                    }
                    if message_expected["reactions_version"] == 0
                        && input["event"]["kind"] == "create"
                    {
                        assert!(
                            held.reactions.is_none() && held.reactions_version.is_none(),
                            "{context}"
                        );
                    }
                    if expected.record {
                        assert!(
                            result.records.iter().any(|(channel, messages)| *channel
                                == contract.channel
                                && messages
                                    .iter()
                                    .any(|m| reaction_state(m) == *message_expected)),
                            "{context}"
                        );
                    }
                }
                if let Some(page) = &expected.fetch {
                    let effects = serde_json::to_value(&result.effects).unwrap();
                    assert!(
                        effects
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|e| { e["type"] == "fetch_history" && e["page"] == *page }),
                        "{context}: {effects}"
                    );
                }
                if expected.no_fetch {
                    assert!(
                        !result
                            .effects
                            .iter()
                            .any(|effect| matches!(effect, Effect::FetchHistory { .. })),
                        "{context}: {:?}",
                        result.effects
                    );
                }
            }
        }
    }

    #[test]
    fn live_and_replay_reaction_fixtures_converge() {
        run_scenarios(|scenario| {
            !scenario
                .steps
                .iter()
                .any(|s| s.projection_reactions.is_some())
        });
    }

    #[test]
    fn a_reaction_only_delta_updates_projection_records_on_live_delivery_and_replay() {
        run_scenarios(|scenario| {
            scenario.name == "a projection-only Message receives live and replay Reaction updates"
        });
    }

    #[test]
    fn a_stale_projection_response_emits_the_newer_reaction_state() {
        run_scenarios(|scenario| {
            scenario.name == "a stale projection page receives the converged Reaction fields"
        });
    }
}
