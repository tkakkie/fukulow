use axum::serve::ListenerExt;
use fukulow_server::{
    AllowedHost, AppState, ServeOptions,
    auth::SignInThrottle,
    database::{MigrationFailure, PoolConfig},
    messages::{ReactionLimit, SendLimit, search::SearchEngine},
    realtime::AllowedOrigins,
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

mod attachment_config;
mod http_trial;
mod init;
mod measurement_listener;
mod probe;
mod search_terms_cli;

const USAGE: &str = "Usage: fukulow-server [init --version TAG@sha256:DIGEST [--domain HOST] [--proxy caddy|nginx|none|trial] | probe | migrate [roles] | rotate-history-generation <organization UUID | --all> | search-terms verify|repair <organization UUID>]";
const DATABASE_URL: &str = "DATABASE_URL";
const PURGE_DATABASE_URL: &str = "FUKULOW_RECEIPT_PURGE_DATABASE_URL";
const SEND_GROUP_COMMIT: &str = "FUKULOW_SEND_GROUP_COMMIT";
const SERVER_TIMING_ENV: &str = "FUKULOW_MEASUREMENT_SERVER_TIMING";

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let observability = fukulow_server::observability::init();
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [command, args @ ..] = args.as_slice()
        && command == "search-terms"
    {
        let code = match observability.and_then(|()| runtime()) {
            Ok(runtime) => runtime.block_on(search_terms_cli::execute(args)),
            Err(error) => {
                eprintln!("{error}");
                2
            }
        };
        std::process::exit(code);
    }
    observability?;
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
    let runtime = runtime()?;
    let trace = if command.is_empty() {
        fukulow_server::observability::revocation_trace::start()?
    } else {
        None
    };
    let result = runtime.block_on(server_main(command));
    drop(runtime);
    if let Some(trace) = trace {
        let drained = trace.finish();
        result?;
        return Ok(drained?);
    }
    result
}

fn runtime() -> Result<tokio::runtime::Runtime, Box<dyn std::error::Error>> {
    const THREADS_ERROR: &str =
        "TOKIO_WORKER_THREADS must be an integer in 1..=1024; set it to a worker count or unset it";
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    if let Some(workers) = optional_env("TOKIO_WORKER_THREADS").map_err(|_| THREADS_ERROR)? {
        let workers = workers
            .parse::<usize>()
            .ok()
            .filter(|count| (1..=1024).contains(count))
            .ok_or(THREADS_ERROR)?;
        builder.worker_threads(workers);
    }
    Ok(builder.enable_all().build().map_err(|_| {
        "Could not start the runtime; lower or unset TOKIO_WORKER_THREADS and check system limits"
    })?)
}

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
            let password = required_env(
                "POSTGRES_APP_PASSWORD",
                "set it to a nonempty UTF-8 app database password",
                |value| !value.is_empty(),
            )?;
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
    let attachment_uploads = attachment_config::open().await?;
    let config = ServerConfig::from_env()?;
    if config.serve_options.measurement_server_timing {
        tracing::warn!(target: "fukulow", event = "measurement_server_timing_enabled");
    }
    if !config.cookie_secure {
        tracing::warn!(target: "fukulow", event = "http_trial", "Local HTTP trial uses non-Secure cookies. Do not use in production.");
    }
    let primary_options = database_options(DATABASE_URL, &config.database_url)?;
    let receipt_purge_options = config
        .receipt_purge_url
        .as_deref()
        .map(|url| database_options(PURGE_DATABASE_URL, url))
        .transpose()?;
    let pools = config
        .pool_config
        .connect_app_pools(primary_options)
        .await
        .map_err(|error| database_connection_error(DATABASE_URL, error))?;
    let pool = &pools.general;
    let receipt_purge_pool = match receipt_purge_options {
        Some(options) => {
            let purge_pool = config
                .pool_config
                .connect_receipt_purger(options)
                .await
                .map_err(|error| database_connection_error(PURGE_DATABASE_URL, error))?;
            PoolConfig::validate_app_role(&purge_pool)
                .await
                .map_err(|error| format!("Check {PURGE_DATABASE_URL}: {error}"))?;
            PoolConfig::validate_session(&purge_pool)
                .await
                .map_err(|error| format!("Check {PURGE_DATABASE_URL}: {error}"))?;
            purge_pool
        }
        None => pool.clone(),
    };
    fukulow_server::messages::search::validate_writer_metadata(pool).await?;
    pools
        .validate_app_roles()
        .await
        .map_err(|error| format!("Check {DATABASE_URL}: {error}"))?;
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
    pools
        .validate_sessions()
        .await
        .map_err(|error| format!("Check {DATABASE_URL}: {error}"))?;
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
    let attachment_sweep = attachment_uploads.as_ref().map(|uploads| {
        let uploads = uploads.clone();
        let pool = pool.clone();
        let stop = cancelled();
        tokio::spawn(async move { uploads.sweep_periodically(&pool, stop).await })
    });
    let revocation_holds_sampler = fukulow_server::spawn_revocation_holds_sampler();
    let mut state = AppState::new(pools, config.setup_token, config.send_limit);
    state.attachment_uploads = attachment_uploads;
    state.shutdown = shutdown;
    state.cookie_secure = config.cookie_secure;
    state.sign_in_throttle = config.sign_in_throttle;
    state.ws_allowed_origins = config.ws_allowed_origins;
    state
        .message_delivery
        .set_reaction_limit(config.reaction_limit);
    if config.send_fifo {
        state.message_delivery.enable_send_fifo();
    }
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
        (attachment_sweep, true),
        (Some(receipt_expiry), true),
        (Some(unread_snapshot_gc), true),
        (Some(reclamation), true),
        (state.message_delivery.spawn_send_fifo_sampler(), false),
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
    receipt_purge_url: Option<String>,
    ws_allowed_origins: AllowedOrigins,
    sign_in_throttle: SignInThrottle,
    cookie_secure: bool,
    serve_options: ServeOptions,
    send_limit: SendLimit,
    send_fifo: bool,
    reaction_limit: ReactionLimit,
    addr: String,
    pool_config: PoolConfig,
}

impl ServerConfig {
    fn from_env() -> Result<Self, Box<dyn std::error::Error>> {
        let send_buffer = measurement_listener::send_buffer(
            optional_env(measurement_listener::SEND_BUFFER_ENV)?.as_deref(),
        )?;
        let measurement_server_timing = match optional_env(SERVER_TIMING_ENV)?.as_deref() {
            None => false,
            Some("on") => true,
            Some(_) => return Err(format!("{SERVER_TIMING_ENV} must be on or unset").into()),
        };
        fukulow_server::messages::reactions::ReactionEmojiSet::load_embedded()?;
        let setup_token = required_env(
            "FUKULOW_SETUP_TOKEN",
            "run `fukulow-server init` for Compose or set a private, random, nonblank UTF-8 token",
            |value| !matches!(value.trim(), "" | "setup-token-local-test-only"),
        )?;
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
        let allowed_host = match optional_env("FUKULOW_ALLOWED_HOST")? {
            Some(value) => AllowedHost::configured(&value)?,
            None => Default::default(),
        };
        let search_engine =
            SearchEngine::configured(optional_env("FUKULOW_SEARCH_ENGINE")?.as_deref())?;
        let send_limit = SendLimit::configured(
            optional_env("FUKULOW_SEND_BURST")?.as_deref(),
            optional_env("FUKULOW_SEND_REFILL_PER_SECOND")?.as_deref(),
        )?;
        let send_fifo = match optional_env(SEND_GROUP_COMMIT)?.as_deref() {
            None | Some("off") => false,
            Some("fifo") => true,
            Some(_) => return Err(format!("{SEND_GROUP_COMMIT} must be off or fifo").into()),
        };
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
        let receipt_purge_url = optional_env(PURGE_DATABASE_URL)?.filter(|url| !url.is_empty());
        Ok(Self {
            send_buffer,
            setup_token,
            database_url,
            receipt_purge_url,
            ws_allowed_origins,
            sign_in_throttle,
            cookie_secure,
            serve_options: ServeOptions {
                search_engine,
                allowed_host,
                measurement_server_timing,
            },
            send_limit,
            send_fifo,
            reaction_limit,
            addr,
            pool_config,
        })
    }
}

async fn migration_pool() -> Result<sqlx::PgPool, Box<dyn std::error::Error>> {
    Ok(PgPoolOptions::new()
        .max_connections(1)
        .connect_with(database_options(DATABASE_URL, &database_url()?)?)
        .await
        .map_err(|error| database_connection_error(DATABASE_URL, error))?)
}

fn suppressed(operation: &'static str, error: &sqlx::Error) -> Box<dyn std::error::Error> {
    tracing::info_span!(target: "fukulow", "database", operation)
        .in_scope(|| fukulow_server::observability::database_failure(error));
    "Database migration failed (diagnostics suppressed)".into()
}

fn database_url() -> Result<String, String> {
    required_env(
        DATABASE_URL,
        "set a PostgreSQL connection URL in UTF-8 or run `fukulow-server init` for Compose",
        |value| !value.trim().is_empty(),
    )
}

fn database_options(name: &str, url: &str) -> Result<PgConnectOptions, String> {
    let options = url
        .parse()
        .map_err(|error| database_connection_error(name, error))?;
    if !url
        .trim_start()
        .split_once("://")
        .is_some_and(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("postgres") || scheme.eq_ignore_ascii_case("postgresql")
        })
    {
        return Err(format!(
            "{name} is invalid: set a postgres:// or postgresql:// connection URL"
        ));
    }
    Ok(options)
}

fn database_connection_error(name: &str, error: sqlx::Error) -> String {
    fukulow_server::observability::database_failure(&error);
    format!(
        "Database connection failed (diagnostics suppressed); check {name} syntax, credentials and PostgreSQL availability"
    )
}

fn required_env(name: &str, fix: &str, valid: impl FnOnce(&str) -> bool) -> Result<String, String> {
    match std::env::var(name) {
        Ok(value) if valid(&value) => Ok(value),
        Err(std::env::VarError::NotPresent) => Err(format!("{name} is missing: {fix}")),
        _ => Err(format!("{name} is invalid: {fix}")),
    }
}

fn optional_env(name: &str) -> Result<Option<String>, String> {
    match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(format!(
            "{name} must be valid UTF-8; set it as UTF-8 text or unset it"
        )),
    }
}

fn listen_address() -> Result<String, String> {
    Ok(optional_env("FUKULOW_ADDR")?.unwrap_or_else(|| "0.0.0.0:8080".into()))
}
