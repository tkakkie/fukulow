use serde::de::{self, Deserialize, Deserializer, Visitor};
use std::{borrow::Cow, fmt};

/// Discriminator used by the direct JSON decoder. Ordinals follow declaration order.
#[doc(hidden)]
pub enum JsonTag<'a> {
    Name(Cow<'a, str>),
    Index(u64),
}

impl<'de, 'a> Deserialize<'de> for JsonTag<'a>
where
    'de: 'a,
{
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Discriminator;

        impl<'de> Visitor<'de> for Discriminator {
            type Value = JsonTag<'de>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a variant name or index")
            }

            fn visit_borrowed_str<E: de::Error>(self, str: &'de str) -> Result<Self::Value, E> {
                Ok(JsonTag::Name(Cow::Borrowed(str)))
            }

            fn visit_str<E: de::Error>(self, str: &str) -> Result<Self::Value, E> {
                Ok(JsonTag::Name(Cow::Owned(str.to_owned())))
            }

            fn visit_u64<E: de::Error>(self, index: u64) -> Result<Self::Value, E> {
                Ok(JsonTag::Index(index))
            }
        }

        deserializer.deserialize_any(Discriminator)
    }
}

impl JsonTag<'_> {
    #[doc(hidden)]
    pub fn resolve<'a, E: serde::de::Error>(
        &'a self,
        variants: &'static [&'static str],
    ) -> Result<&'a str, E> {
        match self {
            Self::Name(name) => Ok(name),
            Self::Index(index) => usize::try_from(*index)
                .ok()
                .and_then(|index| variants.get(index).copied())
                .ok_or_else(|| {
                    E::invalid_value(
                        serde::de::Unexpected::Unsigned(*index),
                        &"a declared variant index",
                    )
                }),
        }
    }
}

#[doc(hidden)]
#[derive(serde::Deserialize)]
pub struct UnitFields {}

/// Retain serde's accepted externally tagged unit forms for small enum fields.
#[doc(hidden)]
pub fn unit_enum<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<T, D::Error> {
    struct UnitEnum<T>(std::marker::PhantomData<T>);

    impl<'de, T: Deserialize<'de>> Visitor<'de> for UnitEnum<T> {
        type Value = T;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a unit enum")
        }

        fn visit_str<E: de::Error>(self, name: &str) -> Result<T, E> {
            T::deserialize(de::value::StrDeserializer::new(name))
        }

        fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<T, A::Error> {
            use de::Error as _;

            struct UnitPayload;

            impl<'de> Deserialize<'de> for UnitPayload {
                fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                    deserializer.deserialize_any(Self)
                }
            }

            impl<'de> Visitor<'de> for UnitPayload {
                type Value = Self;

                fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                    formatter.write_str("null or an empty object")
                }

                fn visit_unit<E: de::Error>(self) -> Result<Self, E> {
                    Ok(self)
                }

                fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self, A::Error> {
                    if map.next_key::<String>()?.is_some() {
                        return Err(A::Error::invalid_length(1, &self));
                    }
                    Ok(self)
                }
            }

            let name: String = map
                .next_key()?
                .ok_or_else(|| A::Error::invalid_length(0, &self))?;
            map.next_value::<UnitPayload>()?;
            if map.next_key::<String>()?.is_some() {
                return Err(A::Error::invalid_length(2, &"a single variant entry"));
            }
            self.visit_str(&name)
        }
    }

    deserializer.deserialize_any(UnitEnum(std::marker::PhantomData))
}

// The wire declarations also feed serde and OpenAPI. Generate only the
// per-variant field decoder here, so dispatch can bypass serde's tag buffer.
#[doc(hidden)]
#[macro_export]
macro_rules! tagged_json_enum {
    (
        decode $(#[$decode_attr:meta])* $decode_visibility:vis,
        $(#[$enum_attr:meta])*
        pub enum $name:ident {
            $(
                $(#[doc = $variant_doc:literal])*
                $tag:literal => $variant:ident $({
                    $(
                        $(#[doc = $field_doc:literal])*
                        $(#[serde($($serde:tt)*)])?
                        $(#[cfg_attr(feature = "openapi", schema($($schema:tt)*) $(,)? )])?
                        $field:ident: $ty:ty $(=> $decoder:literal)?,
                    )*
                })?,
            )*
            $(fallback $(#[$fallback_attr:meta])* $fallback:ident($fallback_ty:ty),)?
        }
    ) => {
        $(#[$enum_attr])*
        pub enum $name {
            $(
                $(#[doc = $variant_doc])*
                #[serde(rename = $tag)]
                $variant $({
                    $(
                        $(#[doc = $field_doc])*
                        $(#[serde($($serde)*)])?
                        $(#[cfg_attr(feature = "openapi", schema($($schema)*))])?
                        $field: $ty,
                    )*
                })?,
            )*
            $($(#[$fallback_attr])* $fallback($fallback_ty),)?
        }

        impl $name {
            $(#[$decode_attr])*
            #[doc(hidden)]
            $decode_visibility fn decode_tagged<'de, D: serde::Deserializer<'de>>(
                tag: &$crate::JsonTag<'_>,
                deserializer: D,
            ) -> Result<Self, D::Error> {
                const TAGS: &[&str] = &[$($tag),*];
                let tag = tag.resolve::<D::Error>(TAGS)?;
                match tag {
                    $(
                        $tag => {
                            $crate::tagged_json_enum!(@fields deserializer, $variant $({
                                $($(#[serde($($serde)*)])? $field: $ty $(=> $decoder)?,)*
                            })?)
                        }
                    )*
                    _ => Err(serde::de::Error::unknown_variant(tag, TAGS)),
                }
            }
        }
    };
    (@fields $deserializer:ident, $variant:ident) => {{
        let _: $crate::UnitFields = serde::Deserialize::deserialize($deserializer)?;
        Ok(Self::$variant)
    }};
    (@fields $deserializer:ident, $variant:ident {
        $($(#[$attr:meta])* $field:ident: $ty:ty $(=> $decoder:literal)?,)*
    }) => {{
        #[derive(serde::Deserialize)]
        struct Fields {
            $($(#[$attr])* $(#[serde(deserialize_with = $decoder)])? $field: $ty,)*
        }
        let Fields { $($field,)* } = serde::Deserialize::deserialize($deserializer)?;
        Ok(Self::$variant { $($field,)* })
    }};
}
