VIDEO_SCHEMA = """
CREATE TABLE IF NOT EXISTS video_projects (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '未命名视频项目',
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','archived')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS video_shots (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL DEFAULT 1,
    prompt TEXT NOT NULL CHECK(length(prompt) BETWEEN 1 AND 8000),
    mode TEXT NOT NULL CHECK(mode IN ('text-to-video','image-to-video')),
    profile_id TEXT,
    model_name TEXT NOT NULL DEFAULT '',
    duration_seconds REAL NOT NULL DEFAULT 5 CHECK(duration_seconds > 0 AND duration_seconds <= 60),
    resolution TEXT NOT NULL DEFAULT '1280x720',
    aspect_ratio TEXT NOT NULL DEFAULT '16:9',
    reference_asset_id TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','queued','preparing','generating','post_processing','ready','failed','cancelled','uncertain')),
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_video_shots_project ON video_shots(project_id, sequence);
CREATE TABLE IF NOT EXISTS video_generation_jobs (
    id TEXT PRIMARY KEY,
    shot_id TEXT NOT NULL REFERENCES video_shots(id) ON DELETE CASCADE,
    request_hash TEXT NOT NULL,
    provider_name TEXT NOT NULL,
    provider_job_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('queued','preparing','generating','post_processing','ready','failed','cancelled','uncertain')),
    error TEXT NOT NULL DEFAULT '',
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    completed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_video_jobs_request ON video_generation_jobs(request_hash);
CREATE INDEX IF NOT EXISTS idx_video_jobs_updated ON video_generation_jobs(updated_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS video_generation_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES video_generation_jobs(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS video_assets (
    id TEXT PRIMARY KEY,
    shot_id TEXT NOT NULL REFERENCES video_shots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('video','poster')),
    stored_path TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_seconds REAL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_video_assets_shot ON video_assets(shot_id, kind);
"""
