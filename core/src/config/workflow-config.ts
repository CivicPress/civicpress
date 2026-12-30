import { readFile } from 'fs/promises';
import { join } from 'path';
import * as fs from 'fs';
import { getLogger } from '../utils/logger.js';
import yaml from 'js-yaml';
import { CentralConfigManager } from './central-config.js';
import { DEFAULT_RECORD_STATUSES } from './record-statuses.js';

export interface WorkflowConfig {
  statuses: string[];
  transitions: Record<string, string[]>;
  roles: Record<string, RolePermissions>;
  recordTypes?: Record<string, RecordTypeConfig>;
}

export interface RolePermissions {
  can_transition: Record<string, string[]>;
  can_create?: string[];
  can_edit?: string[];
  can_delete?: string[];
  can_view?: string[];
}

export interface RecordTypeConfig {
  statuses?: string[];
  transitions?: Record<string, string[]>;
  roles?: Record<string, RolePermissions>;
}

export interface WorkflowConfigManagerOptions {
  /**
   * Where the public (`public: true`) record statuses come from. Defaults to
   * `resolvePublicStatuses()`. Tests inject a fixed list so they never read
   * an ambient config.yml.
   */
  publicStatuses?: () => string[];
}

/** Public statuses of one transition graph: which of them a transition reaches. */
export interface PublicReachability {
  /** `global`, or the record type that declares its own `transitions`. */
  scope: string;
  reachable: string[];
  unreachable: string[];
}

/** A role's can_transition target that its graph does not have. */
export interface RoleTransitionGap {
  scope: string;
  role: string;
  from: string;
  to: string;
}

/** The `public: true` statuses of the shipped record status set. */
export const DEFAULT_PUBLIC_RECORD_STATUSES: readonly string[] = Object.freeze(
  Object.entries(DEFAULT_RECORD_STATUSES)
    .filter(([, status]) => status.public === true)
    .map(([key]) => key)
);

/**
 * The instance's public record statuses, fail-closed: if config.yml cannot be
 * read (getRecordStatusesConfig throws outside tests when it is missing) the
 * shipped public set is used, so a status write into `published` is still
 * gated rather than waved through.
 */
export function resolvePublicStatuses(): string[] {
  try {
    const statuses = CentralConfigManager.getPublicRecordStatuses();
    if (Array.isArray(statuses)) return statuses;
  } catch {
    // fall through to the shipped set
  }
  return [...DEFAULT_PUBLIC_RECORD_STATUSES];
}

function unwrapConfigList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw as string[];
  if (raw && typeof raw === 'object' && 'value' in raw) {
    const value = (raw as { value?: unknown }).value;
    return Array.isArray(value) ? (value as string[]) : [];
  }
  return [];
}

/** Every status that some transition in `transitions` leads to. */
function transitionTargets(transitions: unknown): Set<string> {
  const targets = new Set<string>();
  if (transitions && typeof transitions === 'object') {
    for (const raw of Object.values(transitions as Record<string, unknown>)) {
      unwrapConfigList(raw).forEach((s) => targets.add(s));
    }
  }
  return targets;
}

/**
 * For the global graph and for each record type that declares its own
 * `transitions`, which public statuses a transition leads into. A public
 * status no transition reaches cannot be set through the editor at all,
 * because every write into a public status is checked against the graph.
 * Pure, so ConfigurationService can run it on YAML that is not saved yet.
 */
export function computePublicReachability(
  config: Partial<WorkflowConfig> | null | undefined,
  publicStatuses: readonly string[]
): PublicReachability[] {
  const graphs: Array<[string, unknown]> = [['global', config?.transitions]];
  for (const [type, typeConfig] of Object.entries(config?.recordTypes || {})) {
    if (typeConfig?.transitions) graphs.push([type, typeConfig.transitions]);
  }
  return graphs.map(([scope, transitions]) => {
    const targets = transitionTargets(transitions);
    return {
      scope,
      reachable: publicStatuses.filter((s) => targets.has(s)),
      unreachable: publicStatuses.filter((s) => !targets.has(s)),
    };
  });
}

/**
 * One line per graph in which no public status other than `archived` is a
 * transition target: records governed by it can never be made public through
 * the editor (archiving is not publication). Empty when every graph has one.
 */
export function describeMissingPublicTransitions(
  reachability: PublicReachability[]
): string[] {
  return reachability
    .filter(
      (r) =>
        r.reachable.filter((s) => s !== 'archived').length === 0 &&
        r.unreachable.some((s) => s !== 'archived')
    )
    .map((r) => {
      const where =
        r.scope === 'global'
          ? 'workflows.yml'
          : `workflows.yml recordTypes.${r.scope}`;
      const missing = r.unreachable.filter((s) => s !== 'archived');
      return `${where} has no transition into a public status (${missing.map((s) => `'${s}'`).join(', ')}): records cannot be made public through the editor. Add e.g. draft/approved -> published and grant it in can_transition, or run 'civic config:reset workflows' if the file is untouched; 'civic doctor' reports it.`;
    });
}

export class WorkflowConfigManager {
  private configPath: string;
  private config: WorkflowConfig | null = null;
  private readonly publicStatusSource: () => string[];

  constructor(dataDir: string, options: WorkflowConfigManagerOptions = {}) {
    this.configPath = join(dataDir, '.civic', 'workflows.yml');
    this.publicStatusSource = options.publicStatuses ?? resolvePublicStatuses;
  }

  /** The public record statuses, never failing open (see resolvePublicStatuses). */
  getPublicStatuses(): string[] {
    try {
      const statuses = this.publicStatusSource();
      if (Array.isArray(statuses)) return statuses;
    } catch {
      // fall through
    }
    return [...DEFAULT_PUBLIC_RECORD_STATUSES];
  }

  async loadConfig(): Promise<WorkflowConfig> {
    if (this.config) {
      return this.config;
    }

    try {
      if (!fs.existsSync(this.configPath)) {
        this.config = this.getDefaultConfig();
        return this.config;
      }

      const content = await readFile(this.configPath, 'utf-8');
      // Parse as YAML
      const parsedConfig = yaml.load(content) as WorkflowConfig;
      this.config = parsedConfig;
      return this.config;
    } catch (error) {
      const logger = getLogger();
      logger.warn('Failed to load workflow config, using defaults:', error);
      this.config = this.getDefaultConfig();
      return this.config;
    }
  }

  // Mirrors core/src/defaults/workflows.yml. Keep the two in step: an
  // instance without the file (or a test that never wrote one) runs on this.
  // Until 2026-09-30 this copy had no `admin` role at all, so a default
  // instance answered "Role 'admin' not found" to every admin transition, and
  // `published` was outside the graph.
  private getDefaultConfig(): WorkflowConfig {
    return {
      statuses: [
        'draft',
        'proposed',
        'reviewed',
        'approved',
        'published',
        'archived',
      ],
      transitions: {
        draft: ['proposed', 'published', 'archived'],
        proposed: ['reviewed', 'archived'],
        reviewed: ['approved', 'archived'],
        approved: ['published', 'archived'],
        published: ['archived'],
        archived: [],
      },
      roles: {
        admin: {
          can_transition: {
            draft: ['proposed', 'published', 'archived'],
            proposed: ['reviewed', 'archived'],
            reviewed: ['approved', 'archived'],
            approved: ['published', 'archived'],
            published: ['archived'],
            any: ['archived'],
          },
          can_create: [
            'bylaw',
            'policy',
            'resolution',
            'proclamation',
            'ordinance',
          ],
          can_edit: [
            'bylaw',
            'policy',
            'resolution',
            'proclamation',
            'ordinance',
          ],
        },
        clerk: {
          can_transition: {
            draft: ['proposed', 'published'],
            proposed: ['reviewed'],
          },
          can_create: ['bylaw', 'policy', 'resolution'],
          can_edit: ['bylaw', 'policy', 'resolution'],
        },
        council: {
          can_transition: {
            reviewed: ['approved'],
            any: ['archived'],
          },
          can_create: ['bylaw', 'policy', 'resolution'],
          can_edit: ['bylaw', 'policy', 'resolution'],
        },
        public: {
          can_transition: {},
          can_view: ['bylaw', 'policy', 'resolution'],
        },
      },
    };
  }

  /**
   * A config list, in either shape it may be stored in.
   *
   * A value is normally a plain `string[]`, but config that has been through
   * the metadata-carrying editor comes back as `{ value: string[], type, … }`.
   * Every reader has to cope with both, and this used to be written out inline
   * at ~10 sites — which is exactly how the per-record-type path could come to
   * disagree with the global one about what a list is.
   */
  private unwrapList(raw: unknown): string[] {
    return unwrapConfigList(raw);
  }

  /**
   * The transition graph that governs `recordType`.
   *
   * A type that declares its own `transitions` REPLACES the global graph
   * rather than merging with it — matching how `getAvailableStatuses` already
   * treats per-type `statuses`, and matching the spec's
   * "Department-Specific Workflows" example, which writes each type's
   * lifecycle out in full. A type that declares none inherits the global graph.
   */
  private async transitionsFor(
    recordType?: string
  ): Promise<Record<string, unknown>> {
    const config = await this.loadConfig();
    const typeTransitions = recordType
      ? config.recordTypes?.[recordType]?.transitions
      : undefined;
    return (typeTransitions ?? config.transitions ?? {}) as Record<
      string,
      unknown
    >;
  }

  /**
   * The role permissions that govern `recordType`, with the same
   * replace-not-merge rule. `RecordTypeConfig.roles` has been declared since
   * this interface was written and was never read — the same silent-no-op as
   * the transitions it sits beside, so it is honoured here too.
   */
  private async rolesFor(
    recordType?: string
  ): Promise<Record<string, RolePermissions>> {
    const config = await this.loadConfig();
    const typeRoles = recordType
      ? config.recordTypes?.[recordType]?.roles
      : undefined;
    return typeRoles ?? config.roles ?? {};
  }

  /**
   * Transition targets this role may reach from `fromStatus`, including any
   * granted by the `any` wildcard.
   */
  private roleTransitionTargets(
    roleConfig: RolePermissions,
    fromStatus: string
  ): string[] {
    if (!roleConfig.can_transition) return [];
    return [
      ...this.unwrapList(roleConfig.can_transition[fromStatus]),
      ...this.unwrapList(roleConfig.can_transition['any']),
    ];
  }

  /**
   * @param recordType - when given, the type's own workflow governs if it
   * declares one. Optional and trailing, so existing callers keep the global
   * behaviour they had.
   */
  async validateTransition(
    fromStatus: string,
    toStatus: string,
    role?: string,
    recordType?: string
  ): Promise<{ valid: boolean; reason?: string }> {
    const transitions = await this.transitionsFor(recordType);
    const allowedTransitions = this.unwrapList(transitions[fromStatus]);

    if (!allowedTransitions.includes(toStatus)) {
      const transitionsText =
        allowedTransitions.length > 0
          ? allowedTransitions.join(', ')
          : 'none (final status)';

      // Check if this might be a typo (e.g., "review" instead of "reviewed")
      const availableStatuses = await this.getAvailableStatuses(recordType);
      const similarStatus = availableStatuses.find(
        (status) =>
          status.toLowerCase().includes(toStatus.toLowerCase()) ||
          toStatus.toLowerCase().includes(status.toLowerCase())
      );

      const suggestion =
        similarStatus && similarStatus !== toStatus
          ? ` Did you mean '${similarStatus}'?`
          : '';

      return {
        valid: false,
        reason: `Transition from '${fromStatus}' to '${toStatus}' is not allowed. Allowed transitions: ${transitionsText}.${suggestion}`,
      };
    }

    // Check role permissions if role is provided
    if (role) {
      const roles = await this.rolesFor(recordType);
      const roleConfig = roles[role];
      if (!roleConfig) {
        return {
          valid: false,
          reason: `Role '${role}' not found in configuration`,
        };
      }

      const allowedForRole = this.roleTransitionTargets(roleConfig, fromStatus);

      if (!allowedForRole.includes(toStatus)) {
        return {
          valid: false,
          reason: `Role '${role}' cannot transition from '${fromStatus}' to '${toStatus}'`,
        };
      }
    }

    return { valid: true };
  }

  async validateAction(
    action: 'create' | 'edit' | 'delete' | 'view',
    recordType: string,
    role?: string
  ): Promise<{ valid: boolean; reason?: string }> {
    const config = await this.loadConfig();

    if (!role) {
      return { valid: true }; // No role restrictions
    }

    const roleConfig = config.roles[role];
    if (!roleConfig) {
      return {
        valid: false,
        reason: `Role '${role}' not found in configuration`,
      };
    }

    // If the role does not have the relevant can_* property, deny by default
    if (!Object.prototype.hasOwnProperty.call(roleConfig, `can_${action}`)) {
      return {
        valid: false,
        reason: `Role '${role}' cannot ${action} records of type '${recordType}'`,
      };
    }

    // Handle both old and new metadata formats
    let allowedTypes: string[] = [];
    const actionPermissions = roleConfig[`can_${action}`];
    if (actionPermissions) {
      if (Array.isArray(actionPermissions)) {
        allowedTypes = actionPermissions;
      } else if (
        actionPermissions &&
        typeof actionPermissions === 'object' &&
        'value' in actionPermissions
      ) {
        allowedTypes = (actionPermissions as { value?: string[] }).value || [];
      }
    }

    // If the role has specific permissions defined, check if the action is allowed
    if (allowedTypes.length > 0) {
      if (!allowedTypes.includes(recordType)) {
        return {
          valid: false,
          reason: `Role '${role}' cannot ${action} records of type '${recordType}'`,
        };
      }
    } else {
      // If no permissions are defined for this action, deny by default
      return {
        valid: false,
        reason: `Role '${role}' cannot ${action} records of type '${recordType}'`,
      };
    }

    return { valid: true };
  }

  /**
   * The set of statuses that are DESTINATIONS in the transition graph — i.e.
   * moving a record INTO one of them is a workflow-controlled transition
   * (proposed/reviewed/approved/published/archived in the shipped config).
   *
   * On its own this is NOT the set the write paths gate: see `isGatedStatus`,
   * which adds every public status. Gating only graph targets left a public
   * status that no transition reaches (`published` on a pre-2026-09-30
   * workflows.yml, `expired` on every shipped one) writable by any role.
   */
  async getControlledStatuses(): Promise<Set<string>> {
    const config = await this.loadConfig();
    const controlled = new Set<string>();
    const collect = (raw: unknown) => {
      this.unwrapList(raw).forEach((s) => controlled.add(s));
    };

    for (const raw of Object.values(config.transitions || {})) {
      collect(raw);
    }

    // Per-record-type graphs count too, and leaving them out was not merely
    // incomplete — it was a hole. The caller
    // (`assertStatusWritableByRole`) returns EARLY, skipping validation
    // entirely, for any status it does not consider controlled. So a status
    // reachable only through some type's own transition graph would have been
    // writable by any role without the transition check ever running. This is
    // a union across all types on purpose: "controlled" means "governed by a
    // transition graph somewhere", and being over-inclusive here only causes
    // MORE validation, which then answers per-type correctly.
    for (const typeConfig of Object.values(config.recordTypes || {})) {
      for (const raw of Object.values(typeConfig?.transitions || {})) {
        collect(raw);
      }
    }

    return controlled;
  }

  /**
   * Must a write that moves a record INTO `toStatus` be a valid transition
   * for the writer's role? True for every transition destination (any graph)
   * and for every public status, whether or not a transition reaches it.
   * Fail-closed: a public status with no edge into it is refused to every
   * role, rather than passing unchecked as it did before 2026-12-29.
   */
  async isGatedStatus(toStatus: string): Promise<boolean> {
    const controlled = await this.getControlledStatuses();
    return (
      controlled.has(toStatus) || this.getPublicStatuses().includes(toStatus)
    );
  }

  /** Is `status` a transition target in the graph governing `recordType`? */
  async isTransitionTarget(
    status: string,
    recordType?: string
  ): Promise<boolean> {
    return transitionTargets(await this.transitionsFor(recordType)).has(status);
  }

  /** See `computePublicReachability`. */
  async getPublicReachability(
    publicStatuses: readonly string[] = this.getPublicStatuses()
  ): Promise<PublicReachability[]> {
    return computePublicReachability(await this.loadConfig(), publicStatuses);
  }

  /**
   * can_transition grants whose edge the role's graph does not have. Such a
   * grant does nothing (validateTransition checks the graph first), which is
   * usually a sign the graph and the roles were edited apart. `any` targets
   * are checked against every destination of the graph.
   */
  async getRoleTransitionGaps(): Promise<RoleTransitionGap[]> {
    const config = await this.loadConfig();
    const scopes: Array<[string, unknown, Record<string, RolePermissions>]> = [
      ['global', config.transitions, config.roles || {}],
    ];
    for (const [type, typeConfig] of Object.entries(config.recordTypes || {})) {
      if (typeConfig?.transitions || typeConfig?.roles) {
        scopes.push([
          type,
          typeConfig.transitions ?? config.transitions,
          typeConfig.roles ?? config.roles ?? {},
        ]);
      }
    }
    const gaps: RoleTransitionGap[] = [];
    for (const [scope, transitions, roles] of scopes) {
      const graph = (transitions || {}) as Record<string, unknown>;
      const allTargets = transitionTargets(graph);
      for (const [role, roleConfig] of Object.entries(roles)) {
        const grants = (roleConfig?.can_transition || {}) as Record<
          string,
          unknown
        >;
        for (const [from, raw] of Object.entries(grants)) {
          const edges =
            from === 'any'
              ? allTargets
              : new Set(unwrapConfigList(graph[from]));
          for (const to of unwrapConfigList(raw)) {
            if (!edges.has(to)) gaps.push({ scope, role, from, to });
          }
        }
      }
    }
    return gaps;
  }

  /**
   * Log, once per manager, the graphs in which no public status other than
   * `archived` is reachable. Returns the messages (empty when none).
   */
  private warnedNoPublicTransition = false;
  async warnIfNoPublicTransition(): Promise<string[]> {
    const messages = describeMissingPublicTransitions(
      await this.getPublicReachability()
    );
    if (messages.length > 0 && !this.warnedNoPublicTransition) {
      this.warnedNoPublicTransition = true;
      const logger = getLogger();
      for (const m of messages) logger.warn(m);
    }
    return messages;
  }

  async getAvailableStatuses(recordType?: string): Promise<string[]> {
    const config = await this.loadConfig();

    if (recordType && config.recordTypes?.[recordType]?.statuses) {
      const typeStatuses = config.recordTypes[recordType].statuses!;
      if (Array.isArray(typeStatuses)) {
        return typeStatuses;
      } else if (
        typeStatuses &&
        typeof typeStatuses === 'object' &&
        'value' in typeStatuses
      ) {
        return (typeStatuses as { value?: string[] }).value || [];
      }
      return [];
    }

    // Handle both old and new metadata formats for global statuses
    if (Array.isArray(config.statuses)) {
      return config.statuses;
    } else if (
      config.statuses &&
      typeof config.statuses === 'object' &&
      'value' in config.statuses
    ) {
      return (config.statuses as { value?: string[] }).value || [];
    }

    return [];
  }

  /**
   * @param recordType - when given, the type's own workflow governs if it
   * declares one. Optional and trailing, so existing callers keep the global
   * behaviour they had.
   */
  async getAvailableTransitions(
    fromStatus: string,
    role?: string,
    recordType?: string
  ): Promise<string[]> {
    const transitions = await this.transitionsFor(recordType);
    const allTransitions = this.unwrapList(transitions[fromStatus]);

    if (!role) {
      return allTransitions;
    }

    const roles = await this.rolesFor(recordType);
    const roleConfig = roles[role];
    if (!roleConfig) {
      return [];
    }

    const roleTransitions = this.roleTransitionTargets(roleConfig, fromStatus);

    // The intersection of the graph and the role's grants. A role with no
    // grant from `fromStatus` gets nothing — this used to fall back to every
    // graph transition, listing moves validateTransition then refused.
    return allTransitions.filter((transition) =>
      roleTransitions.includes(transition)
    );
  }

  async getRoles(): Promise<string[]> {
    const config = await this.loadConfig();
    return Object.keys(config.roles);
  }
}
