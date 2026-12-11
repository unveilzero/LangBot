/**
 * Loads the plugin manifest and its component manifests from disk and builds
 * the `plugin_container` payload that `register_plugin` sends to the Runtime.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { isJsonObject, type JsonObject } from './connection.js';

/** The Runtime marks manifests of a plugin that registers itself with this owner. */
const MANIFEST_OWNER = 'builtin';

export interface ComponentDescriptor {
  kind: string;
  name: string;
  wire: JsonObject;
}

export interface PluginDescriptor {
  author: string;
  name: string;
  wire: JsonObject;
  components: ComponentDescriptor[];
}

function readManifest(root: string, relPath: string): { manifest: JsonObject; name: string; kind: string } {
  const manifest: unknown = parse(readFileSync(path.join(root, relPath), 'utf8'));
  if (!isJsonObject(manifest)) throw new Error(`${relPath} is not a YAML mapping`);
  for (const key of ['apiVersion', 'kind', 'metadata', 'spec']) {
    if (!(key in manifest)) throw new Error(`${relPath} has no "${key}"`);
  }
  const { metadata, kind } = manifest;
  if (!isJsonObject(metadata) || typeof metadata.name !== 'string' || typeof kind !== 'string') {
    throw new Error(`${relPath} needs a string "kind" and a string "metadata.name"`);
  }
  return { manifest, name: metadata.name, kind };
}

function componentPaths(root: string, spec: unknown): string[] {
  if (!isJsonObject(spec) || !isJsonObject(spec.components)) return [];
  const paths: string[] = [];
  for (const [kind, group] of Object.entries(spec.components)) {
    if (!isJsonObject(group) || !Array.isArray(group.fromDirs)) {
      throw new Error(`spec.components.${kind} needs a "fromDirs" list`);
    }
    for (const dir of group.fromDirs) {
      if (!isJsonObject(dir) || typeof dir.path !== 'string') {
        throw new Error(`spec.components.${kind}.fromDirs needs entries with a string "path"`);
      }
      const names = readdirSync(path.join(root, dir.path)).filter((name) => name.endsWith('.yaml'));
      for (const name of names.sort()) paths.push(path.posix.join(dir.path, name));
    }
  }
  return paths;
}

export function loadPlugin(root: string): PluginDescriptor {
  const plugin = readManifest(root, 'manifest.yaml');
  if (plugin.kind !== 'Plugin') throw new Error('manifest.yaml must have kind "Plugin"');
  const metadata = plugin.manifest.metadata as JsonObject;
  if (typeof metadata.author !== 'string' || metadata.author === '') {
    throw new Error('manifest.yaml needs "metadata.author"');
  }
  const components = componentPaths(root, plugin.manifest.spec).map((relPath) => {
    const component = readManifest(root, relPath);
    return {
      kind: component.kind,
      name: component.name,
      wire: { owner: MANIFEST_OWNER, manifest: component.manifest, rel_path: relPath },
    };
  });
  return {
    author: metadata.author,
    name: plugin.name,
    wire: { owner: MANIFEST_OWNER, manifest: plugin.manifest, rel_path: 'manifest.yaml' },
    components,
  };
}
