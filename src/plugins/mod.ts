/**
 * @module plugins
 *
 * Plugin loading, resolution, and management for deno-dist.
 * Supports built-in plugins, external plugins, and custom scripts.
 */

import { isPhaseId, PHASE_IDS } from "../generated_types.ts";
import type {
  DistributionConfig,
  InlinePluginConfig,
  PhaseId,
  Plugin,
  PluginContext,
  PluginMetadata,
  PluginPhaseResult,
  PluginReference,
  ReleaseContext,
  ReleaseResult,
  SetupContext,
  SetupResult,
} from "../types.ts";
import { getPluginPhases, PluginError } from "../types.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Resolved plugin ready for execution.
 */
export interface ResolvedPlugin {
  /** Plugin instance */
  readonly plugin: Plugin;
  /** Plugin configuration */
  readonly config: InlinePluginConfig;
  /** Whether this is the @this placeholder for custom scripts */
  readonly isThis: boolean;
}

/**
 * Plugin registry for built-in and loaded plugins.
 */
export interface PluginRegistry {
  /** Registered plugins by ID */
  readonly plugins: Map<string, Plugin>;
}

/**
 * Plugin validation result.
 */
export interface PluginValidationResult {
  /** Whether the plugin is valid */
  readonly valid: boolean;
  /** Validation errors */
  readonly errors: readonly string[];
  /** Validation warnings */
  readonly warnings: readonly string[];
}

// =============================================================================
// Plugin Registry
// =============================================================================

/** Global plugin registry */
const registry: PluginRegistry = {
  plugins: new Map(),
};

/** Memoized plugin load promises to avoid duplicate imports */
const loadPromises = new Map<string, Promise<Plugin>>();

/**
 * Register a plugin in the global registry.
 *
 * @param plugin Plugin to register
 */
export function registerPlugin(plugin: Plugin): void {
  registry.plugins.set(plugin.metadata.id, plugin);
}

/**
 * Get a plugin from the registry by ID.
 *
 * @param id Plugin ID
 * @returns Plugin or undefined
 */
export function getPlugin(id: string): Plugin | undefined {
  return registry.plugins.get(id);
}

/**
 * List all registered plugin IDs.
 *
 * @returns Array of plugin IDs
 */
export function listPlugins(): readonly string[] {
  return [...registry.plugins.keys()];
}

/**
 * Clear the plugin registry and load cache.
 * Useful for testing.
 */
export function clearPluginCache(): void {
  registry.plugins.clear();
  loadPromises.clear();
  // Note: builtinPluginCache is intentionally not cleared as built-in plugins are immutable
}

// =============================================================================
// Plugin Validation
// =============================================================================

/**
 * Validate that a plugin has the required structure.
 */
function validatePluginMetadata(metadata: unknown): metadata is PluginMetadata {
  if (!metadata || typeof metadata !== "object") {
    return false;
  }
  const m = metadata as Record<string, unknown>;
  return (
    typeof m.id === "string" &&
    m.id.length > 0 &&
    typeof m.name === "string" &&
    typeof m.version === "string"
  );
}

/**
 * Check if an object is a valid plugin.
 */
function isValidPlugin(obj: unknown): obj is Plugin {
  if (!obj || typeof obj !== "object") {
    return false;
  }
  const plugin = obj as Record<string, unknown>;

  // Must have valid metadata
  if (!validatePluginMetadata(plugin.metadata)) {
    return false;
  }

  // If phase methods exist, they must be functions
  for (const phase of PHASE_IDS) {
    if (phase in plugin && typeof plugin[phase] !== "function") {
      return false;
    }
  }

  return true;
}

/**
 * Perform detailed validation of a plugin.
 */
export function validatePlugin(plugin: Plugin): PluginValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Validate metadata
  const meta = plugin.metadata;

  if (!meta.id || typeof meta.id !== "string") {
    errors.push("Plugin metadata must have a non-empty 'id' string");
  } else if (!/^[a-z][a-z0-9-]*[a-z0-9]$|^[a-z]$|^@this$/.test(meta.id)) {
    warnings.push(`Plugin ID '${meta.id}' does not follow kebab-case convention`);
  }

  if (!meta.name || typeof meta.name !== "string") {
    errors.push("Plugin metadata must have a non-empty 'name' string");
  }

  if (!meta.version || typeof meta.version !== "string") {
    errors.push("Plugin metadata must have a 'version' string");
  }

  if (!meta.description || typeof meta.description !== "string") {
    warnings.push("Plugin should have a 'description' string");
  }

  if (!meta.targetRuntime) {
    warnings.push("Plugin should specify a 'targetRuntime'");
  }

  // Validate phases
  const implementedPhases = getPluginPhases(plugin);
  if (implementedPhases.length === 0) {
    warnings.push("Plugin does not implement any phases");
  }

  // Validate declared phases match implemented phases
  if (meta.phases) {
    for (const phase of meta.phases) {
      if (!isPhaseId(phase)) {
        errors.push(`Invalid phase '${phase}' in metadata.phases`);
      } else if (!implementedPhases.includes(phase)) {
        warnings.push(`Plugin declares phase '${phase}' but does not implement it`);
      }
    }
  }

  // Validate dependencies
  if (meta.dependencies) {
    if (!Array.isArray(meta.dependencies)) {
      errors.push("Plugin metadata.dependencies must be an array");
    } else {
      for (const dep of meta.dependencies) {
        if (typeof dep !== "string") {
          errors.push("Plugin dependency must be a string");
        }
      }
    }
  }

  // Validate conflicts
  if (meta.conflicts) {
    if (!Array.isArray(meta.conflicts)) {
      errors.push("Plugin metadata.conflicts must be an array");
    } else {
      for (const conflict of meta.conflicts) {
        if (typeof conflict !== "string") {
          errors.push("Plugin conflict must be a string");
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Check for conflicts between plugins.
 */
export function checkPluginConflicts(plugins: readonly Plugin[]): readonly string[] {
  const conflicts: string[] = [];
  const pluginIds = new Set(plugins.map((p) => p.metadata.id));

  for (const plugin of plugins) {
    const meta = plugin.metadata;
    if (meta.conflicts) {
      for (const conflictId of meta.conflicts) {
        if (pluginIds.has(conflictId)) {
          conflicts.push(
            `Plugin '${meta.id}' conflicts with '${conflictId}' but both are enabled`,
          );
        }
      }
    }
  }

  return conflicts;
}

// =============================================================================
// Built-in Plugin Loading
// =============================================================================

/** Built-in plugin IDs for fast lookup */
const BUILTIN_PLUGIN_IDS = new Set([
  "deno-to-node",
  "deno-to-bun",
  "deno-passthrough",
  // Lifecycle plugins
  "github-actions",
  "github-release",
  "jsr-publish",
  "npm-publish",
]);

/** Cached built-in plugin imports - lazy loaded */
const builtinPluginCache = new Map<string, Plugin>();

/**
 * Check if a plugin ID is a built-in plugin.
 */
export function isBuiltinPlugin(id: string): boolean {
  return BUILTIN_PLUGIN_IDS.has(id);
}

/**
 * Load a built-in plugin by ID.
 * Uses lazy loading with caching to avoid re-importing.
 */
async function loadBuiltinPlugin(id: string): Promise<Plugin | undefined> {
  // Check cache first
  const cached = builtinPluginCache.get(id);
  if (cached) {
    return cached;
  }

  let plugin: Plugin | undefined;

  switch (id) {
    case "deno-to-node":
      plugin = (await import("./deno_to_node.ts")).default;
      break;
    case "deno-to-bun":
      plugin = (await import("./deno_to_bun.ts")).default;
      break;
    case "deno-passthrough":
      plugin = (await import("./deno_passthrough.ts")).default;
      break;
    case "github-actions":
      plugin = (await import("./github_actions.ts")).default;
      break;
    // Lifecycle plugins to be implemented
    case "github-release":
    case "jsr-publish":
    case "npm-publish":
      // These plugins don't exist yet - return undefined
      // They'll be created later
      return undefined;
  }

  // Cache the loaded plugin
  if (plugin) {
    builtinPluginCache.set(id, plugin);
  }

  return plugin;
}

// =============================================================================
// Plugin Loading
// =============================================================================

/**
 * Load a plugin by ID or path.
 * Results are memoized to avoid duplicate imports.
 *
 * @param id Plugin ID or file path
 * @returns Loaded plugin
 * @throws PluginError if plugin cannot be loaded
 */
export async function loadPlugin(id: string): Promise<Plugin> {
  // Check registry first (already loaded)
  const registered = registry.plugins.get(id);
  if (registered) {
    return registered;
  }

  // Check for in-flight load promise (deduplication)
  const existingPromise = loadPromises.get(id);
  if (existingPromise) {
    return existingPromise;
  }

  // Create and cache the load promise
  const loadPromise = doLoadPlugin(id);
  loadPromises.set(id, loadPromise);

  try {
    const plugin = await loadPromise;
    registerPlugin(plugin);
    return plugin;
  } catch (error) {
    // Remove failed promise from cache
    loadPromises.delete(id);
    throw error;
  }
}

/**
 * Internal plugin loading implementation.
 */
async function doLoadPlugin(id: string): Promise<Plugin> {
  // Check for built-in plugins
  if (isBuiltinPlugin(id)) {
    const builtin = await loadBuiltinPlugin(id);
    if (builtin) {
      return builtin;
    }
    // If built-in plugin not found (not implemented yet), fall through
    throw new PluginError(
      `Built-in plugin "${id}" is not yet implemented`,
      id,
    );
  }

  // Try to load as external module
  try {
    const module = await import(id);
    const plugin = module.default ?? module;

    if (!isValidPlugin(plugin)) {
      throw new PluginError(
        `Module "${id}" does not export a valid plugin. ` +
          "Plugins must have a metadata object with id, name, and version fields.",
        id,
      );
    }

    return plugin;
  } catch (error) {
    if (error instanceof PluginError) {
      throw error;
    }
    throw new PluginError(
      `Failed to load plugin "${id}": ${String(error)}`,
      id,
    );
  }
}

// =============================================================================
// Plugin Resolution
// =============================================================================

/**
 * Resolve plugin references to loaded plugins with proper ordering.
 *
 * The @this keyword is used to indicate where custom scripts should run
 * in the plugin execution order.
 *
 * @param references Plugin references from configuration
 * @param distConfig Distribution configuration (for custom script paths)
 * @returns Resolved plugins in execution order
 */
export async function resolvePlugins(
  references: readonly PluginReference[] | undefined,
  distConfig: DistributionConfig,
): Promise<readonly ResolvedPlugin[]> {
  const hasCustomScripts = distConfig.preprocess ||
    distConfig.transform ||
    distConfig.postprocess ||
    distConfig.setup ||
    distConfig.release;

  if (!references || references.length === 0) {
    // If no plugins specified but custom scripts exist, run them
    if (hasCustomScripts) {
      return [createThisPlugin(distConfig)];
    }
    return [];
  }

  // Normalize all references first
  const normalized = references.map(normalizeReference);

  // Filter out disabled plugins
  const enabled = normalized.filter((c) => c.enabled !== false);

  // Identify plugins that need loading (not @this)
  const pluginsToLoad = enabled
    .filter((c) => c.id !== "@this")
    .map((c) => c.id);

  // Deduplicate plugin IDs
  const uniquePluginIds = [...new Set(pluginsToLoad)];

  // Load all unique plugins in parallel
  const loadedPlugins = await Promise.all(
    uniquePluginIds.map((id) => loadPlugin(id)),
  );

  // Create a map for quick lookup
  const pluginMap = new Map<string, Plugin>();
  uniquePluginIds.forEach((id, i) => {
    pluginMap.set(id, loadedPlugins[i]);
  });

  // Check for conflicts
  const conflicts = checkPluginConflicts(loadedPlugins);
  if (conflicts.length > 0) {
    throw new PluginError(
      `Plugin conflicts detected:\n${conflicts.join("\n")}`,
      "plugin-resolution",
    );
  }

  // Build resolved array maintaining order
  return enabled.map((config) => {
    if (config.id === "@this") {
      return createThisPlugin(distConfig);
    }
    return {
      plugin: pluginMap.get(config.id)!,
      config,
      isThis: false,
    };
  });
}

/**
 * Normalize a plugin reference to an InlinePluginConfig.
 */
function normalizeReference(ref: PluginReference): InlinePluginConfig {
  if (typeof ref === "string") {
    return { id: ref };
  }
  return ref;
}

/**
 * Create a resolved plugin for @this (custom scripts).
 */
function createThisPlugin(distConfig: DistributionConfig): ResolvedPlugin {
  return {
    plugin: createCustomScriptPlugin(distConfig),
    config: { id: "@this" },
    isThis: true,
  };
}

/**
 * Create a plugin wrapper for custom scripts.
 */
function createCustomScriptPlugin(distConfig: DistributionConfig): Plugin {
  // Determine which phases are implemented
  const phases: readonly PhaseId[] = [
    ...(distConfig.preprocess ? ["preprocess" as const] : []),
    ...(distConfig.transform ? ["transform" as const] : []),
    ...(distConfig.postprocess ? ["postprocess" as const] : []),
    ...(distConfig.setup ? ["setup" as const] : []),
    ...(distConfig.release ? ["release" as const] : []),
  ];

  const metadata: PluginMetadata = {
    id: "@this",
    name: "Custom Scripts",
    version: "0.0.0",
    description: "User-defined preprocess/transform/postprocess/setup/release scripts",
    targetRuntime: distConfig.runtime,
    phases,
  };

  return {
    metadata,
    preprocess(context: PluginContext): Promise<PluginPhaseResult> {
      if (!distConfig.preprocess) {
        return Promise.resolve({ success: true });
      }
      return runCustomScript(distConfig.preprocess, "preprocess", context);
    },
    transform(context: PluginContext): Promise<PluginPhaseResult> {
      if (!distConfig.transform) {
        return Promise.resolve({ success: true });
      }
      return runCustomScript(distConfig.transform, "transform", context);
    },
    postprocess(context: PluginContext): Promise<PluginPhaseResult> {
      if (!distConfig.postprocess) {
        return Promise.resolve({ success: true });
      }
      return runCustomScript(distConfig.postprocess, "postprocess", context);
    },
    setup(context: SetupContext): Promise<SetupResult> {
      if (!distConfig.setup) {
        return Promise.resolve({ success: true });
      }
      return runCustomSetupScript(distConfig.setup, context);
    },
    release(context: ReleaseContext): Promise<ReleaseResult> {
      if (!distConfig.release) {
        return Promise.resolve({ success: true });
      }
      return runCustomReleaseScript(distConfig.release, context);
    },
  };
}

/**
 * Run one named export of a user's script, and time it.
 *
 * Three copies of this existed, one per phase, differing in the export they
 * looked for and the words in the error. Each carried the same normalisation:
 * an object result is passed through with a duration attached, anything else
 * counts as a bare success. Three copies meant three places for that
 * normalisation to drift, and the phase that drifted would be the one nobody
 * ran.
 *
 * @param scriptPath The module to import.
 * @param exportName The function that module is expected to export.
 * @param context Whatever that function is called with.
 * @param what How to name the script in an error, e.g. "custom setup script".
 */
async function runScriptExport<T>(
  scriptPath: string,
  exportName: string,
  context: unknown,
  what: string,
): Promise<T> {
  const startTime = Date.now();
  try {
    const module = await import(scriptPath);
    const handler = module[exportName] ?? module.default?.[exportName];

    if (typeof handler !== "function") {
      return {
        success: false,
        error: `Script "${scriptPath}" does not export a "${exportName}" function`,
        durationMs: Date.now() - startTime,
      } as unknown as T;
    }

    const result = await handler(context);
    const durationMs = Date.now() - startTime;

    // An object result is the handler's own answer, with the time added. Any
    // other return is read as "it finished and said nothing", not as a failure.
    if (typeof result === "object" && result !== null) {
      return { ...result, durationMs } as T;
    }
    return { success: true, durationMs } as unknown as T;
  } catch (error) {
    return {
      success: false,
      error: `Failed to run ${what} "${scriptPath}": ${String(error)}`,
      durationMs: Date.now() - startTime,
    } as unknown as T;
  }
}

/** Run a custom script for a build phase. */
function runCustomScript(
  scriptPath: string,
  phase: "preprocess" | "transform" | "postprocess",
  context: PluginContext,
): Promise<PluginPhaseResult> {
  return runScriptExport<PluginPhaseResult>(
    scriptPath,
    phase,
    context,
    "custom script",
  );
}

/** Run a custom setup script. */
function runCustomSetupScript(
  scriptPath: string,
  context: SetupContext,
): Promise<SetupResult> {
  return runScriptExport<SetupResult>(
    scriptPath,
    "setup",
    context,
    "custom setup script",
  );
}

/** Run a custom release script. */
function runCustomReleaseScript(
  scriptPath: string,
  context: ReleaseContext,
): Promise<ReleaseResult> {
  return runScriptExport<ReleaseResult>(
    scriptPath,
    "release",
    context,
    "custom release script",
  );
}

// =============================================================================
// Exports
// =============================================================================

export type { Plugin, PluginContext, PluginMetadata, PluginPhaseResult };

// A consumer configuring a plugin needs to name what it accepts. These were
// exported from their own modules and reachable from nowhere, so the options
// were public in principle and unspellable in practice.
export type { DenoPassthroughOptions } from "./deno_passthrough.ts";
export type { DenoToBunOptions } from "./deno_to_bun.ts";
export type { DenoToNodeOptions, DenoToNodeShims } from "./deno_to_node.ts";
export type { GitHubActionsOptions } from "./github_actions.ts";
export type { DerivedDependencies, DeriveOptions } from "./utils.ts";
