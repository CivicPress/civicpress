import { readFile, writeFile, access, mkdir } from 'fs/promises';
import { resolveInside } from '../utils/path-containment.js';
import {
  errorMessage,
  errorStack,
  errorCode,
  errorName,
} from '../utils/error-narrow.js';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import { parse, stringify } from 'yaml';
import { coreWarn } from '../utils/core-output.js';
import {
  computePublicReachability,
  describeMissingPublicTransitions,
  resolvePublicStatuses,
  type WorkflowConfig,
} from './workflow-config.js';

export interface ConfigurationServiceOptions {
  dataPath?: string;
  defaultsPath?: string;
  systemDataPath?: string;
}

export interface ConfigurationMetadata {
  version: string;
  created: string;
  updated: string;
  source: 'default' | 'user' | 'system';
}

/**
 * Generic shape of a parsed YAML configuration document. Configuration
 * files are polymorphic (workflows, hooks, notifications, etc.) and each
 * has its own per-type validator; this is the loose envelope shared by
 * the load/save plumbing.
 */
export type ConfigurationContent = Record<string, unknown>;

export interface ConfigurationFile {
  path: string;
  content: ConfigurationContent;
  metadata: ConfigurationMetadata;
  exists: boolean;
  lastModified: Date;
}

/**
 * Locate the bundled default config templates.
 *
 * These ship WITH the core package, so they must be resolved relative to this
 * module — never relative to the process cwd. The old cwd-relative default
 * ('core/src/defaults') only ever resolved when the process happened to run
 * from the monorepo root: in the Docker image the API runs from /instance, so
 * every config type without a user file (attachment-types, link-categories)
 * fell through to "Configuration file not found" and the endpoint 500'd.
 *
 * `dist/defaults` is checked first because that is what a built/published
 * package carries (see core's build:copy-defaults); `src/defaults` covers
 * vitest/tsx runs straight from source. Each candidate is probed for an actual
 * template rather than just the directory: `tsc` creates `dist/defaults/` for
 * its index.js regardless, so a dist built before build:copy-defaults existed
 * would otherwise shadow the source templates.
 */
function resolveBundledDefaultsPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // .../core/{src,dist}/config -> .../core
  const coreRoot = join(here, '..', '..');
  for (const candidate of [
    join(coreRoot, 'dist', 'defaults'),
    join(coreRoot, 'src', 'defaults'),
  ]) {
    if (existsSync(join(candidate, 'config.yml'))) return candidate;
  }
  // Last resort: the historical cwd-relative path.
  return join('core', 'src', 'defaults');
}

export class ConfigurationService {
  private dataPath: string;
  private defaultsPath: string;
  private systemDataPath: string;

  constructor(options: ConfigurationServiceOptions = {}) {
    this.dataPath = options.dataPath || 'data/.civic';
    this.defaultsPath = options.defaultsPath || resolveBundledDefaultsPath();
    this.systemDataPath = options.systemDataPath || '.system-data';
  }

  /**
   * Where a configuration type lives: the instance's own file, and the
   * shipped default it falls back to. For a caller that reads or writes the
   * file itself and needs the same answer this service would use.
   */
  resolveConfigPaths(configType: string): {
    userPath: string;
    defaultPath: string;
  } {
    return this.resolvePaths(configType);
  }

  /**
   * Resolve user and default paths for a given configuration type.
   * Notifications are sensitive and should live under .system-data.
   */
  private resolvePaths(configType: string): {
    userPath: string;
    defaultPath: string;
  } {
    // Canonicalize type (handle typos like "motifications", "notification", etc.)
    const key = (configType || '').toLowerCase().trim();
    const canonical = key.startsWith('notif') ? 'notifications' : key;

    // FA-API-012: the canonical name becomes a filesystem segment; reject
    // anything that is not a bare config name so `../`, path separators, NUL,
    // and absolute segments cannot escape the intended config directories.
    if (!/^[a-z0-9-]+$/.test(canonical)) {
      throw new Error(`Invalid config type: ${configType}`);
    }

    // The test above already reduces the name to `[a-z0-9-]+`. Resolving it
    // INSIDE its directory states the same guarantee in the terms the
    // filesystem call cares about, where it cannot drift from the join.
    const userPath = resolveInside(
      canonical === 'notifications' ? this.systemDataPath : this.dataPath,
      `${canonical}.yml`
    );
    const defaultPath = resolveInside(this.defaultsPath, `${canonical}.yml`);
    if (!userPath || !defaultPath) {
      throw new Error(`Invalid config type: ${configType}`);
    }
    return { userPath, defaultPath };
  }

  /**
   * Discover all available configuration files
   */
  async discoverConfigurations(): Promise<ConfigurationFile[]> {
    const configs: ConfigurationFile[] = [];

    // Check for configuration files in data/.civic/
    const dataConfigs = await this.scanConfigurationDirectory(this.dataPath);
    configs.push(...dataConfigs);

    // Check for default templates in core/src/defaults/
    const defaultConfigs = await this.scanConfigurationDirectory(
      this.defaultsPath
    );
    configs.push(...defaultConfigs);

    return configs;
  }

  /**
   * Load a specific configuration file
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async loadConfiguration(configType: string): Promise<any> {
    // Perform one-time migration for notifications if needed
    if (configType === 'notifications') {
      await this.migrateNotificationsIfNeeded();
    }

    const { userPath, defaultPath } = this.resolvePaths(configType);

    try {
      // Check if user config exists
      if (await this.fileExists(userPath)) {
        const content = await readFile(userPath, 'utf-8');
        const parsed = parse(content);
        return this.transformToLegacyFormat(parsed);
      }

      // Fall back to default template
      if (await this.fileExists(defaultPath)) {
        const content = await readFile(defaultPath, 'utf-8');
        const parsed = parse(content);
        return this.transformToLegacyFormat(parsed);
      }

      throw new Error(`Configuration file not found: ${configType}`);
    } catch (error) {
      throw new Error(`Failed to load configuration ${configType}: ${error}`);
    }
  }

  /**
   * Get configuration metadata for form generation
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getConfigurationMetadata(configType: string): Promise<any> {
    try {
      // Try user config first
      const { userPath, defaultPath } = this.resolvePaths(configType);
      if (await this.fileExists(userPath)) {
        const content = await readFile(userPath, 'utf-8');
        return parse(content);
      }

      // Fall back to default template
      if (await this.fileExists(defaultPath)) {
        const content = await readFile(defaultPath, 'utf-8');
        return parse(content);
      }

      throw new Error(`Configuration file not found: ${configType}`);
    } catch (error) {
      throw new Error(
        `Failed to load configuration metadata ${configType}: ${error}`
      );
    }
  }

  /**
   * Save a configuration file
   */
  async saveConfiguration(
    configType: string,
    content: ConfigurationContent
  ): Promise<void> {
    const { userPath } = this.resolvePaths(configType);

    try {
      // Ensure directory exists
      await mkdir(dirname(userPath), { recursive: true });

      // Get the metadata structure to transform the content
      const metadata = await this.getConfigurationMetadata(configType);

      // Transform legacy format to new format for saving
      const newFormatConfig = this.transformToNewFormat(content, metadata);

      // Update the updated timestamp
      if (
        newFormatConfig._metadata &&
        typeof newFormatConfig._metadata === 'object'
      ) {
        (newFormatConfig._metadata as ConfigurationContent).updated =
          new Date().toISOString();
      }

      // Write to data/.civic/
      const yamlContent = stringify(newFormatConfig, {
        aliasDuplicateObjects: false,
        lineWidth: 0,
      });
      await writeFile(userPath, yamlContent, 'utf-8');
    } catch (error: unknown) {
      const errorMsg =
        errorMessage(error) ||
        error?.toString() ||
        String(error) ||
        'Unknown error';
      throw new Error(
        `Failed to save configuration ${configType}: ${errorMsg}`
      );
    }
  }

  /**
   * Reset a configuration to defaults
   */
  async resetToDefaults(configType: string): Promise<void> {
    try {
      const { userPath, defaultPath } = this.resolvePaths(configType);

      if (!(await this.fileExists(defaultPath))) {
        throw new Error(`Default template not found: ${configType}`);
      }

      // Read default template
      const defaultContent = await readFile(defaultPath, 'utf-8');
      const defaultConfig = parse(defaultContent);

      // Save as user config with metadata
      if (configType === 'notifications') {
        // Ensure .system-data exists for notifications
        await mkdir(dirname(userPath), { recursive: true });
      }
      await this.saveConfiguration(configType, defaultConfig);
    } catch (error: unknown) {
      // Extract detailed error information
      const msg = errorMessage(error);
      const stack = errorStack(error);
      const code = errorCode(error);
      const name = errorName(error);
      let errorMsg = 'Unknown error';
      if (msg && msg.trim()) {
        errorMsg = msg;
      } else if (typeof error === 'string' && error.trim()) {
        errorMsg = error;
      } else if (stack) {
        errorMsg = stack.split('\n')[0];
      } else if (code) {
        errorMsg = `Error code: ${code}`;
      } else if (name && name !== 'UnknownError') {
        errorMsg = `Error: ${name}`;
      }
      throw new Error(
        `Failed to reset configuration ${configType}: ${errorMsg}`
      );
    }
  }

  /**
   * Get configuration status
   */
  async getConfigurationStatus(): Promise<
    Record<string, 'default' | 'user' | 'missing'>
  > {
    const status: Record<string, 'default' | 'user' | 'missing'> = {};

    const configTypes = [
      'org-config',
      'roles',
      'workflows',
      'hooks',
      'notifications',
    ];

    for (const configType of configTypes) {
      const { userPath, defaultPath } = this.resolvePaths(configType);

      if (await this.fileExists(userPath)) {
        status[configType] = 'user';
      } else if (await this.fileExists(defaultPath)) {
        status[configType] = 'default';
      } else {
        status[configType] = 'missing';
      }
    }

    return status;
  }

  /**
   * Get list of available configurations with metadata
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getConfigurationList(): Promise<any[]> {
    const configTypes = [
      'org-config',
      'roles',
      'workflows',
      'hooks',
      'notifications',
      'attachment-types',
      'link-categories',
      'analytics',
    ];

    const configs = [];

    for (const configType of configTypes) {
      try {
        const metadata = await this.getConfigurationMetadata(configType);
        const status = await this.getConfigurationStatus();

        configs.push({
          file: configType,
          name: metadata._metadata?.name || configType,
          description:
            metadata._metadata?.description ||
            `Configuration for ${configType}`,
          status: status[configType] || 'missing',
          editable: metadata._metadata?.editable !== false,
          version: metadata._metadata?.version || '1.0.0',
        });
      } catch (error) {
        // Skip configs that can't be loaded
        coreWarn(`Failed to load metadata for ${configType}`, {
          operation: 'config:load-metadata',
          configType,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return configs;
  }

  /**
   * RAW: Load configuration YAML as-is (no transforms)
   */
  async loadRawConfigurationYAML(configType: string): Promise<string> {
    const { userPath, defaultPath } = this.resolvePaths(configType);

    // Prefer user file
    if (await this.fileExists(userPath)) {
      return await readFile(userPath, 'utf-8');
    }

    // Fallback to default template
    if (await this.fileExists(defaultPath)) {
      return await readFile(defaultPath, 'utf-8');
    }

    throw new Error(`Configuration file not found: ${configType}`);
  }

  /**
   * RAW: Save configuration YAML as-is (no transforms)
   */
  async saveRawConfigurationYAML(
    configType: string,
    yamlContent: string
  ): Promise<void> {
    const { userPath } = this.resolvePaths(configType);
    await mkdir(dirname(userPath), { recursive: true });
    await writeFile(userPath, yamlContent, 'utf-8');
  }

  /**
   * Validate configuration structure
   * @param configType - The configuration type to validate
   * @param content - Optional YAML content string to validate. If provided, validates this content instead of loading from disk.
   */
  async validateConfiguration(
    configType: string,
    content?: string
  ): Promise<{ valid: boolean; errors: string[]; warnings: string[] }> {
    try {
      let config: ConfigurationContent;

      // If content is provided, parse and validate it directly
      if (content !== undefined) {
        try {
          const parsed = parse(content);
          config = this.transformToLegacyFormat(parsed);
        } catch (parseError: unknown) {
          // YAML parsing error - this is a syntax error
          return {
            valid: false,
            errors: [
              `YAML syntax error: ${errorMessage(parseError) || String(parseError)}`,
            ],
            warnings: [],
          };
        }
      } else {
        // Load from disk (existing behavior)
        config = await this.loadConfiguration(configType);
      }

      const errors: string[] = [];
      // Valid but probably not what the operator meant; never blocks a save.
      const warnings: string[] = [];

      // Basic validation - ensure required fields exist
      switch (configType) {
        case 'org-config':
          if (!config.name) errors.push('Organization name is required');
          if (!config.city) errors.push('City is required');
          if (!config.state) errors.push('State/Province is required');
          if (!config.country) errors.push('Country is required');
          break;

        case 'roles':
          if (!config.roles) errors.push('Roles definition is required');
          if (!config.default_role) errors.push('Default role is required');
          break;

        case 'workflows':
          if (!config.statuses) errors.push('Status definitions are required');
          if (!config.transitions)
            errors.push('Status transitions are required');
          // Every write into a public status is checked against this graph,
          // so a graph with no edge into one leaves records unpublishable.
          if (config.transitions) {
            warnings.push(
              ...describeMissingPublicTransitions(
                computePublicReachability(
                  config as unknown as Partial<WorkflowConfig>,
                  resolvePublicStatuses()
                )
              )
            );
          }
          break;

        case 'hooks':
          if (!config.hooks) errors.push('Hooks definition is required');
          if (!config.settings) errors.push('Hook settings are required');
          break;

        case 'notifications':
          if (!config.channels)
            errors.push('Notification channels are required');
          if (!config.auth_templates)
            errors.push('Authentication templates are required');
          break;

        case 'attachment-types':
          if (!config.types) errors.push('Attachment types are required');
          break;
      }

      return {
        valid: errors.length === 0,
        errors,
        warnings,
      };
    } catch (error) {
      return {
        valid: false,
        errors: [`Failed to validate configuration: ${error}`],
        warnings: [],
      };
    }
  }

  /**
   * Transform new metadata format to legacy format for backward compatibility
   */
  private transformToLegacyFormat(
    config: ConfigurationContent
  ): ConfigurationContent {
    const meta = config._metadata as ConfigurationContent | undefined;
    if (!meta) {
      // Already in legacy format
      return config;
    }

    const legacyConfig: ConfigurationContent = {};

    // Extract metadata
    if (meta.version) {
      legacyConfig.version = meta.version;
    }

    // Transform fields
    for (const [key, field] of Object.entries(config)) {
      if (key === '_metadata') continue;

      if (field && typeof field === 'object' && 'value' in field) {
        // New format field
        legacyConfig[key] = (field as { value: unknown }).value;
      } else if (field && typeof field === 'object') {
        // Nested object - recursively transform
        legacyConfig[key] = this.transformToLegacyFormat(
          field as ConfigurationContent
        );
      } else {
        // Direct value
        legacyConfig[key] = field;
      }
    }

    return legacyConfig;
  }

  /**
   * Transform legacy format to new metadata format
   */
  private transformToNewFormat(
    config: ConfigurationContent,
    metadata: ConfigurationContent | undefined,
    includeHeader: boolean = true
  ): ConfigurationContent {
    // Only store the header metadata at top level
    const newConfig: ConfigurationContent = includeHeader
      ? { _metadata: metadata && metadata._metadata ? metadata._metadata : {} }
      : {};

    // Transform fields based on metadata structure (supports nested objects)
    for (const [key, fieldValue] of Object.entries(config)) {
      if (
        key === '_metadata' ||
        key === 'version' ||
        key === 'created' ||
        key === 'updated'
      ) {
        continue;
      }

      const metaForKey = metadata
        ? (metadata as ConfigurationContent)[key]
        : undefined;
      const normalizedValue =
        fieldValue && typeof fieldValue === 'object' && 'value' in fieldValue
          ? (fieldValue as { value: unknown }).value
          : fieldValue;

      // Leaf field with metadata
      if (
        metaForKey &&
        typeof metaForKey === 'object' &&
        metaForKey !== null &&
        'value' in metaForKey
      ) {
        newConfig[key] = {
          ...metaForKey,
          value: normalizedValue,
        };
        continue;
      }

      // Nested object: recurse using corresponding metadata subtree
      if (
        metaForKey &&
        typeof metaForKey === 'object' &&
        metaForKey !== null &&
        !('value' in metaForKey) &&
        fieldValue &&
        typeof fieldValue === 'object' &&
        !Array.isArray(fieldValue)
      ) {
        newConfig[key] = this.transformToNewFormat(
          fieldValue as ConfigurationContent,
          metaForKey as ConfigurationContent,
          /* includeHeader */ false
        );
        continue;
      }

      // No metadata: synthesize a default leaf
      const inferredType = Array.isArray(normalizedValue)
        ? 'array'
        : typeof normalizedValue === 'boolean'
          ? 'boolean'
          : typeof normalizedValue === 'number'
            ? 'number'
            : 'string';

      newConfig[key] = {
        value: normalizedValue,
        type: inferredType,
        description: key,
        required: false,
      };
    }

    return newConfig;
  }

  /**
   * Scan a directory for configuration files
   */
  private async scanConfigurationDirectory(
    dirPath: string
  ): Promise<ConfigurationFile[]> {
    const configs: ConfigurationFile[] = [];

    if (!existsSync(dirPath)) {
      return configs;
    }

    // This is a simplified scan - in a real implementation you'd use readdir
    // For now, we'll return an empty array and let the specific methods handle file discovery
    return configs;
  }

  /**
   * Check if a file exists
   */
  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One-time migration: move notifications.yml from data/.civic to .system-data,
   * preserve a backup, and transform to new metadata format.
   */
  private async migrateNotificationsIfNeeded(): Promise<void> {
    const oldPath = join(this.dataPath, 'notifications.yml');
    const newPath = join(this.systemDataPath, 'notifications.yml');

    const oldExists = await this.fileExists(oldPath);
    const newExists = await this.fileExists(newPath);
    if (!oldExists || newExists) {
      return;
    }

    try {
      // Read old content
      const oldContent = await readFile(oldPath, 'utf-8');
      const parsedOld = parse(oldContent);

      // Load metadata skeleton from defaults
      const metadata = await this.getConfigurationMetadata('notifications');

      // If the old file already has _metadata, keep as-is; otherwise transform
      const newFormatConfig =
        parsedOld && parsedOld._metadata
          ? parsedOld
          : this.transformToNewFormat(parsedOld, metadata);

      // Ensure target directory
      await mkdir(dirname(newPath), { recursive: true });

      // Write new file
      await writeFile(
        newPath,
        stringify(newFormatConfig, {
          aliasDuplicateObjects: false,
          lineWidth: 0,
        }),
        'utf-8'
      );

      // Backup and remove old file
      const backupPath = `${oldPath}.bak-${Date.now()}`;
      await writeFile(backupPath, oldContent, 'utf-8');

      // Best-effort remove old (we keep backup)
      // Using fs.promises.writeFile above; no unlink import here; leave original in place after backup? The user requested removal.
      // We'll overwrite old with a pointer message to avoid secrets left in repo paths.
      await writeFile(
        oldPath,
        '# Moved to .system-data/notifications.yml\n',
        'utf-8'
      );
    } catch (error) {
      coreWarn('Notifications config migration failed', {
        operation: 'config:migrate-notifications',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// Export singleton instance
export const configurationService = new ConfigurationService();
