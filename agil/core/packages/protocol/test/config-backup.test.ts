// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { changedTenantConfigParts, restoreTenantConfigParts } from '../src/config-backup.js';
import { defaultConfig, tenantConfigPatchSchema } from '../src/config.js';

test('restoring selected fields preserves the current tenant, managed domain and other draft edits', () => {
  const current = defaultConfig({ tenantId: 'company' });
  current.branding.customDomain = 'current.example.test';
  current.branding.productName = 'New';
  current.theme.colors.primary = '#123456';
  const previous = structuredClone(current);
  previous.branding.customDomain = 'previous.example.test';
  previous.branding.productName = 'Old';
  previous.theme.colors.primary = '#987654';
  const palette = { id: randomUUID(), name: 'Previous theme', colors: previous.theme.colors };
  previous.themePalettes = [palette];
  const changed = changedTenantConfigParts(current, previous);
  assert.deepEqual(changed, [{ section: 'brand', field: 'productName' }, { section: 'theme', field: 'colors' }, { section: 'palettes' }]);
  const restored = restoreTenantConfigParts(current, previous, changed.slice(1));
  assert.equal(restored.branding.productName, 'New');
  assert.equal(restored.branding.customDomain, 'current.example.test');
  assert.equal(restored.theme.colors.primary, '#987654');
  assert.deepEqual(restored.themePalettes, [palette]);
  assert.throws(() => restoreTenantConfigParts(current, { ...previous, tenantId: 'other' }, changed), /config_wrong_tenant/);
});

test('palette replacement validates complete colors, unique IDs and normalized names', () => {
  const config = defaultConfig();
  const palette = { id: randomUUID(), name: 'Company', colors: config.theme.colors };
  assert.equal(tenantConfigPatchSchema.safeParse({ themePalettes: [palette] }).success, true);
  assert.equal(tenantConfigPatchSchema.safeParse({ themePalettes: [palette, { ...palette, name: 'Different' }] }).success, false);
  assert.equal(tenantConfigPatchSchema.safeParse({ themePalettes: [palette, { ...palette, id: randomUUID(), name: 'ＣＯＭＰＡＮＹ' }] }).success, false);
  assert.equal(tenantConfigPatchSchema.safeParse({ themePalettes: [{ ...palette, colors: {} }] }).success, false);
});
