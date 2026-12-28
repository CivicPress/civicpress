import * as fs from 'fs';
import * as path from 'path';
import yaml from 'yaml';
import { unwrapConfigValues } from './config-values.js';
import {
  Logger,
  LoggerOptions,
  setGlobalLoggerDefaults,
} from '../utils/logger.js';
import {
  RecordTypesConfig,
  DEFAULT_RECORD_TYPES,
  validateRecordTypeConfig,
  mergeRecordTypes,
} from './record-types.js';
import {
  RecordStatusesConfig,
  DEFAULT_RECORD_STATUSES,
  validateRecordStatusConfig,
  mergeRecordStatuses,
} from './record-statuses.js';
import {
  getInstanceContext,
  resolveInstanceContext,
  resetInstanceContext,
  setInstanceContext,
} from './instance-context.js';

export interface AnalyticsConfig {
  enabled?: boolean;
  inject_head?: string;
  inject_body_start?: string;
  inject_body_end?: string;
}

export interface OrgConfig {
  // Basic Organization Information
  name?: string;
  city?: string;
  state?: string;
  country?: string;
  timezone?: string;

  // Contact and Online Presence
  website?: string | null;
  repo_url?: string | null;
  email?: string | null;
  phone?: string | null;

  // Branding Assets
  logo?: string | null;
  favicon?: string | null;
  banner?: string | null;

  // Additional Branding Information
  description?: string | null;
  tagline?: string | null;
  mission?: string | null;

  // Demo Information
  about_intro?: string | null;

  // Social Media
  social?: {
    twitter?: string | null;
    facebook?: string | null;
    linkedin?: string | null;
    instagram?: string | null;
  };

  // Custom Branding Fields
  custom?: {
    primary_color?: string | null;
    secondary_color?: string | null;
    font_family?: string | null;
  };

  // Metadata
  version?: string;
  created?: string;
  updated?: string;
}

export interface DocumentNumberFormat {
  prefix: string;
  year_format: 'full' | 'short';
  separator: string;
  sequence_padding: number;
}

export interface DocumentNumberFormats {
  [recordType: string]: DocumentNumberFormat;
}

export interface CentralConfig {
  dataDir?: string;
  /**
   * Absolute path to `.system-data/` — the SQLite DB, the CIVICPRESS_SECRET,
   * storage credentials, realtime snapshots, and BroadcastBox data all live
   * here. Anchored to the PROJECT ROOT (the directory containing `.civicrc`),
   * NOT derived from `dataDir`, so it stays put wherever `dataDir` points.
   * Resolved once by CentralConfigManager; read everywhere via
   * `resolveSystemDataDir()`.
   */
  systemDataDir?: string;
  /**
   * Optional override for where `module.json` manifests are discovered.
   * Relative paths resolve against the project root. Unset means the standard
   * rule (a `modules/` beside the data root, else the installed-code location).
   */
  modulesDir?: string;
  // System configuration (from .civicrc)
  modules?: string[];
  record_types?: string[];
  record_types_config?: RecordTypesConfig;
  record_statuses_config?: RecordStatusesConfig;
  document_number_formats?: DocumentNumberFormats;
  default_role?: string;
  hooks?: {
    enabled?: boolean;
  };
  workflows?: {
    enabled?: boolean;
  };
  audit?: {
    enabled?: boolean;
  };
  database?: {
    type: 'sqlite' | 'postgres';
    sqlite?: {
      file: string;
    };
    postgres?: {
      url: string;
    };
  };
  // Auth configuration from .civicrc; consumed by AuthConfigManager which
  // narrows via its own `AuthConfig` schema, so loose-typed here.
  auth?: Record<string, unknown>;
  version?: string;
  created?: string;
}

/**
 * Where `.system-data/` lives for a given config.
 *
 * The one rule, applied everywhere: `.system-data` is anchored to the PROJECT
 * ROOT (the directory holding `.civicrc`), which CentralConfigManager resolves
 * into `config.systemDataDir`. This replaced seven copies of
 * `dirname(config.dataDir)` scattered across core/storage/realtime/broadcast-box
 * — a rule that only agreed with the config authority when `dataDir` happened
 * to be `<projectRoot>/data`, and split the DB from the secrets/storage on any
 * other layout.
 *
 * The fallback is reached ONLY by a config built directly (never through
 * CentralConfigManager, so it carries no `.civicrc` anchor) — chiefly some
 * unit tests. It reproduces the old `dirname(dataDir)` behavior so those
 * callers don't move. A RELATIVE `dataDir` resolves against the instance root
 * rather than `process.cwd()`, so even this fallback stops depending on the
 * directory the process was launched from.
 */
export function resolveSystemDataDir(config: {
  dataDir: string;
  systemDataDir?: string;
}): string {
  if (config.systemDataDir) return config.systemDataDir;
  const root = path.isAbsolute(config.dataDir)
    ? path.dirname(config.dataDir)
    : path.resolve(getInstanceContext().root, path.dirname(config.dataDir));
  return path.join(root, '.system-data');
}

/**
 * The project root for a config: the parent of its `.system-data/`. Used where
 * a service needs the root itself (e.g. locating `modules/`), so it derives
 * from the same single rule rather than re-stripping `dataDir`.
 */
export function resolveProjectRoot(config: {
  dataDir: string;
  systemDataDir?: string;
}): string {
  return path.dirname(resolveSystemDataDir(config));
}

/**
 * Central Configuration Manager
 *
 * Provides a single source of truth for CivicPress configuration.
 * Reads from .civicrc file in the project root.
 */
export class CentralConfigManager {
  private static config: CentralConfig | null = null;
  private static loggerOptions: LoggerOptions = {};
  private static logger: Logger = new Logger();

  static setLoggerOptions(options: LoggerOptions) {
    this.loggerOptions = options;
    this.logger = new Logger(options);
    // Publish the flags process-wide. Rebuilding only THIS class's logger left
    // every other `new Logger()` in the process — including the module-level
    // ones constructed during import, before any flag is parsed — unaware of
    // `--json`, so they printed human lines around the CLI's JSON payload and
    // stdout stopped being parseable. `loggerOptions` was stored here and never
    // read by anything, which is why the flags appeared to be wired up but had
    // no effect.
    setGlobalLoggerDefaults(options);
  }

  /**
   * Get the central configuration
   */
  static getConfig(): CentralConfig {
    if (this.config) {
      return this.config;
    }

    // CIVIC_DATA_DIR overrides ONLY the data directory (applied after the
    // merge below). It used to early-return a minimal {dataDir, sqlite}
    // config, which silently dropped the entire .civicrc — auth config,
    // a postgres/custom database block, everything — whenever the env var
    // was set. Now .civicrc is still loaded and merged; the env var just
    // wins for dataDir.
    const envDataDir = process.env.CIVIC_DATA_DIR;

    // Resolve the instance layout ONCE. `projectRoot` is the single anchor
    // every path below derives from; it is the directory holding `.civicrc`,
    // or — when there is none — the directory the walk-up started in. Before
    // this, five separate `configPath ? dirname(configPath) : process.cwd()`
    // expressions each re-derived it, so a process launched from a
    // subdirectory could land on a different root per path.
    //
    // Reading through getInstanceContext() (rather than resolving afresh) is
    // what lets a caller INSTALL a root instead of being found by a walk-up —
    // the hermetic test harness sets one explicitly, so tests no longer have to
    // chdir into a fixture directory to be discovered.
    const instance = getInstanceContext();
    const configPath = instance.configPath;
    const projectRoot = instance.root;
    const fallbackPath = configPath
      ? path.join(path.dirname(configPath), '.civicrc.default')
      : null;

    let mainConfig: CentralConfig = {};
    let fallbackConfig: CentralConfig = {};

    // Load main config
    if (configPath && fs.existsSync(configPath)) {
      try {
        const configContent = fs.readFileSync(configPath, 'utf8');
        mainConfig = yaml.parse(configContent) as CentralConfig;

        // Resolve relative paths against the one resolved root
        if (mainConfig.dataDir && !path.isAbsolute(mainConfig.dataDir)) {
          mainConfig.dataDir = path.resolve(projectRoot, mainConfig.dataDir);
        }
      } catch (error) {
        this.logger.warn(`Warning: Could not parse ${configPath}:`, error);
      }
    }

    // Load fallback config
    if (fallbackPath && fs.existsSync(fallbackPath)) {
      try {
        const fallbackContent = fs.readFileSync(fallbackPath, 'utf8');
        fallbackConfig = yaml.parse(fallbackContent) as CentralConfig;

        // Resolve relative paths for fallback config (same root — the
        // `.civicrc.default` sits beside the `.civicrc`)
        if (
          fallbackConfig.dataDir &&
          !path.isAbsolute(fallbackConfig.dataDir)
        ) {
          fallbackConfig.dataDir = path.resolve(
            projectRoot,
            fallbackConfig.dataDir
          );
        }
      } catch (error) {
        this.logger.warn(`Warning: Could not parse ${fallbackPath}:`, error);
      }
    }

    // Merge configs (fallback fills missing fields)
    const mergedConfig = { ...fallbackConfig, ...mainConfig };

    // CIVIC_DATA_DIR override: force the data directory, but keep everything
    // else the merged .civicrc provided. If .civicrc named no database, fall
    // back to a sqlite file under the env data dir (the old behavior) — but a
    // database block from .civicrc (postgres, custom sqlite path) is honored.
    if (envDataDir) {
      // CIVIC_DATA_DIR sets ONLY the data directory. It used to also default
      // the DB to `<env>/civic.db` (inside the data dir) when .civicrc named no
      // database — a third, inconsistent location. Removed: the DB now falls
      // through to the canonical `<projectRoot>/.system-data/civic.db` default
      // below, the same as a file-configured deployment. A database block from
      // .civicrc is still honored.
      mergedConfig.dataDir = path.resolve(envDataDir);
    }

    // Check for missing required fields and warn if fallback was used
    const requiredFields = ['dataDir', 'database'] as const;
    const missingFields = requiredFields.filter(
      (field) => !mergedConfig[field]
    );

    if (missingFields.length > 0) {
      // Suppress warnings in test mode
      if (process.env.NODE_ENV !== 'test') {
        this.logger.warn(
          `Warning: Missing required fields in .civicrc: ${missingFields.join(', ')}`
        );
        if (fallbackPath && fs.existsSync(fallbackPath)) {
          this.logger.warn(`Using fallback values from .civicrc.default`);
        }
      }
    }

    // Ensure we have a valid config
    if (!mergedConfig.dataDir) {
      // Default to 'data' directory relative to project root
      mergedConfig.dataDir = path.resolve(projectRoot, 'data');
    } else if (!path.isAbsolute(mergedConfig.dataDir)) {
      // Resolve relative paths to absolute
      mergedConfig.dataDir = path.resolve(projectRoot, mergedConfig.dataDir);
    }
    if (!mergedConfig.database) {
      // Anchored to the project root (where `.civicrc` lives), so the database
      // path is the same regardless of execution context.
      mergedConfig.database = {
        type: 'sqlite',
        sqlite: {
          file: path.join(projectRoot, '.system-data', 'civic.db'),
        },
      };
    } else if (
      mergedConfig.database.sqlite?.file &&
      !path.isAbsolute(mergedConfig.database.sqlite.file)
    ) {
      // If database path is relative, resolve it relative to project root
      mergedConfig.database.sqlite.file = path.resolve(
        projectRoot,
        mergedConfig.database.sqlite.file
      );
    }

    // `.system-data/` is anchored to the project root — never derived by
    // stripping a segment off `dataDir`. This is the single source of truth the
    // storage/secrets/realtime/broadcast-box services read via
    // resolveSystemDataDir(); it keeps the DB and every other piece of system
    // data in ONE place regardless of where `dataDir` points.
    mergedConfig.systemDataDir = instance.systemDataDir;

    // Deprecation notices for legacy fields
    const deprecated: Array<keyof CentralConfig> = [
      'modules',
      'record_types',
      'record_types_config',
      'record_statuses_config',
    ];
    for (const key of deprecated) {
      if (
        (mergedConfig as Record<string, unknown>)[key] &&
        process.env.NODE_ENV !== 'test'
      ) {
        this.logger.warn(
          `Deprecated: '${String(
            key
          )}' in .civicrc is deprecated. Prefer data/.civic/config.yml.`
        );
      }
    }

    this.config = mergedConfig;

    // Publish the layout that the MERGED config implies (CIVIC_DATA_DIR and
    // `.civicrc.default` can both move `dataDir`), so every consumer reading
    // `getInstanceContext()` sees the same answers this manager just computed
    // instead of re-deriving them from the raw file.
    setInstanceContext(
      resolveInstanceContext({
        root: projectRoot,
        config: {
          dataDir: mergedConfig.dataDir,
          systemDataDir: mergedConfig.systemDataDir,
          // Forward the `modulesDir` override too. Omitting it meant a
          // `modulesDir:` in `.civicrc` was accepted by resolveInstanceContext
          // in isolation but silently dropped for the real, process-wide
          // context — so the documented override did nothing in practice.
          modulesDir: mergedConfig.modulesDir,
        },
      })
    );

    return this.config;
  }

  /**
   * Get just the data directory
   */
  static getDataDir(): string {
    const config = this.getConfig();
    if (!config.dataDir) {
      throw new Error('dataDir is not configured');
    }
    return config.dataDir;
  }

  /**
   * Absolute path to `.system-data/`, anchored to the project root (the
   * directory containing `.civicrc`). This is the ONE authority for where the
   * DB / secret / storage credentials live; the services read it via
   * resolveSystemDataDir() rather than each stripping a segment off dataDir.
   */
  static getSystemDataDir(): string {
    return this.getConfig().systemDataDir ?? getInstanceContext().systemDataDir;
  }

  /**
   * Absolute path to the project root — the directory that holds `.civicrc`,
   * or the current working directory when none is found (the same anchor
   * dataDir / systemDataDir resolve against). Callers that need to act on the
   * on-disk project layout (e.g. `civic cleanup`) should resolve paths through
   * this — never from their own install location — so a relocated dataDir or a
   * command invoked outside the repo still targets the real project.
   */
  static getProjectRoot(): string {
    return getInstanceContext().root;
  }

  /**
   * Load YAML if it exists; otherwise return null
   */
  /**
   * Parses a YAML config file and returns its content. Returns `null` if
   * the file doesn't exist or fails to parse. The return type is loose
   * (`any`) because callers consume metadata-format YAML
   * (`{ field: { value: X, ... } }` and bare-value variants) whose shape
   * is not statically knowable here — each caller narrows what it needs.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private static loadYamlIfExists(filePath: string): any | null {
    try {
      if (fs.existsSync(filePath)) {
        const txt = fs.readFileSync(filePath, 'utf8');
        return yaml.parse(txt);
      }
    } catch (err) {
      this.logger.warn(`Warning: Could not parse ${filePath}:`, err);
    }
    return null;
  }

  /**
   * Get database configuration
   */
  static getDatabaseConfig(): CentralConfig['database'] {
    return this.getConfig().database;
  }

  /**
   * Get organization configuration
   */
  static getOrgConfig(): OrgConfig {
    const dataDir = this.getDataDir();
    const orgConfigPath = path.join(dataDir, '.civic', 'org-config.yml');

    if (fs.existsSync(orgConfigPath)) {
      try {
        const configContent = fs.readFileSync(orgConfigPath, 'utf8');
        // The file is either plain (`name: Civic Records`) or in the form
        // editor's format (`name: { value, type, ... }` plus a `_metadata`
        // header) — the shipped default and anything saved through the
        // settings form are the latter. Callers want the values.
        const parsed = unwrapConfigValues<Record<string, unknown>>(
          yaml.parse(configContent)
        );
        if (parsed && typeof parsed === 'object') delete parsed._metadata;
        return parsed as OrgConfig;
      } catch (error) {
        this.logger.warn(`Warning: Could not parse ${orgConfigPath}:`, error);
        throw new Error(
          `Invalid org-config.yml. Fix ${orgConfigPath} or copy from core/src/defaults/org-config.yml`
        );
      }
    }

    // Do not run from defaults silently; require explicit user config
    const msg =
      `Organization config not found at ${orgConfigPath}. ` +
      `Please create it (e.g., copy core/src/defaults/org-config.yml to data/.civic/org-config.yml).`;
    this.logger.warn(msg);
    throw new Error(msg);
  }

  /**
   * Get analytics configuration
   * Returns config from analytics.yml, or defaults if not found
   */
  static getAnalyticsConfig(): AnalyticsConfig {
    const dataDir = this.getDataDir();
    const analyticsConfigPath = path.join(dataDir, '.civic', 'analytics.yml');

    const userConfig = this.loadYamlIfExists(analyticsConfigPath);

    if (userConfig) {
      // Extract values from metadata format if present
      const enabled = userConfig.enabled?.value ?? userConfig.enabled ?? false;
      const inject_head =
        userConfig.inject_head?.value ?? userConfig.inject_head ?? '';
      const inject_body_start =
        userConfig.inject_body_start?.value ??
        userConfig.inject_body_start ??
        '';
      const inject_body_end =
        userConfig.inject_body_end?.value ?? userConfig.inject_body_end ?? '';

      return {
        enabled: enabled === true || enabled === 'true',
        inject_head: inject_head || '',
        inject_body_start: inject_body_start || '',
        inject_body_end: inject_body_end || '',
      };
    }

    // Return defaults if config doesn't exist
    return {
      enabled: false,
      inject_head: '',
      inject_body_start: '',
      inject_body_end: '',
    };
  }

  /**
   * Get organization branding information
   */
  static getOrganizationInfo(): {
    name?: string;
    city?: string;
    state?: string;
    country?: string;
    timezone?: string;
    repo_url?: string | null;
  } {
    const orgConfig = this.getOrgConfig();
    return {
      name: orgConfig.name,
      city: orgConfig.city,
      state: orgConfig.state,
      country: orgConfig.country,
      timezone: orgConfig.timezone,
      repo_url: orgConfig.repo_url,
    };
  }

  /**
   * Get modules configuration (prefers data/.civic/config.yml, then deprecated .civicrc, then defaults)
   */
  static getModules(): string[] {
    const config = this.getConfig();
    const dataDir = this.getDataDir();

    // Prefer user data/.civic/config.yml
    const userConfigPath = path.join(dataDir, '.civic', 'config.yml');
    const userConfig = this.loadYamlIfExists(userConfigPath);

    // If user config present, use it
    if (userConfig && userConfig.modules) {
      return Array.isArray(userConfig.modules)
        ? userConfig.modules
        : [userConfig.modules];
    }

    // Accept deprecated .civicrc fields as fallback
    if (config.modules && Array.isArray(config.modules)) {
      return config.modules;
    }

    // Default to empty array if not configured
    return [];
  }

  /**
   * Get the optional `transcription:` block (BroadcastBox W2). Raw + untyped —
   * the transcription service normalizes it (normalizeTranscriptionConfig).
   * Prefers data/.civic/config.yml, then deprecated .civicrc; undefined if unset
   * (the worker then stays off). Mirrors getModules()'s source precedence.
   */
  static getTranscriptionConfig(): Record<string, unknown> | undefined {
    const dataDir = this.getDataDir();
    const userConfig = this.loadYamlIfExists(
      path.join(dataDir, '.civic', 'config.yml')
    );
    if (userConfig && userConfig.transcription) {
      return userConfig.transcription as Record<string, unknown>;
    }
    const config = this.getConfig() as CentralConfig & {
      transcription?: Record<string, unknown>;
    };
    return config.transcription;
  }

  /**
   * Get record types configuration (prefers data/.civic/config.yml, then defaults, then deprecated .civicrc)
   */
  static getRecordTypesConfig(): RecordTypesConfig {
    const config = this.getConfig();
    const dataDir = this.getDataDir();

    // Prefer user data/.civic/config.yml
    const userConfigPath = path.join(dataDir, '.civic', 'config.yml');
    const userConfig = this.loadYamlIfExists(userConfigPath);

    // If user config present, use it
    if (userConfig && userConfig.record_types_config) {
      return mergeRecordTypes(
        { ...DEFAULT_RECORD_TYPES },
        userConfig.record_types_config as RecordTypesConfig
      );
    }

    // Accept deprecated .civicrc fields as last resort (with prior warning)
    if (config.record_types_config) {
      return mergeRecordTypes(
        { ...DEFAULT_RECORD_TYPES },
        config.record_types_config
      );
    }

    // If no config found, return defaults (don't throw in test environment)
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      this.logger.warn(
        `Record types config not found at ${userConfigPath}, using defaults`
      );
      return { ...DEFAULT_RECORD_TYPES };
    }

    const msg =
      `Record types config not found at ${userConfigPath}. ` +
      `Please create it (copy from core/src/defaults/config.yml → record_types_config) or migrate from .civicrc.`;
    this.logger.warn(msg);
    throw new Error(msg);
  }

  /**
   * Validate record types configuration
   */
  static validateRecordTypes(): string[] {
    const recordTypes = this.getRecordTypesConfig();
    return validateRecordTypeConfig(recordTypes);
  }

  /**
   * Get available record type keys
   */
  static getRecordTypeKeys(): string[] {
    const recordTypes = this.getRecordTypesConfig();
    return Object.keys(recordTypes);
  }

  /**
   * Get record statuses configuration (prefers data/.civic/config.yml, then defaults, then deprecated .civicrc)
   */
  static getRecordStatusesConfig(): RecordStatusesConfig {
    const config = this.getConfig();
    const dataDir = this.getDataDir();

    const userConfigPath = path.join(dataDir, '.civic', 'config.yml');
    const userConfig = this.loadYamlIfExists(userConfigPath);

    if (userConfig && userConfig.record_statuses_config) {
      return mergeRecordStatuses(
        { ...DEFAULT_RECORD_STATUSES },
        userConfig.record_statuses_config as RecordStatusesConfig
      );
    }

    if (config.record_statuses_config) {
      return mergeRecordStatuses(
        { ...DEFAULT_RECORD_STATUSES },
        config.record_statuses_config
      );
    }

    // If no config found, return defaults (don't throw in test environment)
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      this.logger.warn(
        `Record statuses config not found at ${userConfigPath}, using defaults`
      );
      return { ...DEFAULT_RECORD_STATUSES };
    }

    const msg =
      `Record statuses config not found at ${userConfigPath}. ` +
      `Please create it (copy from core/src/defaults/config.yml → record_statuses_config) or migrate from .civicrc.`;
    this.logger.warn(msg);
    throw new Error(msg);
  }

  /**
   * Validate record statuses configuration
   */
  static validateRecordStatuses(): string[] {
    const recordStatuses = this.getRecordStatusesConfig();
    return validateRecordStatusConfig(recordStatuses);
  }

  /**
   * Get document number formats configuration
   * Returns formats from config.yml (prefers data/.civic/config.yml, then defaults)
   */
  static getDocumentNumberFormats(): DocumentNumberFormats {
    const config = this.getConfig();
    const dataDir = this.getDataDir();

    const userConfigPath = path.join(dataDir, '.civic', 'config.yml');
    const userConfig = this.loadYamlIfExists(userConfigPath);

    if (userConfig && userConfig.document_number_formats) {
      return userConfig.document_number_formats as DocumentNumberFormats;
    }

    if (config.document_number_formats) {
      return config.document_number_formats;
    }

    // Return empty object if not configured (will use defaults in DocumentNumberGenerator)
    return {};
  }

  /**
   * Validate document number formats configuration
   */
  static validateDocumentNumberFormats(): string[] {
    const formats = this.getDocumentNumberFormats();
    const errors: string[] = [];

    for (const [recordType, format] of Object.entries(formats)) {
      if (!format.prefix || typeof format.prefix !== 'string') {
        errors.push(
          `Document number format for ${recordType}: missing or invalid prefix`
        );
      }
      if (
        format.year_format &&
        !['full', 'short'].includes(format.year_format)
      ) {
        errors.push(
          `Document number format for ${recordType}: year_format must be 'full' or 'short'`
        );
      }
      if (
        format.sequence_padding &&
        (typeof format.sequence_padding !== 'number' ||
          format.sequence_padding < 1)
      ) {
        errors.push(
          `Document number format for ${recordType}: sequence_padding must be a positive number`
        );
      }
    }

    return errors;
  }

  /**
   * Get available record status keys
   */
  static getRecordStatusKeys(): string[] {
    const recordStatuses = this.getRecordStatusesConfig();
    return Object.keys(recordStatuses);
  }

  /**
   * The statuses an ANONYMOUS reader is allowed to see.
   *
   * Fail-closed: a status is public only if its config says `public: true`.
   * Read paths must gate on this rather than on where a row happens to live —
   * `records` was documented as "published by definition", but
   * `RecordStore.createRecord` defaults a row to `status: 'draft'` and
   * `IndexingService.syncToDatabase` copies every on-disk entry in regardless
   * of status, so nothing actually held that invariant up.
   */
  static getPublicRecordStatuses(): string[] {
    const recordStatuses = this.getRecordStatusesConfig();
    return Object.entries(recordStatuses)
      .filter(([, status]) => status.public === true)
      .map(([key]) => key);
  }

  /**
   * Reset cached configuration (useful for testing). Clears the memoized
   * instance context too — leaving it behind would let a test that relocates
   * the instance keep resolving paths against the previous root.
   */
  static reset(): void {
    this.config = null;
    resetInstanceContext();
  }
}
