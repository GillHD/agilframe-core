// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { tenantConfigSchema, type TenantConfig } from './config.js';

export interface TenantConfigVersion {
  id: string;
  etag: string;
  savedAt: number;
}

export type PortableTenantConfig = Omit<TenantConfig, 'branding'> & {
  branding: Omit<TenantConfig['branding'], 'customDomain'>;
};

/** Domain registration is managed by the verified-domain workflow. Credentials belong to the server. */
export function portableTenantConfig(config: TenantConfig): PortableTenantConfig {
  const { customDomain: _managedDomain, ...branding } = config.branding;
  return { ...config, branding };
}

export const tenantConfigSections = {
  brand: ['branding'],
  theme: ['theme'],
  palettes: ['themePalettes'],
  layout: ['layout'],
  features: ['features'],
  audio: ['audio'],
  video: ['video'],
  room: ['room'],
  limits: ['limits'],
  fallback: ['fallback'],
  access: ['security'],
  session: ['session'],
  integrations: ['integrations'],
  providers: ['providers'],
  scale: ['scale'],
  media: ['mediaProcessing'],
  billing: ['billing'],
} as const;

export type TenantConfigSection = keyof typeof tenantConfigSections;

export interface TenantConfigPart {
  section: TenantConfigSection;
  field?: string;
}

const granularSections = new Set<TenantConfigSection>(['brand', 'theme', 'layout', 'features']);
const minimizedParts = ['enabled', 'mode', 'position', 'showSelfView', 'keepControls'] as const;

const valuesMatch = (current: unknown, previous: unknown): boolean => JSON.stringify(current) === JSON.stringify(previous);

function changedTenantConfigSections(current: TenantConfig, previous: TenantConfig): TenantConfigSection[] {
  const currentPortable = portableTenantConfig(current);
  const previousPortable = portableTenantConfig(previous);
  return (Object.keys(tenantConfigSections) as TenantConfigSection[]).filter(section =>
    tenantConfigSections[section].some(field => !valuesMatch(
      field === 'themePalettes' ? (currentPortable[field] ?? []) : currentPortable[field],
      field === 'themePalettes' ? (previousPortable[field] ?? []) : previousPortable[field],
    )));
}

export function changedTenantConfigParts(current: TenantConfig, previous: TenantConfig): TenantConfigPart[] {
  return changedTenantConfigSections(current, previous).flatMap(section => {
    if (!granularSections.has(section)) return [{ section }];
    const [key] = tenantConfigSections[section];
    const live = portableTenantConfig(current)[key] as Record<string, unknown>;
    const saved = portableTenantConfig(previous)[key] as Record<string, unknown>;
    return [...new Set([...Object.keys(live), ...Object.keys(saved)])].flatMap(field => {
      if (section === 'layout' && field === 'minimized') {
        return minimizedParts
          .filter(key => !valuesMatch(current.layout.minimized[key], previous.layout.minimized[key]))
          .map(key => ({ section, field: `minimized.${key}` }));
      }
      return valuesMatch(live[field], saved[field]) ? [] : [{ section, field }];
    });
  });
}

export function restoreTenantConfigParts(
  current: TenantConfig,
  previous: TenantConfig,
  parts: readonly TenantConfigPart[],
): TenantConfig {
  if (current.tenantId !== previous.tenantId) throw new Error('config_wrong_tenant');
  const restored = { ...current };
  for (const part of parts) {
    const [key] = tenantConfigSections[part.section];
    if (part.section === 'layout' && part.field?.startsWith('minimized.')) {
      const field = minimizedParts.find(candidate => part.field === `minimized.${candidate}`);
      if (!field) throw new Error('config_unknown_field');
      restored.layout = {
        ...restored.layout,
        minimized: { ...restored.layout.minimized, [field]: previous.layout.minimized[field] },
      };
      continue;
    }
    let value: unknown = key === 'themePalettes' ? (previous[key] ?? []) : previous[key];
    if (part.field) {
      const currentFields = restored[key] as Record<string, unknown>;
      const previousFields = previous[key] as Record<string, unknown>;
      if (!granularSections.has(part.section) || (!Object.hasOwn(currentFields, part.field) && !Object.hasOwn(previousFields, part.field))) {
        throw new Error('config_unknown_field');
      }
      const next = { ...currentFields, [part.field]: previousFields[part.field] };
      if (!Object.hasOwn(previousFields, part.field)) delete next[part.field];
      value = next;
    }
    Object.assign(restored, { [key]: value });
  }
  return tenantConfigSchema.parse({
    ...restored,
    branding: { ...restored.branding, customDomain: current.branding.customDomain },
  });
}
