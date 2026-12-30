import fs from 'fs-extra';
import path from 'path';
import yaml from 'yaml';
import { StorageConfig } from './types/storage.types.js';
import { Logger } from '@civicpress/core';

/** Folders that hold record files and ship `authenticated` since S4. */
const RECORD_FILE_FOLDERS = ['recordings', 'transcripts', 'sessions'];

export class StorageConfigManager {
  private configPath: string;
  private logger: Logger;
  private defaultConfig: StorageConfig;
  private warnedPublicRecordFolders = false;

  constructor(basePath: string = '.system-data') {
    this.configPath = path.join(basePath, 'storage.yml');
    this.logger = new Logger();

    // Default storage configuration
    this.defaultConfig = {
      backend: {
        type: 'local',
        path: 'storage',
      },
      active_provider: 'local',
      providers: {
        local: {
          type: 'local',
          enabled: true,
          path: 'storage',
        },
      },
      folders: {
        public: {
          path: 'public',
          access: 'public',
          allowed_types: ['jpg', 'jpeg', 'png', 'gif', 'pdf', 'txt', 'md'],
          max_size: '10MB',
          description: 'Public files accessible to everyone',
        },
        sessions: {
          path: 'sessions',
          access: 'authenticated',
          allowed_types: ['mp4', 'webm', 'mp3', 'wav', 'pdf', 'md'],
          max_size: '100MB',
          description:
            'Meeting recordings and session materials. `authenticated`: guests can read a file here once a public record references it (S4).',
        },
        recordings: {
          path: 'recordings',
          access: 'authenticated',
          allowed_types: ['mp4', 'webm', 'mov', 'mkv', 'mp3', 'wav', 'm4a'],
          max_size: '4096MB',
          description:
            'BroadcastBox recordings — REDACTED variants only (in-camera windows blanked); raw originals never land here (FA-BB-002). Served to guests once the session record is public (S4).',
        },
        recordings_raw: {
          path: 'recordings_raw',
          access: 'private',
          allowed_types: ['mp4', 'webm', 'mov', 'mkv', 'mp3', 'wav', 'm4a'],
          max_size: '4096MB',
          description:
            'Raw unredacted BroadcastBox originals (may contain in-camera/closed-session A/V). Private: requires storage:read_private (FA-BB-002 / FA-STOR-002). Device uploads land here; the redaction worker publishes a blanked variant to `recordings`.',
        },
        transcripts: {
          path: 'transcripts',
          access: 'authenticated',
          allowed_types: ['vtt', 'srt', 'txt', 'json', 'md'],
          max_size: '25MB',
          description:
            'Rendered meeting transcripts (WebVTT, etc.). Served to guests once the session record is public (S4).',
        },
        attachments: {
          path: 'attachments',
          access: 'authenticated',
          allowed_types: [
            'jpg',
            'jpeg',
            'png',
            'gif',
            'webp',
            'svg',
            'pdf',
            'txt',
            'md',
            'doc',
            'docx',
            'xls',
            'xlsx',
            'ppt',
            'pptx',
            'csv',
          ],
          max_size: '25MB',
          description:
            "Files uploaded from the record editor. `authenticated` so a DRAFT record's attachments are staff-only; they become publicly readable once a record referencing them is public (see RecordStore.fileRecordVisibility).",
        },
        permits: {
          path: 'permits',
          access: 'authenticated',
          allowed_types: ['pdf', 'jpg', 'jpeg', 'png'],
          max_size: '5MB',
          description: 'Permit applications and documents',
        },
        private: {
          path: 'private',
          access: 'private',
          allowed_types: ['pdf', 'doc', 'docx', 'xls', 'xlsx'],
          max_size: '25MB',
          description: 'Private documents for authorized users only',
        },
        icons: {
          path: 'icons',
          access: 'public',
          allowed_types: ['png', 'svg', 'jpg', 'jpeg', 'gif', 'webp', 'ico'],
          max_size: '2MB',
          description: 'Icons and map-related images for geography records',
        },
      },
      metadata: {
        auto_generate_thumbnails: true,
        store_exif: false,
        compress_images: true,
        backup_included: true,
      },
    };
  }

  /**
   * Load storage configuration from file
   */
  async loadConfig(): Promise<StorageConfig> {
    try {
      if (await fs.pathExists(this.configPath)) {
        const configContent = await fs.readFile(this.configPath, 'utf8');
        const loadedConfig = yaml.parse(configContent) as StorageConfig;

        // Merge with defaults to ensure all required fields exist
        const mergedConfig = this.mergeWithDefaults(loadedConfig);
        const conflict = this.describeLocalPathConflict(mergedConfig);
        if (conflict) this.logger.warn(conflict);
        // Once per manager (loadConfig runs on every file request). The
        // logger prints the message only, so the whole advice is in it.
        const publicRecordFolders =
          this.describePublicRecordFolders(mergedConfig);
        if (publicRecordFolders && !this.warnedPublicRecordFolders) {
          this.warnedPublicRecordFolders = true;
          this.logger.warn(publicRecordFolders);
        }

        this.logger.info('Storage configuration loaded from:', this.configPath);
        return mergedConfig;
      } else {
        // Don't auto-create config files - let the CLI init handle this
        throw new Error(
          `Storage configuration not found at: ${this.configPath}. Please run 'civic init' to create the configuration.`
        );
      }
    } catch (error) {
      this.logger.error('Failed to load storage configuration:', error);
      throw error; // Re-throw the error instead of returning default config
    }
  }

  /**
   * Save storage configuration to file
   */
  async saveConfig(config: StorageConfig): Promise<void> {
    try {
      // FA-BB-002/FA-STOR-002: confidential folders must never be persisted with
      // a weaker access level. `mergeWithDefaults` lets a stored storage.yml value
      // beat the code default at load time, so without this guard a CLI
      // `storage:config`/updateFolder could silently re-open recordings_raw to
      // `public` and re-expose raw closed-session A/V. All mutation paths
      // (addFolder/updateFolder/updateConfig/direct save) funnel through here.
      this.assertConfidentialFolderInvariant(config);

      // Ensure directory exists
      await fs.ensureDir(path.dirname(this.configPath));

      // Convert to YAML and save
      const configContent = yaml.stringify(config, {
        indent: 2,
        lineWidth: 80,
        minContentWidth: 20,
      });

      await fs.writeFile(this.configPath, configContent, 'utf8');
      this.logger.info('Storage configuration saved to:', this.configPath);
    } catch (error) {
      this.logger.error('Failed to save storage configuration:', error);
      throw new Error(`Failed to save storage configuration: ${error}`);
    }
  }

  /**
   * Update specific configuration values
   */
  async updateConfig(updates: Partial<StorageConfig>): Promise<StorageConfig> {
    const currentConfig = await this.loadConfig();
    const updatedConfig = this.mergeWithDefaults({
      ...currentConfig,
      ...updates,
    });

    await this.saveConfig(updatedConfig);
    return updatedConfig;
  }

  /**
   * Folders that MUST stay `access: 'private'` — they hold confidential
   * material (raw closed-session A/V) and are a load-bearing part of the
   * FA-BB-002 fail-closed model.
   */
  private static readonly CONFIDENTIAL_FOLDERS = ['recordings_raw'];

  /**
   * Reject any config that would weaken a confidential folder's access level.
   */
  private assertConfidentialFolderInvariant(config: StorageConfig): void {
    for (const name of StorageConfigManager.CONFIDENTIAL_FOLDERS) {
      const folder = config.folders?.[name];
      if (folder && folder.access !== 'private') {
        throw new Error(
          `Storage folder '${name}' must be access: 'private' (holds confidential closed-session A/V); refusing to set access: '${folder.access}'.`
        );
      }
    }
  }

  /**
   * Add a new storage folder
   */
  async addFolder(
    folderName: string,
    folderConfig: StorageConfig['folders'][string]
  ): Promise<StorageConfig> {
    const currentConfig = await this.loadConfig();

    if (currentConfig.folders[folderName]) {
      throw new Error(`Storage folder '${folderName}' already exists`);
    }

    currentConfig.folders[folderName] = folderConfig;
    await this.saveConfig(currentConfig);

    this.logger.info(`Added storage folder: ${folderName}`);
    return currentConfig;
  }

  /**
   * Remove a storage folder
   */
  async removeFolder(folderName: string): Promise<StorageConfig> {
    const currentConfig = await this.loadConfig();

    if (!currentConfig.folders[folderName]) {
      throw new Error(`Storage folder '${folderName}' not found`);
    }

    // Don't allow removal of system folders
    if (
      ['public', 'sessions', 'permits', 'private', 'recordings_raw'].includes(
        folderName
      )
    ) {
      throw new Error(`Cannot remove system folder '${folderName}'`);
    }

    delete currentConfig.folders[folderName];
    await this.saveConfig(currentConfig);

    this.logger.info(`Removed storage folder: ${folderName}`);
    return currentConfig;
  }

  /**
   * Update folder configuration
   */
  async updateFolder(
    folderName: string,
    updates: Partial<StorageConfig['folders'][string]>
  ): Promise<StorageConfig> {
    const currentConfig = await this.loadConfig();

    if (!currentConfig.folders[folderName]) {
      throw new Error(`Storage folder '${folderName}' not found`);
    }

    currentConfig.folders[folderName] = {
      ...currentConfig.folders[folderName],
      ...updates,
    };

    await this.saveConfig(currentConfig);

    this.logger.info(`Updated storage folder: ${folderName}`);
    return currentConfig;
  }

  /**
   * Validate storage configuration
   */
  validateConfig(config: StorageConfig): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    // Validate backend
    if (!config.backend) {
      errors.push('Backend configuration is required');
    } else {
      if (!config.backend.type) {
        errors.push('Backend type is required');
      }
      if (config.backend.type === 'local' && !config.backend.path) {
        errors.push('Local backend requires a path');
      }
    }

    // Validate folders
    if (!config.folders || Object.keys(config.folders).length === 0) {
      errors.push('At least one storage folder must be configured');
    } else {
      for (const [folderName, folder] of Object.entries(config.folders)) {
        if (!folder.path) {
          errors.push(`Folder '${folderName}' must have a path`);
        }
        if (!folder.access) {
          errors.push(`Folder '${folderName}' must have access level`);
        }
        if (!folder.allowed_types || folder.allowed_types.length === 0) {
          errors.push(`Folder '${folderName}' must have allowed file types`);
        }
        if (!folder.max_size) {
          errors.push(`Folder '${folderName}' must have max file size`);
        }
      }
    }

    // Validate metadata
    if (!config.metadata) {
      errors.push('Metadata configuration is required');
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Get configuration file path
   */
  getConfigPath(): string {
    return this.configPath;
  }

  /**
   * Check if configuration file exists
   */
  async configExists(): Promise<boolean> {
    return fs.pathExists(this.configPath);
  }

  /**
   * Reset to default configuration
   */
  async resetToDefaults(): Promise<StorageConfig> {
    await this.saveConfig(this.defaultConfig);
    this.logger.info('Storage configuration reset to defaults');
    return this.defaultConfig;
  }

  /**
   * Merge configuration with defaults
   */
  private mergeWithDefaults(config: Partial<StorageConfig>): StorageConfig {
    const backend = { ...this.defaultConfig.backend, ...config.backend };
    // A file from before multi-provider support has only `backend:`. Nothing
    // reads `backend` any more, so such a file used to fail to start
    // ("Active provider 'local' not found"). Carry its local path over.
    const legacyOnly = !config.providers && backend.type === 'local';
    return {
      // Legacy backend (for backward compatibility)
      backend,

      // New multi-provider configuration
      providers: legacyOnly
        ? { local: { type: 'local', enabled: true, path: backend.path } }
        : config.providers || undefined,
      active_provider:
        config.active_provider || (legacyOnly ? 'local' : undefined),
      global: config.global || undefined,

      // Existing fields
      folders: { ...this.defaultConfig.folders, ...config.folders },
      metadata: { ...this.defaultConfig.metadata, ...config.metadata },
    };
  }

  /**
   * S4 (2026-12-28): the folders that hold record files ship as
   * `authenticated`, but an instance created earlier has its own storage.yml
   * with them `public` (`civic init` copies the file once and never rewrites
   * it, and a folder the file declares beats the code default). The API's read
   * gate refuses a non-public record's files there anyway; this says so, so
   * the operator can close the folders. Returns null when there is nothing to
   * say. Read by the storage module at load and by `civic doctor`.
   */
  describePublicRecordFolders(config: Partial<StorageConfig>): string | null {
    const open = RECORD_FILE_FOLDERS.filter(
      (name) => config.folders?.[name]?.access === 'public'
    );
    if (open.length === 0) return null;
    return (
      `storage.yml: ${open.join(', ')} ${open.length === 1 ? 'is' : 'are'} access: public. ` +
      `These folders hold record files (recordings, transcripts, session materials); ` +
      `files of records that are not public are refused to guests regardless, but ` +
      `set access: authenticated so unlinked files are closed too.`
    );
  }

  /**
   * `backend.path` sits at the top of storage.yml and looks like the setting
   * to change, but files are stored under `providers.local.path`. When the
   * two name different places, say which one is in use — otherwise an edit to
   * `backend.path` silently does nothing. Returns null when there is nothing
   * to say (not local, or they agree).
   */
  describeLocalPathConflict(config: StorageConfig): string | null {
    const active = config.active_provider || 'local';
    const local = config.providers?.[active];
    if (!local || local.type !== 'local') return null;
    if (config.backend?.type !== 'local' || !config.backend.path) return null;

    const base = path.dirname(this.configPath);
    const resolve = (p: string) =>
      path.isAbsolute(p) ? path.normalize(p) : path.resolve(base, p);
    const used = resolve(local.path || 'storage');
    const legacy = resolve(config.backend.path);
    if (used === legacy) return null;
    return (
      `storage.yml: files are stored under providers.${active}.path (${used}); ` +
      `backend.path (${legacy}) is a leftover setting and is not used. ` +
      `Change providers.${active}.path to move storage, and make backend.path match.`
    );
  }

  /**
   * Get default configuration
   */
  getDefaultConfig(): StorageConfig {
    return { ...this.defaultConfig };
  }
}
