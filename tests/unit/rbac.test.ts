import { describe, expect, it } from 'vitest';
import { can, PERMISSIONS, permissionsFor } from '@dogpanel/shared';

describe('RBAC', () => {
  it('admin tiene todos los permisos', () => expect(permissionsFor('admin').length).toBe(PERMISSIONS.length));
  it('operator no gestiona usuarios, firewall ni software', () => {
    expect(can('operator', 'sites:write')).toBe(true);
    expect(can('operator', 'users:write')).toBe(false);
    expect(can('operator', 'users:read')).toBe(false);
    expect(can('operator', 'security:write')).toBe(false);
    expect(can('operator', 'software:write')).toBe(false);
    expect(can('operator', 'backups:restore')).toBe(false);
  });
  it('viewer solo lectura', () => {
    for (const p of permissionsFor('viewer')) expect(p.endsWith(':read')).toBe(true);
    expect(can('viewer', 'audit:read')).toBe(false);
  });
});
