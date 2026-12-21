-- Phase 0 M1b Hub PostgreSQL incremental 3 thin tables DDL
-- Aligned with Hai-Gateway-M1契约冻结规范.md §5.2 (v1.3)
-- Zero alterations to existing Hub / Kernel tables; zero large bytea columns in Hub PG.

CREATE SCHEMA IF NOT EXISTS audit;

-- 1. Authoritative request audit thin master table
CREATE TABLE audit.llm_request_audits (
    audit_id                   uuid PRIMARY KEY,
    schema_version             smallint NOT NULL CHECK (schema_version = 1),
    gateway_instance_id        varchar(128) NOT NULL,
    envelope_sha256            char(64) NOT NULL,

    -- Unified trace & 7 business correlation dimensions (linked with ClickHouse via X-Hai-Trace-Id)
    hai_trace_id               varchar(128) NOT NULL,
    trace_id                   varchar(64),
    request_id                 varchar(128),
    session_id                 varchar(128),
    turn_id                    varchar(128),
    run_id                     varchar(128),
    parent_run_id              varchar(128),
    item_id                    varchar(128),
    operation                  varchar(128),
    priority_lane              varchar(8)
                                   CHECK (priority_lane IS NULL OR priority_lane IN ('P0', 'P1', 'P2')),

    -- Authorization scope snapshot (authorize-before-filter)
    caller_own_paths           varchar(512),
    asset_own_paths            varchar(512),
    scope_status               varchar(16) NOT NULL DEFAULT 'unknown'
                                   CHECK (scope_status IN ('resolved', 'unknown')),
    app_id                     varchar(128),
    caller_owner_id            varchar(128),
    api_key_id                 varchar(128),
    asset_id                   varchar(128),
    asset_version              varchar(128),

    -- Model & protocol identity (snake_case enum, Hub logical asset/version only)
    selected_member_id         varchar(128),
    model                      varchar(256),
    upstream_model             varchar(256),
    runtime_endpoint           varchar(1024),
    upstream_endpoint          varchar(1024),
    inbound_protocol           varchar(64)
                                   CHECK (inbound_protocol IS NULL OR inbound_protocol IN ('openai_chat_completions', 'openai_responses', 'anthropic_messages')),
    upstream_protocol          varchar(64)
                                   CHECK (upstream_protocol IS NULL OR upstream_protocol IN ('openai_chat_completions', 'openai_responses', 'anthropic_messages')),
    has_format_conversion      boolean NOT NULL DEFAULT false,
    is_streaming               boolean NOT NULL,
    execution_mode             varchar(16) NOT NULL DEFAULT 'sync'
                                   CHECK (execution_mode IN ('sync', 'async')),
    route_name                 varchar(256),

    -- Outcome & failure attribution (orthogonal client_committed / protocol_complete / outcome)
    outcome                    varchar(16) NOT NULL
                                   CHECK (outcome IN ('success', 'rejected', 'error', 'cancelled', 'incomplete', 'truncated', 'blocked', 'failed')),
    status_code                smallint CHECK (status_code BETWEEN 100 AND 599),
    failure_stage              varchar(64),
    intercept_layer            varchar(32)
                                   CHECK (intercept_layer IS NULL OR intercept_layer IN ('spacegate_edge', 'hub', 'gateway', 'provider', 'unknown')),
    error_code                 varchar(128),
    provider_called            boolean NOT NULL,
    provider_response_received boolean NOT NULL,
    client_committed           boolean NOT NULL,
    response_complete          boolean NOT NULL,
    protocol_complete          boolean,
    output_blocked             boolean NOT NULL DEFAULT false,
    unknown_outcome_retried    boolean NOT NULL DEFAULT false,

    -- Usage accounting & O(1) heuristic estimation (never mix estimated into authoritative billing)
    usage_state                varchar(16) NOT NULL
                                   CHECK (usage_state IN ('known', 'partial', 'unknown', 'not_applicable')),
    usage_source               varchar(16) NOT NULL DEFAULT 'unknown'
                                   CHECK (usage_source IN ('upstream', 'estimated', 'unknown', 'not_applicable')),
    prompt_tokens              bigint CHECK (prompt_tokens >= 0),
    completion_tokens          bigint CHECK (completion_tokens >= 0),
    total_tokens               bigint CHECK (total_tokens >= 0),
    cache_read_tokens          bigint CHECK (cache_read_tokens >= 0),
    cache_write_tokens         bigint CHECK (cache_write_tokens >= 0),
    reasoning_tokens           bigint CHECK (reasoning_tokens >= 0),
    queue_wait_ms              bigint CHECK (queue_wait_ms >= 0),
    cold_start_wait_ms         bigint CHECK (cold_start_wait_ms >= 0),
    first_byte_ms              bigint CHECK (first_byte_ms >= 0),
    duration_ms                bigint CHECK (duration_ms >= 0),
    attempt_count              integer CHECK (attempt_count >= 0),
    retry_count                integer CHECK (retry_count >= 0),
    has_fallback               boolean,

    started_at                 timestamptz NOT NULL,
    completed_at               timestamptz NOT NULL,
    expires_at                 timestamptz NOT NULL,
    ingested_at                timestamptz NOT NULL DEFAULT now(),

    CHECK (scope_status <> 'resolved' OR NULLIF(caller_own_paths, '') IS NOT NULL),
    CHECK (NOT provider_response_received OR provider_called),
    CHECK (completed_at >= started_at)
);

CREATE INDEX ix_audit_time       ON audit.llm_request_audits (started_at DESC, audit_id DESC);
CREATE INDEX ix_audit_hai_trace  ON audit.llm_request_audits (hai_trace_id, started_at DESC);
CREATE INDEX ix_audit_session    ON audit.llm_request_audits (session_id, started_at DESC) WHERE session_id IS NOT NULL;
CREATE INDEX ix_audit_scope      ON audit.llm_request_audits (caller_own_paths varchar_pattern_ops, started_at DESC, audit_id DESC);
CREATE INDEX ix_audit_app        ON audit.llm_request_audits (app_id, started_at DESC, audit_id DESC);
CREATE INDEX ix_audit_asset      ON audit.llm_request_audits (asset_id, started_at DESC, audit_id DESC);
CREATE INDEX ix_audit_request    ON audit.llm_request_audits (request_id, started_at DESC) WHERE request_id IS NOT NULL;
CREATE INDEX ix_audit_expiry     ON audit.llm_request_audits (expires_at);

-- 2. Routing & multi-member attempt snapshot thin table
CREATE TABLE audit.llm_request_routing_snapshots (
    audit_id                   uuid PRIMARY KEY
                                   REFERENCES audit.llm_request_audits(audit_id) ON DELETE CASCADE,
    asset_id                   varchar(128) NOT NULL,
    asset_version              varchar(128) NOT NULL,
    routing_strategy           varchar(64) NOT NULL,
    selected_member_id         varchar(128),
    selected_provider          varchar(64),
    selected_endpoint          varchar(1024),
    has_format_conversion      boolean NOT NULL DEFAULT false,
    attempts                   jsonb NOT NULL DEFAULT '[]'::jsonb
                                   CHECK (jsonb_typeof(attempts) = 'array')
);

-- 3. Four-direction redacted headers & external S3/OBS body ref thin table
CREATE TABLE audit.llm_request_audit_http (
    audit_id                   uuid PRIMARY KEY
                                   REFERENCES audit.llm_request_audits(audit_id) ON DELETE CASCADE,
    body_storage_backend       varchar(32) NOT NULL DEFAULT 's3_object'
                                   CHECK (body_storage_backend IN ('s3_object', 'dedicated_audit_pg')),
    body_expires_at            timestamptz,
    client_request_headers     jsonb,
    client_response_headers    jsonb,
    provider_request_headers   jsonb,
    provider_response_headers  jsonb,

    client_request_capture_state    varchar(16) NOT NULL DEFAULT 'omitted' CHECK (client_request_capture_state IN ('complete', 'partial', 'omitted')),
    client_request_capture_reason   varchar(48),
    client_request_payload_state    varchar(16) NOT NULL DEFAULT 'omitted' CHECK (client_request_payload_state IN ('available', 'omitted', 'expired')),
    client_request_content_type     varchar(255),
    client_request_observed_bytes   bigint NOT NULL DEFAULT 0 CHECK (client_request_observed_bytes >= 0),
    client_request_captured_bytes   bigint NOT NULL DEFAULT 0 CHECK (client_request_captured_bytes >= 0),
    client_request_length_complete  boolean NOT NULL DEFAULT false,
    client_request_payload_bytes    bigint NOT NULL DEFAULT 0 CHECK (client_request_payload_bytes >= 0),
    client_request_gzip_bytes       bigint NOT NULL DEFAULT 0 CHECK (client_request_gzip_bytes >= 0),
    client_request_payload_sha256   char(64),
    client_request_redacted         boolean NOT NULL DEFAULT false,
    client_request_body_ref         varchar(512),

    client_response_capture_state   varchar(16) NOT NULL DEFAULT 'omitted' CHECK (client_response_capture_state IN ('complete', 'partial', 'omitted')),
    client_response_capture_reason  varchar(48),
    client_response_payload_state   varchar(16) NOT NULL DEFAULT 'omitted' CHECK (client_response_payload_state IN ('available', 'omitted', 'expired')),
    client_response_content_type    varchar(255),
    client_response_observed_bytes  bigint NOT NULL DEFAULT 0 CHECK (client_response_observed_bytes >= 0),
    client_response_captured_bytes  bigint NOT NULL DEFAULT 0 CHECK (client_response_captured_bytes >= 0),
    client_response_length_complete boolean NOT NULL DEFAULT false,
    client_response_payload_bytes   bigint NOT NULL DEFAULT 0 CHECK (client_response_payload_bytes >= 0),
    client_response_gzip_bytes      bigint NOT NULL DEFAULT 0 CHECK (client_response_gzip_bytes >= 0),
    client_response_payload_sha256  char(64),
    client_response_redacted        boolean NOT NULL DEFAULT false,
    client_response_body_ref        varchar(512),

    provider_request_capture_state   varchar(16) NOT NULL DEFAULT 'omitted' CHECK (provider_request_capture_state IN ('complete', 'partial', 'omitted')),
    provider_request_capture_reason  varchar(48) DEFAULT 'disabled',
    provider_request_payload_state   varchar(16) NOT NULL DEFAULT 'omitted' CHECK (provider_request_payload_state IN ('available', 'omitted', 'expired')),
    provider_request_content_type    varchar(255),
    provider_request_observed_bytes  bigint NOT NULL DEFAULT 0 CHECK (provider_request_observed_bytes >= 0),
    provider_request_captured_bytes  bigint NOT NULL DEFAULT 0 CHECK (provider_request_captured_bytes >= 0),
    provider_request_length_complete boolean NOT NULL DEFAULT false,
    provider_request_payload_bytes   bigint NOT NULL DEFAULT 0 CHECK (provider_request_payload_bytes >= 0),
    provider_request_gzip_bytes      bigint NOT NULL DEFAULT 0 CHECK (provider_request_gzip_bytes >= 0),
    provider_request_payload_sha256  char(64),
    provider_request_redacted        boolean NOT NULL DEFAULT false,
    provider_request_body_ref        varchar(512),

    provider_response_capture_state   varchar(16) NOT NULL DEFAULT 'omitted' CHECK (provider_response_capture_state IN ('complete', 'partial', 'omitted')),
    provider_response_capture_reason  varchar(48) DEFAULT 'disabled',
    provider_response_payload_state   varchar(16) NOT NULL DEFAULT 'omitted' CHECK (provider_response_payload_state IN ('available', 'omitted', 'expired')),
    provider_response_content_type    varchar(255),
    provider_response_observed_bytes  bigint NOT NULL DEFAULT 0 CHECK (provider_response_observed_bytes >= 0),
    provider_response_captured_bytes  bigint NOT NULL DEFAULT 0 CHECK (provider_response_captured_bytes >= 0),
    provider_response_length_complete boolean NOT NULL DEFAULT false,
    provider_response_payload_bytes   bigint NOT NULL DEFAULT 0 CHECK (provider_response_payload_bytes >= 0),
    provider_response_gzip_bytes      bigint NOT NULL DEFAULT 0 CHECK (provider_response_gzip_bytes >= 0),
    provider_response_payload_sha256  char(64),
    provider_response_redacted        boolean NOT NULL DEFAULT false,
    provider_response_body_ref        varchar(512),

    CHECK ((client_request_payload_state = 'available') = (client_request_body_ref IS NOT NULL)),
    CHECK ((client_response_payload_state = 'available') = (client_response_body_ref IS NOT NULL)),
    CHECK ((provider_request_payload_state = 'available') = (provider_request_body_ref IS NOT NULL)),
    CHECK ((provider_response_payload_state = 'available') = (provider_response_body_ref IS NOT NULL))
);
