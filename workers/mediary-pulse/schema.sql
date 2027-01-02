-- Mediary Pulse (Opt-in Anonymous Diagnostics & Activation Funnel)
-- Hard rule: NEVER store client IPs, User-Agents, CF-Ray IDs, free-text JSON, or media metadata.

CREATE TABLE daily_pulses (
  install_id TEXT NOT NULL CHECK (
    length(install_id) = 36
    AND install_id != '00000000-0000-4000-8000-000000000000'
    AND length(replace(install_id, '-', '')) = 32
    AND substr(install_id, 9, 1) = '-'
    AND substr(install_id, 14, 2) = '-4'
    AND substr(install_id, 19, 1) = '-'
    AND substr(install_id, 20, 1) IN ('8', '9', 'a', 'b')
    AND substr(install_id, 24, 1) = '-'
    AND NOT (replace(install_id, '-', '') GLOB '*[^0-9a-f]*')
  ),
  day TEXT NOT NULL CHECK (
    length(day) = 10
    AND day GLOB '20[0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  app_version TEXT NOT NULL CHECK (length(app_version) BETWEEN 1 AND 32),
  platform TEXT NOT NULL CHECK (
    platform IN ('macos', 'windows', 'docker-pg', 'docker-sqlite', 'linux-other')
  ),
  arch TEXT NOT NULL CHECK (arch IN ('arm64', 'x64', 'other')),
  drive_count INTEGER NOT NULL CHECK (drive_count BETWEEN 0 AND 10),
  has_search_connector INTEGER NOT NULL CHECK (has_search_connector IN (0, 1)),
  has_llm_configured INTEGER NOT NULL CHECK (has_llm_configured IN (0, 1)),
  has_subtitle_key INTEGER NOT NULL CHECK (has_subtitle_key IN (0, 1)),
  library_titles_bucket TEXT NOT NULL CHECK (
    library_titles_bucket IN ('0', '1-5', '6-20', '21-100', '100+')
  ),
  tracked_seasons_bucket TEXT NOT NULL CHECK (
    tracked_seasons_bucket IN ('0', '1-5', '6-20', '20+')
  ),
  virtual_emby_enabled INTEGER NOT NULL CHECK (virtual_emby_enabled IN (0, 1)),
  remote_access_mode TEXT NOT NULL CHECK (
    remote_access_mode IN ('none', 'tailscale', 'opentunnel', 'custom_proxy')
  ),
  lan_auth_enabled INTEGER NOT NULL CHECK (lan_auth_enabled IN (0, 1)),
  sync_role TEXT NOT NULL CHECK (sync_role IN ('standalone', 'host', 'viewer')),
  playback_succeeded_24h INTEGER NOT NULL CHECK (playback_succeeded_24h IN (0, 1)),
  acquisition_succeeded_24h INTEGER NOT NULL CHECK (acquisition_succeeded_24h IN (0, 1)),
  flush_count INTEGER NOT NULL DEFAULT 1 CHECK (flush_count >= 1),
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (install_id, day)
);

-- Supports 7d / 30d window scans (DAU series, funnel conversion, version/platform distribution) and 90-day retention prune.
CREATE INDEX idx_daily_pulses_day ON daily_pulses(day, install_id);

-- Drive brand distribution table: primary key ordered as (day, install_id, provider) covers both
-- `WHERE day >= ?` popularity aggregation and same-day `WHERE day = ? AND install_id = ?` replacement.
CREATE TABLE daily_pulse_drives (
  day TEXT NOT NULL CHECK (length(day) = 10 AND day GLOB '20[0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  install_id TEXT NOT NULL CHECK (length(install_id) = 36),
  provider TEXT NOT NULL CHECK (
    provider IN ('guangya', 'pan115', 'pan123', 'pikpak', 'quark', 'tianyi', 'uc')
  ),
  PRIMARY KEY (day, install_id, provider)
);

-- Sanitized error code aggregation table: idempotently stores per-instance daily cumulative counts.
-- Enables both total count SUM(count) and blast radius COUNT(DISTINCT install_id).
CREATE TABLE daily_error_counts (
  day TEXT NOT NULL CHECK (length(day) = 10 AND day GLOB '20[0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  subsystem TEXT NOT NULL CHECK (
    subsystem IN (
      'drive_auth', 'drive_transfer', 'search_connector', 'llm_agent',
      'playback', 'virtual_emby', 'subtitle', 'tmdb_metadata',
      'sync', 'remote_access', 'updater', 'worker_queue'
    )
  ),
  code TEXT NOT NULL CHECK (
    code IN (
      'auth_expired', 'rate_limited', 'quota_exceeded', 'timeout',
      'network_unreachable', 'upstream_4xx', 'upstream_5xx', 'invalid_response',
      'not_found', 'permission_denied', 'conflict', 'config_invalid',
      'storage_frozen', 'internal_error'
    )
  ),
  install_id TEXT NOT NULL CHECK (length(install_id) = 36),
  count INTEGER NOT NULL CHECK (count BETWEEN 1 AND 10000),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, subsystem, code, install_id)
);
