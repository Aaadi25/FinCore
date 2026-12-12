import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
import { config } from '../../config/index.js';

export interface PromptTemplate {
  id: string;
  version: string;
  owner: string;
  status: string;
  system: string;
  user_template?: string;
  model_params?: { temperature?: number; max_output_tokens?: number };
}

const dir = () => process.env.PROMPTS_DIR ?? resolve(process.cwd(), '../../prompts');

/** Resolve active prompt version: emergency override env > registry for NODE_ENV. Only approved versions load. */
export function loadPrompt(id: string): PromptTemplate {
  const registry = YAML.parse(readFileSync(join(dir(), 'registry.yaml'), 'utf8'));
  const entry = registry[id];
  if (!entry) throw new Error(`Unknown prompt ${id}`);
  const override = process.env[`PROMPT_OVERRIDE_${id.replace(/\W/g, '_').toUpperCase()}`];
  const version = override ?? entry[config.NODE_ENV] ?? entry.production;
  if (!entry.approved.includes(version)) throw new Error(`Prompt ${id}@${version} is not approved`);
  const [group, name] = id.split('.');
  const file = join(dir(), group, `${name}.${version}.yaml`);
  if (!existsSync(file)) throw new Error(`Prompt file missing: ${file}`);
  const p = YAML.parse(readFileSync(file, 'utf8')) as PromptTemplate;
  if (p.id !== id || p.version !== version) throw new Error(`Prompt file ${file} header mismatch`);
  return p;
}

export function render(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');
}
