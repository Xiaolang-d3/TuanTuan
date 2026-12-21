"""Fresh workspaces contain only current business tables."""
from .library_schema import LIBRARY_CORE_SCHEMA
from ..extensions.schema import EXTENSION_SCHEMA
from ..jobs.schema import JOB_SCHEMA
from ..presentations.schema import PRESENTATION_SCHEMA
from .document_schema import VERSION_SCHEMA, AUTHORED_DOCUMENT_SCHEMA

MODEL_CATALOG_SCHEMA = """
CREATE TABLE IF NOT EXISTS model_catalog_entries (
    connection_id TEXT NOT NULL REFERENCES model_connections(id) ON DELETE CASCADE,
    connection_revision INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    discovered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (connection_id, connection_revision, model_id)
);
"""

CURRENT_SCHEMA = """
CREATE TABLE IF NOT EXISTS chat_image_proposals (
    request_id TEXT PRIMARY KEY NOT NULL,
    user_message_id INTEGER NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
    assistant_message_id INTEGER UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
    prompt TEXT NOT NULL CHECK(length(prompt) BETWEEN 1 AND 8000)
);
CREATE TABLE IF NOT EXISTS chat_image_operations (
    id TEXT PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'started' CHECK(status IN ('started','done')),
    selection_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chat_image_assets (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES chat_image_operations(id) ON DELETE CASCADE,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
    provider_item_id TEXT NOT NULL,
    stored_path TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    UNIQUE(operation_id, provider_item_id)
);
CREATE TABLE IF NOT EXISTS image_studio_tasks (
    id TEXT PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    request_hash TEXT NOT NULL,
    prompt TEXT NOT NULL,
    profile_id TEXT,
    model_name TEXT NOT NULL DEFAULT '',
    size TEXT NOT NULL DEFAULT 'auto',
    status TEXT NOT NULL CHECK(status IN ('running','done','failed','uncertain')),
    error TEXT NOT NULL DEFAULT '',
    source_asset_id TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_studio_tasks_created ON image_studio_tasks(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_studio_tasks_conversation ON image_studio_tasks(conversation_id);
CREATE TABLE IF NOT EXISTS image_studio_deleted_requests (id TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS studio_task_deleted AFTER DELETE ON image_studio_tasks
BEGIN
    INSERT OR IGNORE INTO image_studio_deleted_requests(id) VALUES (OLD.id);
END;
CREATE TABLE IF NOT EXISTS image_studio_works (
    id TEXT PRIMARY KEY,
    asset_id TEXT NOT NULL UNIQUE,
    source_id INTEGER NOT NULL UNIQUE REFERENCES library_sources(id) ON DELETE CASCADE,
    asset_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
);
CREATE TABLE IF NOT EXISTS video_studio_tasks (
    id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('text_to_video','image_to_video')),
    prompt TEXT NOT NULL,
    negative_prompt TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed','uncertain','cancelled')),
    progress INTEGER NOT NULL DEFAULT 0,
    elapsed_sec INTEGER NOT NULL DEFAULT 0,
    duration_sec INTEGER NOT NULL DEFAULT 5,
    aspect_ratio TEXT NOT NULL DEFAULT '16:9',
    resolution TEXT NOT NULL DEFAULT '720p',
    with_audio INTEGER NOT NULL DEFAULT 0,
    motion_level TEXT,
    seed TEXT NOT NULL DEFAULT '',
    profile_id TEXT NOT NULL,
    model_name TEXT NOT NULL DEFAULT '',
    service_name TEXT NOT NULL DEFAULT '',
    first_frame_json TEXT,
    last_frame_json TEXT,
    parent_task_id TEXT,
    upstream_protocol TEXT NOT NULL DEFAULT '',
    upstream_job_id TEXT NOT NULL DEFAULT '',
    video_path TEXT NOT NULL DEFAULT '',
    video_mime TEXT NOT NULL DEFAULT 'video/mp4',
    video_sha256 TEXT NOT NULL DEFAULT '',
    video_size_bytes INTEGER NOT NULL DEFAULT 0,
    thumbnail_path TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_video_studio_tasks_created ON video_studio_tasks(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_video_studio_tasks_status ON video_studio_tasks(status);
CREATE TABLE IF NOT EXISTS video_studio_deleted_requests (id TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS video_studio_task_deleted AFTER DELETE ON video_studio_tasks
BEGIN
    INSERT OR IGNORE INTO video_studio_deleted_requests(id) VALUES (OLD.id);
END;
CREATE TABLE IF NOT EXISTS video_studio_works (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL UNIQUE,
    source_id INTEGER NOT NULL UNIQUE REFERENCES library_sources(id) ON DELETE CASCADE,
    metadata_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
);
CREATE TABLE IF NOT EXISTS conversations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL DEFAULT '新对话',
                status TEXT NOT NULL DEFAULT 'active',
                summary TEXT NOT NULL DEFAULT '',
                context_cutoff_message_id INTEGER NOT NULL DEFAULT 0,
                model_profile_id TEXT,
                kernel TEXT NOT NULL DEFAULT 'tuantuan',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS conversation_context_seeds (
                conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
                source_conversation_id INTEGER NOT NULL,
                content TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS conversation_tasks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id INTEGER NOT NULL,
                title TEXT NOT NULL DEFAULT '当前任务',
                status TEXT NOT NULL DEFAULT 'active',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                completed_at TEXT,
                FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
            );

CREATE TABLE IF NOT EXISTS chat_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id INTEGER NOT NULL,
                task_id INTEGER,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                payload_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
                FOREIGN KEY (task_id) REFERENCES conversation_tasks(id) ON DELETE SET NULL
            );

CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY,
                conversation_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                object_key TEXT NOT NULL UNIQUE,
                original_filename TEXT NOT NULL,
                content_type TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                parse_status TEXT NOT NULL DEFAULT 'pending',
                parsed_text TEXT NOT NULL DEFAULT '',
                redacted_text TEXT NOT NULL DEFAULT '',
                metadata_json TEXT NOT NULL DEFAULT '{}',
                vision_status TEXT NOT NULL DEFAULT 'not_requested',
                vision_consent_at TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
            );

CREATE TABLE IF NOT EXISTS knowledge_chunks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_type TEXT NOT NULL,
                source_id TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                content TEXT NOT NULL,
                metadata_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS agent_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                display_name TEXT NOT NULL DEFAULT '团团',
                persona_role TEXT NOT NULL DEFAULT '理性、坦诚、尊重用户决定，并基于用户资料协助分析与创作的本地 AI 伙伴',
                response_style TEXT NOT NULL DEFAULT 'concise',
                custom_instructions TEXT NOT NULL DEFAULT '',
                library_memory_enabled INTEGER NOT NULL DEFAULT 1,
                conversation_memory_enabled INTEGER NOT NULL DEFAULT 1,
                knowledge_memory_enabled INTEGER NOT NULL DEFAULT 1,
                summary_enabled INTEGER NOT NULL DEFAULT 1,
                context_message_limit INTEGER NOT NULL DEFAULT 12,
                model_name TEXT NOT NULL DEFAULT '',
                model_base_url TEXT NOT NULL DEFAULT '',
                model_protocol TEXT NOT NULL DEFAULT 'auto',
                model_api_key TEXT NOT NULL DEFAULT '',
                user_memory_enabled INTEGER NOT NULL DEFAULT 1,
                connection_id TEXT NOT NULL DEFAULT '',
                config_revision INTEGER NOT NULL DEFAULT 0,
                last_save_request_id TEXT NOT NULL DEFAULT '',
                model_secret_ref TEXT NOT NULL DEFAULT '',
                model_config_initialized INTEGER NOT NULL DEFAULT 0,
                default_model_profile_id TEXT NOT NULL DEFAULT '',
                default_kernel TEXT NOT NULL DEFAULT 'tuantuan',
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS model_settings_requests (
                request_id TEXT PRIMARY KEY,
                payload_fingerprint TEXT NOT NULL,
                saved_revision INTEGER NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS model_service_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_kind TEXT NOT NULL,
                status TEXT NOT NULL,
                error_code TEXT NOT NULL DEFAULT '',
                error_message TEXT NOT NULL DEFAULT '',
                latency_ms INTEGER NOT NULL DEFAULT 0,
                total_tokens INTEGER NOT NULL DEFAULT 0,
                model_name TEXT NOT NULL DEFAULT '',
                base_url TEXT NOT NULL DEFAULT '',
                protocol TEXT NOT NULL DEFAULT 'openai',
                response_id TEXT NOT NULL DEFAULT '',
                run_id TEXT NOT NULL DEFAULT '',
                call_id TEXT NOT NULL DEFAULT '',
                profile_id TEXT NOT NULL DEFAULT '',
                connection_id TEXT NOT NULL DEFAULT '',
                connection_revision INTEGER NOT NULL DEFAULT 0,
                profile_revision INTEGER NOT NULL DEFAULT 0,
                stage TEXT NOT NULL DEFAULT '',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                selection_reason TEXT NOT NULL DEFAULT '',
                cost_usd REAL,
                backend TEXT NOT NULL DEFAULT '',
                fallback_from_profile_id TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS model_connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    effective_base_url TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'auto',
    detected_protocol TEXT,
    secret_ref TEXT NOT NULL DEFAULT 'none',
    data_boundary TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS model_profiles (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES model_connections(id),
    model_name TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1,
    parameters_json TEXT NOT NULL DEFAULT '{}',
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    context_limit INTEGER,
    price_per_million_input REAL,
    price_per_million_output REAL,
    reasoning_effort TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS model_connection_versions (
    connection_id TEXT NOT NULL REFERENCES model_connections(id),
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (connection_id, revision)
);

CREATE TABLE IF NOT EXISTS model_profile_versions (
    profile_id TEXT NOT NULL REFERENCES model_profiles(id),
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (profile_id, revision)
);

CREATE TABLE IF NOT EXISTS model_credential_aliases (
    reference TEXT PRIMARY KEY,
    secret_ref TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_routing_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL DEFAULT 1,
    payload_json TEXT NOT NULL DEFAULT '{}'
);

-- v29: LiteLLM router fallbacks (one policy per workspace) and per-profile
-- capability overrides that win over live probes and LiteLLM model data.
CREATE TABLE IF NOT EXISTS model_fallback_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    fallback_profile_ids_json TEXT NOT NULL DEFAULT '[]',
    context_window_profile_ids_json TEXT NOT NULL DEFAULT '[]',
    content_policy_profile_ids_json TEXT NOT NULL DEFAULT '[]',
    retry_policy_json TEXT NOT NULL DEFAULT '{}',
    allowed_fails INTEGER NOT NULL DEFAULT 3,
    cooldown_seconds INTEGER NOT NULL DEFAULT 60,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- source = 'user' (manual override) or 'probe' (last live probe result).
CREATE TABLE IF NOT EXISTS model_capability_records (
    profile_id TEXT NOT NULL REFERENCES model_profiles(id),
    capability TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('user', 'probe')),
    status TEXT NOT NULL CHECK (status IN ('supported', 'unsupported')),
    detail TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (profile_id, capability, source)
);

CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );


CREATE TABLE IF NOT EXISTS agent_run_snapshots (
    conversation_id INTEGER PRIMARY KEY,
    snapshot_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);



CREATE TABLE IF NOT EXISTS agent_execution_runs (
    run_id TEXT PRIMARY KEY,
    conversation_id INTEGER,
    task_id INTEGER,
    user_message_id INTEGER,
    assistant_message_id INTEGER,
    parent_run_id TEXT,
    resumed_by_run_id TEXT,
    user_content TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    kernel TEXT NOT NULL DEFAULT 'tuantuan',
    route_kind TEXT NOT NULL DEFAULT '',
    round_number INTEGER NOT NULL DEFAULT 0,
    checkpoint_json TEXT NOT NULL DEFAULT '',
    model_selection_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT NOT NULL DEFAULT '',
    stop_reason TEXT NOT NULL DEFAULT '',
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    started_at TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
    FOREIGN KEY (task_id) REFERENCES conversation_tasks(id) ON DELETE SET NULL,
    FOREIGN KEY (user_message_id) REFERENCES chat_messages(id) ON DELETE SET NULL,
    FOREIGN KEY (assistant_message_id) REFERENCES chat_messages(id) ON DELETE SET NULL,
    FOREIGN KEY (parent_run_id) REFERENCES agent_execution_runs(run_id) ON DELETE SET NULL,
    FOREIGN KEY (resumed_by_run_id) REFERENCES agent_execution_runs(run_id) ON DELETE SET NULL,
    CHECK (status IN (
        'queued', 'running', 'waiting_user', 'completed',
        'failed', 'cancelled', 'interrupted'
    ))
);

CREATE TABLE IF NOT EXISTS agent_tool_executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments_json TEXT NOT NULL DEFAULT '{}',
    risk TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    result_json TEXT NOT NULL DEFAULT '',
    attempt_count INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT,
    FOREIGN KEY (run_id) REFERENCES agent_execution_runs(run_id) ON DELETE CASCADE,
    UNIQUE(run_id, fingerprint),
    CHECK (status IN (
        'running', 'done', 'failed', 'waiting_approval', 'blocked', 'interrupted'
    ))
);

CREATE TABLE IF NOT EXISTS agent_run_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    risk TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    started_at TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (run_id) REFERENCES agent_execution_runs(run_id) ON DELETE CASCADE,
    UNIQUE(run_id, step_id),
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'blocked'))
);

CREATE INDEX IF NOT EXISTS idx_agent_execution_runs_conversation
ON agent_execution_runs(conversation_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_execution_runs_status
ON agent_execution_runs(status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_tool_executions_run
ON agent_tool_executions(run_id, status, id);

CREATE INDEX IF NOT EXISTS idx_agent_run_steps_run
ON agent_run_steps(run_id, position, id);



CREATE TABLE IF NOT EXISTS agent_tool_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    round INTEGER NOT NULL,
    tool_call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    status TEXT NOT NULL,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    error_code TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_tool_call_id
    ON agent_tool_calls(tool_call_id);
CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_conversation_id
    ON agent_tool_calls(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_created_at
    ON agent_tool_calls(created_at);



CREATE TABLE IF NOT EXISTS library_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_kind TEXT NOT NULL DEFAULT 'upload',
    title TEXT NOT NULL,
    original_filename TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'text/plain',
    source_uri TEXT NOT NULL DEFAULT '',
    stored_path TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    redacted_content TEXT NOT NULL DEFAULT '',
    privacy_mode TEXT NOT NULL DEFAULT 'redacted',
    enabled INTEGER NOT NULL DEFAULT 1,
    parse_status TEXT NOT NULL DEFAULT 'ready',
    content_hash TEXT NOT NULL,
    character_count INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (source_kind IN ('upload', 'paste', 'legacy')),
    CHECK (privacy_mode IN ('redacted', 'original')),
    CHECK (parse_status IN ('pending', 'ready', 'failed'))
);
CREATE INDEX IF NOT EXISTS idx_library_sources_enabled_updated
    ON library_sources(enabled, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_library_sources_content_hash
    ON library_sources(content_hash);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT NOT NULL PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    default_model_profile_id TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z'),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z')
);
CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updated_at DESC, id DESC);

-- Polymorphic links never own the underlying source. Only the project cascades.
CREATE TABLE IF NOT EXISTS project_items (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('chat', 'image', 'document', 'presentation', 'library', 'image_work', 'final_work')),
    source_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z'),
    PRIMARY KEY (project_id, kind, source_id)
);

-- Keep the scope marker on project deletion so the conversation never falls back to global retrieval.
CREATE TABLE IF NOT EXISTS conversation_project_scopes (
    conversation_id INTEGER NOT NULL PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS conversation_project_sources (
    conversation_id INTEGER NOT NULL REFERENCES conversation_project_scopes(conversation_id) ON DELETE CASCADE,
    source_id INTEGER NOT NULL REFERENCES library_sources(id) ON DELETE CASCADE,
    PRIMARY KEY (conversation_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_conversation ON chat_messages(conversation_id, id);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_conversation ON conversation_tasks(conversation_id, status);
CREATE INDEX IF NOT EXISTS idx_knowledge_source ON knowledge_chunks(source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_attachments_conversation ON attachments(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_model_service_events_created_at ON model_service_events(created_at DESC);

CREATE TABLE IF NOT EXISTS memory_summaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference')),
    summary TEXT NOT NULL,
    source_conversation_id INTEGER,
    embedding_json TEXT NOT NULL DEFAULT '[]',
    embedding_backend TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_memory_summaries_kind ON memory_summaries(kind);

CREATE TABLE IF NOT EXISTS memory_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 0,
    rule TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Keep the copied payload and its metadata in one transaction, without a
-- source foreign key: deleting the original does not delete the archive.
CREATE TABLE IF NOT EXISTS final_works (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('document', 'presentation')),
    source_id TEXT NOT NULL,
    source_version INTEGER NOT NULL CHECK(source_version > 0),
    filename TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL CHECK(size >= 0),
    payload BLOB NOT NULL CHECK(typeof(payload) = 'blob' AND length(payload) = size),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(kind, source_id, source_version)
);

CREATE TABLE IF NOT EXISTS work_item_states (
    work_key TEXT PRIMARY KEY NOT NULL,
    custom_title TEXT,
    starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
    cover_key TEXT,
    trashed_at TEXT,
    purged_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_work_item_states_trashed ON work_item_states(trashed_at);
CREATE INDEX IF NOT EXISTS idx_work_item_states_starred ON work_item_states(starred);

CREATE TABLE IF NOT EXISTS memory_conversation_state (
    conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    last_extracted_message_id INTEGER NOT NULL,
    last_extraction_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_fts USING fts5(
    content,
    content='chat_messages',
    content_rowid='id',
    tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS chat_messages_fts_ai AFTER INSERT ON chat_messages BEGIN
    INSERT INTO chat_messages_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS chat_messages_fts_ad AFTER DELETE ON chat_messages BEGIN
    INSERT INTO chat_messages_fts(chat_messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
CREATE TRIGGER IF NOT EXISTS chat_messages_fts_au AFTER UPDATE OF content ON chat_messages BEGIN
    INSERT INTO chat_messages_fts(chat_messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
    INSERT INTO chat_messages_fts(rowid, content) VALUES (new.id, new.content);
END;

CREATE TABLE IF NOT EXISTS agent_run_events (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_agent_run_events_created ON agent_run_events(created_at);

""" + LIBRARY_CORE_SCHEMA + EXTENSION_SCHEMA + JOB_SCHEMA + PRESENTATION_SCHEMA + MODEL_CATALOG_SCHEMA + VERSION_SCHEMA + AUTHORED_DOCUMENT_SCHEMA

AUTH_SCHEMA = """

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    avatar_relpath TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS auth_login_attempts (
    throttle_key TEXT PRIMARY KEY,
    email_hash TEXT NOT NULL DEFAULT '',
    failure_count INTEGER NOT NULL DEFAULT 0,
    window_expires_at INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_auth_login_attempts_window ON auth_login_attempts(window_expires_at);
CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL DEFAULT 0,
    user_agent TEXT NOT NULL DEFAULT '',
    ip_hint TEXT NOT NULL DEFAULT '',
    persistent INTEGER NOT NULL DEFAULT 0,
    max_expires_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS auth_qq_identities (
    app_id TEXT NOT NULL,
    subject_hash TEXT NOT NULL,
    user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
    qq_only INTEGER NOT NULL CHECK (qq_only IN (0, 1)),
    PRIMARY KEY (app_id, subject_hash)
);
CREATE TABLE IF NOT EXISTS auth_qq_flows (
    key_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    app_id TEXT NOT NULL,
    session_hash TEXT,
    subject_hash TEXT,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_qq_flows_expiry ON auth_qq_flows(expires_at);

CREATE TABLE IF NOT EXISTS auth_email_otp_enrollments (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_email_otp_challenges (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('enable', 'login', 'reset_password', 'bind_email', 'security_verify')),
    email TEXT NOT NULL,
    nonce TEXT NOT NULL UNIQUE,
    code_mac TEXT NOT NULL,
    expires_at REAL NOT NULL,
    wrong_attempts INTEGER NOT NULL DEFAULT 0 CHECK (wrong_attempts BETWEEN 0 AND 5),
    delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
    PRIMARY KEY (user_id, purpose)
);
CREATE INDEX IF NOT EXISTS idx_auth_email_otp_challenges_expiry ON auth_email_otp_challenges(expires_at);
CREATE TABLE IF NOT EXISTS auth_email_otp_registrations (
    email TEXT PRIMARY KEY,
    nonce TEXT NOT NULL UNIQUE,
    code_mac TEXT NOT NULL,
    expires_at REAL NOT NULL,
    wrong_attempts INTEGER NOT NULL DEFAULT 0 CHECK (wrong_attempts BETWEEN 0 AND 5),
    delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_auth_email_otp_registrations_expiry ON auth_email_otp_registrations(expires_at);
CREATE TABLE IF NOT EXISTS auth_email_otp_ip_requests (
    ip_hash TEXT NOT NULL,
    requested_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_email_otp_ip_requests_ip_time ON auth_email_otp_ip_requests(ip_hash, requested_at);
CREATE INDEX IF NOT EXISTS idx_auth_email_otp_ip_requests_time ON auth_email_otp_ip_requests(requested_at);
CREATE TABLE IF NOT EXISTS auth_email_otp_sends (
    email_hash TEXT NOT NULL,
    reserved_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_email_otp_sends_email_time ON auth_email_otp_sends(email_hash, reserved_at);
CREATE INDEX IF NOT EXISTS idx_auth_email_otp_sends_time ON auth_email_otp_sends(reserved_at);

CREATE TABLE IF NOT EXISTS auth_password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_by INTEGER,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_password_reset_tokens_user ON auth_password_reset_tokens(user_id);

CREATE TABLE IF NOT EXISTS auth_register_attempts (
    ip_hash TEXT NOT NULL,
    attempted_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_register_attempts_ip_time ON auth_register_attempts(ip_hash, attempted_at);

CREATE TABLE IF NOT EXISTS auth_invite_codes (
    code_hash TEXT PRIMARY KEY,
    code_preview TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    max_uses INTEGER NOT NULL DEFAULT 1,
    used_count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    created_by INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at INTEGER
);

"""
