use axum::serve::ListenerExt;
use fukulow_server::{
    AllowedHost, AppState, ServeOptions,
    auth::SignInThrottle,
    database::{MigrationFailure, PoolConfig},
    messages::{ReactionLimit, SendLimit, search::SearchEngine},
    realtime::AllowedOrigins,
};
use sqlx::postgres::PgPoolOptions;

mod http_trial;
mod init;
mod measurement_listener;
mod probe;
mod search_terms_cli;

const USAGE: &str = "Usage: fukulow-server [init --version TAG@sha256:DIGEST [--domain HOST] [--proxy caddy|nginx|none|trial] | probe | migrate [roles] | rotate-history-generation <organization UUID | --all> | search-terms verify|repair <organization UUID>]";

fn main() -> Result<(), Box<dyn std::error::Error>> {
    fukulow_server::observability::init()?;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [command, args @ ..] = args.as_slice()
        && command == "search-terms"
    {
        std::process::exit(search_terms_cli::execute(args));
    }
    let command = args
        .into_iter()
        .map(|arg| arg.into_string().map_err(|_| USAGE))
        .collect::<Result<Vec<_>, _>>()?;
    if let [command, args @ ..] = command.as_slice()
        && command == "init"
    {
        return Ok(init::execute(args)?);
    }
    if command.as_slice() == ["probe"] {
        return probe::execute(&listen_address()?).map_err(|_| {
            "Readiness probe failed; check FUKULOW_ADDR (host:port) and that the app is ready"
                .into()
        });
    }
    let trace = if command.is_empty() {
        fukulow_server::observability::revocation_trace::start()?
    } else {
        None
    };
    let result = server_main(command);
    if let Some(trace) = trace {
        let drained = trace.finish();
        result?;
        return Ok(drained?);
    }
    result
}

#[tokio::main]
async fn server_main(command: Vec<String>) -> Result<(), Box<dyn std::error::Error>> {
    match command.as_slice() {
        [] => {}
        [command] if command == "migrate" => {
            let pool = migration_pool().await?;
            return fukulow_server::database::migrate_and_grant(&pool)
                .await
                .map_err(|failure| match failure {
                    MigrationFailure::Precondition(error) => error,
                    MigrationFailure::Database(operation, error) => suppressed(operation, &error),
                });
        }
        [command, action] if command == "migrate" && action == "roles" => {
            let password = std::env::var("POSTGRES_APP_PASSWORD")
                .ok()
                .filter(|value| !value.is_empty())
                .ok_or("POSTGRES_APP_PASSWORD must be set to a nonempty app database password in UTF-8")?;
            let pool = migration_pool().await?;
            return fukulow_server::database::roles(&pool, &password).await;
        }
        [command, target] if command == "rotate-history-generation" => {
            let organization = if target == "--all" {
                None
            } else {
                Some(
                    uuid::Uuid::parse_str(target)
                        .map_err(|_| "Expected an Organization UUID or --all")?,
                )
            };
            let pool = migration_pool().await?;
            fukulow_server::auth::history::rotate(&pool, organization)
                .await
                .map_err(|error| {
                    fukulow_server::observability::database_failure(&error);
                    "History generation rotation failed (diagnostics suppressed)"
                })?;
            return Ok(());
        }
        _ => return Err(USAGE.into()),
    }
    let config = ServerConfig::from_env()?;
    if !config.cookie_secure {
        tracing::warn!(target: "fukulow", event = "http_trial", "Local HTTP trial uses non-Secure cookies. Do not use in production.");
    }
    let pools = config
        .pool_config
        .connect_app_pools(&config.database_url)
        .await
        .map_err(database_connection_error)?;
    let pool = &pools.general;
    let receipt_purge_pool =
        match optional_env("FUKULOW_RECEIPT_PURGE_DATABASE_URL")?.filter(|url| !url.is_empty()) {
            Some(url) => {
                let purge_pool = config
                    .pool_config
                    .connect_receipt_purger(&url)
                    .await
                    .map_err(database_connection_error)?;
                PoolConfig::validate_app_role(&purge_pool).await?;
                PoolConfig::validate_session(&purge_pool).await?;
                purge_pool
            }
            None => pool.clone(),
        };
    fukulow_server::messages::search::validate_writer_metadata(pool).await?;
    pools.validate_app_roles().await?;
    let pool_metrics = tokio::spawn(fukulow_server::database::report_app_pools_periodically(
        pools.clone(),
        fukulow_server::observability::watermark_timing_snapshot,
    ));
    fukulow_server::database::validate_migrations(pool).await?;
    fukulow_server::messages::search::validate_writer_parity(pool).await?;
    let listener = tokio::net::TcpListener::bind(&config.addr)
        .await
        .map_err(|_| "Listener bind failed; set FUKULOW_ADDR to a local host and available port")?;
    // Before serving; kept after the bind so the #151 baseline patch context is unchanged.
    pools.validate_sessions().await?;
    tracing::info!(target: "fukulow", event = "server_listening");
    let signal = fukulow_server::signal()?;
    let shutdown = fukulow_server::shutdown::Shutdown::default();
    let cancelled = || {
        let shutdown = shutdown.clone();
        async move { shutdown.cancelled().await }
    };
    let invite_cleanup = tokio::spawn(fukulow_server::auth::invites::cleanup::run(
        pool.clone(),
        cancelled(),
    ));
    let reclamation = tokio::spawn(fukulow_server::channels::dms::reclamation::run(
        pool.clone(),
        cancelled(),
    ));
    let receipt_expiry = tokio::spawn(fukulow_server::messages::receipts::purge_periodically(
        receipt_purge_pool,
        shutdown.clone(),
    ));
    let unread_snapshot_gc = tokio::spawn(fukulow_server::messages::run_unread_snapshot_gc(
        pool.clone(),
        cancelled(),
    ));
    let revocation_holds_sampler = fukulow_server::spawn_revocation_holds_sampler();
    let mut state = AppState::new(pools, config.setup_token, config.send_limit);
    state.shutdown = shutdown;
    state.cookie_secure = config.cookie_secure;
    state.sign_in_throttle = config.sign_in_throttle;
    state.ws_allowed_origins = config.ws_allowed_origins;
    state
        .message_delivery
        .set_reaction_limit(config.reaction_limit);
    let list_admission = state.channel_list_admission.clone();
    let metrics = tokio::spawn(async move {
        tokio::join!(
            fukulow_server::observability::report_periodically(),
            list_admission.report_periodically(),
        );
    });
    let background_tasks = [
        (revocation_holds_sampler, false),
        (Some(invite_cleanup), true),
        (Some(receipt_expiry), true),
        (Some(unread_snapshot_gc), true),
        (Some(reclamation), true),
        (Some(metrics), false),
        (Some(pool_metrics), false),
    ];
    let completed = fukulow_server::serve(
        listener.tap_io(move |stream| measurement_listener::apply(stream, config.send_buffer)),
        state,
        config.serve_options,
        signal,
        fukulow_server::DRAIN_TIMEOUT,
    )
    .await?;
    for (task, await_on_abort) in background_tasks {
        if let Some(task) = task {
            task.abort();
            if await_on_abort {
                let _ = task.await;
            }
        }
    }
    if !completed {
        tracing::warn!(target: "fukulow", event = "shutdown_drain_deadline", send_outcomes = "unknown");
        // Runtime destruction can outlast the drain deadline while blocking tasks finish.
        std::process::exit(0);
    }
    Ok(())
}

struct ServerConfig {
    send_buffer: Option<usize>,
    setup_token: String,
    database_url: String,
    ws_allowed_origins: AllowedOrigins,
    sign_in_throttle: SignInThrottle,
    cookie_secure: bool,
    serve_options: ServeOptions,
    send_limit: SendLimit,
    reaction_limit: ReactionLimit,
    addr: String,
    pool_config: PoolConfig,
}

impl ServerConfig {
    fn from_env() -> Result<Self, Box<dyn std::error::Error>> {
        let send_buffer = measurement_listener::send_buffer(
            optional_env(measurement_listener::SEND_BUFFER_ENV)?.as_deref(),
        )?;
        fukulow_server::messages::reactions::ReactionEmojiSet::load_embedded()?;
        let setup_token = std::env::var("FUKULOW_SETUP_TOKEN")
            .ok()
            .filter(|value| !matches!(value.trim(), "" | "setup-token-local-test-only"))
            .ok_or("FUKULOW_SETUP_TOKEN must be set to a private, random, nonblank UTF-8 token")?;
        let database_url = database_url()?;
        let origins = optional_env("FUKULOW_WS_ALLOWED_ORIGINS")?;
        let proxy_peers = optional_env("FUKULOW_TRUSTED_PROXIES")?;
        let proxy_header = optional_env("FUKULOW_CLIENT_IP_HEADER")?;
        let cookie_secure =
            http_trial::cookie_secure(proxy_peers.as_deref(), proxy_header.as_deref())?;
        if !cookie_secure && origins.is_some() {
            return Err("FUKULOW_HTTP_TRIAL requires same-origin WebSockets; unset FUKULOW_WS_ALLOWED_ORIGINS".into());
        }
        let ws_allowed_origins = AllowedOrigins::configured(origins.as_deref())?;
        let sign_in_throttle =
            SignInThrottle::with_proxy_config(proxy_peers.as_deref(), proxy_header.as_deref())?;
        let allowed_host = match std::env::var("FUKULOW_ALLOWED_HOST") {
            Ok(value) => AllowedHost::configured(&value)?,
            Err(std::env::VarError::NotPresent) => Default::default(),
            Err(_) => return Err("FUKULOW_ALLOWED_HOST must be valid text".into()),
        };
        let search_engine = match std::env::var("FUKULOW_SEARCH_ENGINE") {
            Ok(value) => SearchEngine::configured(Some(&value))?,
            Err(std::env::VarError::NotPresent) => Default::default(),
            Err(_) => return Err("FUKULOW_SEARCH_ENGINE must be disabled or d3r".into()),
        };
        let send_limit = SendLimit::configured(
            optional_env("FUKULOW_SEND_BURST")?.as_deref(),
            optional_env("FUKULOW_SEND_REFILL_PER_SECOND")?.as_deref(),
        )?;
        let reaction_limit = ReactionLimit::configured(
            optional_env("FUKULOW_REACTION_BURST")?.as_deref(),
            optional_env("FUKULOW_REACTION_REFILL_PER_SECOND")?.as_deref(),
        )?;
        let addr = listen_address()?;
        let allowed_host = if cookie_secure {
            allowed_host
        } else {
            http_trial::validate_bind(&addr)?;
            allowed_host.for_http_trial()?
        };
        let pool_config = PoolConfig::from_env()?;
        Ok(Self {
            send_buffer,
            setup_token,
            database_url,
            ws_allowed_origins,
            sign_in_throttle,
            cookie_secure,
            serve_options: ServeOptions {
                search_engine,
                allowed_host,
            },
            send_limit,
            reaction_limit,
            addr,
            pool_config,
        })
    }
}

async fn migration_pool() -> Result<sqlx::PgPool, Box<dyn std::error::Error>> {
    Ok(PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url()?)
        .await
        .map_err(database_connection_error)?)
}

fn suppressed(operation: &'static str, error: &sqlx::Error) -> Box<dyn std::error::Error> {
    tracing::info_span!(target: "fukulow", "database", operation)
        .in_scope(|| fukulow_server::observability::database_failure(error));
    "Database migration failed (diagnostics suppressed)".into()
}

fn database_url() -> Result<String, &'static str> {
    std::env::var("DATABASE_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or("DATABASE_URL must be set to a PostgreSQL connection URL in UTF-8")
}

fn database_connection_error(error: sqlx::Error) -> &'static str {
    fukulow_server::observability::database_failure(&error);
    "Database connection failed (diagnostics suppressed); check DATABASE_URL syntax, credentials and PostgreSQL availability"
}

fn optional_env(name: &str) -> Result<Option<String>, String> {
    match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(format!("{name} must be valid UTF-8")),
    }
}

fn listen_address() -> Result<String, String> {
    Ok(optional_env("FUKULOW_ADDR")?.unwrap_or_else(|| "0.0.0.0:8080".into()))
}
