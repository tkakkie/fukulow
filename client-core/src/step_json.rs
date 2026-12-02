use crate::{Input, StepInput};
use fukulow_api::{ChannelEventPage, JsonTag, MessageMoveEvent, ServerEvent};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::value::RawValue;
use std::fmt;

#[cfg(test)]
mod tests;

pub(crate) fn decode(json: &str) -> serde_json::Result<StepInput> {
    let Header {
        tag,
        refresh_mention_names,
    } = serde_json::from_str(json)?;
    Ok(StepInput {
        input: Input::decode_tagged(&tag, &mut serde_json::Deserializer::from_str(json))?,
        refresh_mention_names,
    })
}

struct Header<'a> {
    tag: JsonTag<'a>,
    refresh_mention_names: bool,
}

impl<'de> Deserialize<'de> for Header<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_map(HeaderVisitor)
    }
}

struct HeaderVisitor;

impl<'de> Visitor<'de> for HeaderVisitor {
    type Value = Header<'de>;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a step input object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        use de::Error as _;

        #[derive(serde::Deserialize)]
        #[serde(field_identifier)]
        enum Field {
            #[serde(rename = "type")]
            Tag,
            #[serde(rename = "refreshMentionNames")]
            RefreshMentionNames,
            #[serde(other)]
            Other,
        }

        let mut tag = None;
        let mut refresh_mention_names = None;
        while let Some(field) = map.next_key()? {
            match field {
                Field::Tag if tag.is_some() => return Err(A::Error::duplicate_field("type")),
                Field::Tag => tag = Some(map.next_value()?),
                Field::RefreshMentionNames if refresh_mention_names.is_some() => {
                    return Err(A::Error::duplicate_field("refreshMentionNames"));
                }
                Field::RefreshMentionNames => refresh_mention_names = Some(map.next_value()?),
                Field::Other => {
                    map.next_value::<Validate>()?;
                }
            }
        }
        Ok(Header {
            tag: tag.ok_or_else(|| A::Error::missing_field("type"))?,
            refresh_mention_names: refresh_mention_names.unwrap_or_default(),
        })
    }
}

// IgnoredAny in serde_json skips surrogate, number range and depth checks that
// the generic decoder performs even on unknown fields. Validate without storage.
struct Validate;

impl<'de> Deserialize<'de> for Validate {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(Self)
    }
}

impl<'de> Visitor<'de> for Validate {
    type Value = Self;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self, A::Error> {
        while seq.next_element::<Self>()?.is_some() {}
        Ok(self)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self, A::Error> {
        while map.next_entry::<Self, Self>()?.is_some() {}
        Ok(self)
    }
}

pub(crate) fn event<'de, D: Deserializer<'de>>(deserializer: D) -> Result<ServerEvent, D::Error> {
    let json = <&RawValue>::deserialize(deserializer)?.get();
    decode_event(json).map_err(de::Error::custom)
}

fn decode_event(json: &str) -> serde_json::Result<ServerEvent> {
    let state = if json.trim_ascii_start().starts_with('[') {
        let mut deserializer = serde_json::Deserializer::from_str(json);
        deserializer.deserialize_seq(PositionalEvent)
    } else {
        #[derive(serde::Deserialize)]
        struct EventHeader<'a> {
            #[serde(rename = "type", borrow)]
            tag: JsonTag<'a>,
        }

        serde_json::from_str::<EventHeader<'_>>(json).and_then(|header| {
            ServerEvent::decode_tagged(&header.tag, &mut serde_json::Deserializer::from_str(json))
        })
    };
    state.or_else(|state_error| {
        // The strict Move envelope shares the Message tag and has its own kind.
        // Keep its diagnostic when the input identifies itself as a Move.
        serde_json::from_str::<MessageMoveEvent>(json)
            .map(ServerEvent::Move)
            .map_err(|move_error| {
                if identifies_move(json) {
                    move_error
                } else {
                    state_error
                }
            })
    })
}

fn identifies_move(json: &str) -> bool {
    #[derive(serde::Deserialize)]
    struct Kind {
        kind: fukulow_api::MoveEventKind,
    }

    serde_json::from_str::<Kind>(json)
        .is_ok_and(|value| matches!(value.kind, fukulow_api::MoveEventKind::Move))
}

struct PositionalEvent;

impl<'de> Visitor<'de> for PositionalEvent {
    type Value = ServerEvent;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a positional server event")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let tag: JsonTag<'_> = seq
            .next_element()?
            .ok_or_else(|| de::Error::invalid_length(0, &self))?;
        ServerEvent::decode_tagged(&tag, de::value::SeqAccessDeserializer::new(seq))
    }
}

#[derive(serde::Deserialize)]
struct DecodedEvent(#[serde(deserialize_with = "event")] ServerEvent);

pub(crate) fn event_page<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<ChannelEventPage, D::Error> {
    let page = ChannelEventPage::<DecodedEvent>::deserialize(deserializer)?;
    Ok(ChannelEventPage {
        history_generation: page.history_generation,
        events: page.events.into_iter().map(|event| event.0).collect(),
        has_more: page.has_more,
    })
}
