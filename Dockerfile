FROM rust:1.100.0-slim@sha256:6f14b2b4b278ec0d50aa1d69541c304ce0f95e0f6268487aa9924af1c2e9aebe AS rust-base
FROM rust-base AS wasm
WORKDIR /app
RUN rustup target add wasm32-unknown-unknown \
 && cargo install wasm-bindgen-cli --version 0.2.130 --locked
COPY Cargo.toml Cargo.lock ./
COPY server/Cargo.toml server/Cargo.toml
COPY server/test-macros/Cargo.toml server/test-macros/Cargo.toml
COPY api-types/Cargo.toml api-types/Cargo.toml
COPY client-core/Cargo.toml client-core/Cargo.toml
COPY load/bot/Cargo.toml load/bot/Cargo.toml
# Cache the compiled Wasm dependencies across edits to either workspace crate.
RUN mkdir -p load/bot/src server/src server/test-macros/src api-types/src client-core/src \
 && touch load/bot/src/main.rs server/src/lib.rs server/src/main.rs server/test-macros/src/lib.rs api-types/src/lib.rs client-core/src/lib.rs \
 && cargo build --locked --profile wasm-release -p fukulow-client-core --features wasm --target wasm32-unknown-unknown \
 && cargo clean --locked --profile wasm-release --target wasm32-unknown-unknown -p fukulow-client-core -p fukulow-api
COPY api-types/src/ api-types/src/
COPY client-core/src/ client-core/src/
RUN cargo build --locked --profile wasm-release -p fukulow-client-core --features wasm --target wasm32-unknown-unknown \
 && wasm-bindgen --target web --remove-name-section --remove-producers-section --out-dir web/wasm target/wasm32-unknown-unknown/wasm-release/fukulow_client_core.wasm

# Third-party notices (#807): cargo-about lists the shipped crates' licenses; cargo tree names the crates the
# server binary (this build's host target) and the browser wasm core link, so the notice is checked against them.
FROM rust-base AS rust-notices
WORKDIR /app
RUN cargo install cargo-about --version 0.9.3 --locked --features cli
COPY Cargo.toml Cargo.lock about.toml ./
COPY server/Cargo.toml server/Cargo.toml
COPY server/test-macros/Cargo.toml server/test-macros/Cargo.toml
COPY api-types/Cargo.toml api-types/Cargo.toml
COPY client-core/Cargo.toml client-core/Cargo.toml
COPY load/bot/Cargo.toml load/bot/Cargo.toml
RUN mkdir -p load/bot/src server/src server/test-macros/src api-types/src client-core/src /notices \
 && touch load/bot/src/main.rs server/src/lib.rs server/src/main.rs server/test-macros/src/lib.rs api-types/src/lib.rs client-core/src/lib.rs \
 && cargo fetch --locked \
 && cargo about generate --frozen --fail --workspace --all-features --format json -o /notices/rust.json \
 && cargo tree --frozen -e normal,build -p fukulow-server --target "$(rustc -vV | sed -n 's/^host: //p')" --prefix none -f '{p}' > /notices/shipped-crates.txt \
 && cargo tree --frozen -e normal,build -p fukulow-client-core --features wasm --target wasm32-unknown-unknown --prefix none -f '{p}' >> /notices/shipped-crates.txt

FROM node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS web
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
# The build's bundle-licenses plugin checks bundled npm packages against this allow-list (#807).
COPY deny.toml /app/deny.toml
COPY contract/reactions/emoji.json /app/contract/reactions/emoji.json
COPY web/ ./
COPY --from=wasm /app/web/wasm wasm/
# The pinned Rust stage already generated the artifact.
RUN npm run build --ignore-scripts

FROM web AS notices
COPY scripts/third-party-notices.ts /app/scripts/third-party-notices.ts
COPY --from=rust-notices /notices/ /notices/
COPY LICENSE-MIT LICENSE-APACHE /licenses/
RUN node /app/scripts/third-party-notices.ts /notices/rust.json /app/web/bundle-licenses.json /notices/shipped-crates.txt /licenses/THIRD-PARTY-NOTICES.txt

FROM rust-base AS server
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY server/Cargo.toml server/Cargo.toml
COPY api-types/Cargo.toml api-types/Cargo.toml
COPY client-core/Cargo.toml client-core/Cargo.toml
COPY load/bot/Cargo.toml load/bot/Cargo.toml
# Every workspace crate's manifest must be present to resolve the lockfile, even
# dev-only ones (test-macros) that the release binary never builds; stub their sources.
COPY server/test-macros/Cargo.toml server/test-macros/Cargo.toml
# Dependency-only layer: cached until Cargo.toml/Cargo.lock change.
RUN mkdir -p load/bot/src server/src server/test-macros/src api-types/src client-core/src && echo "" > server/src/lib.rs && echo "fn main() {}" > server/src/main.rs \
 && touch load/bot/src/main.rs \
 && echo "" > server/test-macros/src/lib.rs \
 && echo "" > api-types/src/lib.rs \
 && echo "" > client-core/src/lib.rs \
 && cargo build --locked --release -p fukulow-server && rm -rf server/src server/test-macros/src api-types/src client-core/src
# Integration tests and examples do not contribute to the release binary.
COPY server/src/ server/src/
COPY server/migrations/ server/migrations/
COPY api-types/src/ api-types/src/
COPY contract/reactions/emoji.json contract/reactions/emoji.json
COPY deploy/db-*.sql deploy/
RUN mkdir -p server/test-macros/src client-core/src && touch server/test-macros/src/lib.rs client-core/src/lib.rs
COPY --from=web /app/web/dist web/dist
RUN cargo clean --locked --release -p fukulow-server -p fukulow-api \
 && cargo build --locked --release -p fukulow-server

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS production
RUN groupadd --gid 10001 fukulow \
 && useradd --uid 10001 --gid fukulow --no-create-home --shell /usr/sbin/nologin fukulow
COPY --from=server /app/target/release/fukulow-server /usr/local/bin/fukulow-server
# Project license texts (with the copyright notice) and generated third-party notices (#807, README).
COPY --from=notices /licenses/ /usr/share/licenses/fukulow/
# glibc malloc only (#340): Argon2's 19 MiB buffers go to mmap and return to the
# OS on free. Re-evaluate whenever the base image or libc changes.
ENV MALLOC_MMAP_THRESHOLD_=131072
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["fukulow-server"]

FROM server AS conn-setup-build
COPY server/examples/ server/examples/
COPY server/test-macros/src/ server/test-macros/src/
RUN cargo build --locked --release -p fukulow-server --example measure_conn_setup

FROM production AS conn-setup
COPY --from=conn-setup-build /app/target/release/examples/measure_conn_setup /usr/local/bin/

FROM production AS release
