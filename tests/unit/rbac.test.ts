import { describe, expect, it } from 'vitest';
import { can, PERMISSIONS, permissionsFor } from '@dogpanel/shared';

describe('RBAC', () => {
  it('admin tiene todos los permisos del servidor (salvo el del titular de cuenta)', () => {
    expect(permissionsFor('admin').length).toBe(PERMISSIONS.length - 1);
    expect(can('admin', 'my:use')).toBe(false);
    expect(can('admin', 'accounts:write')).toBe(true);
    expect(can('admin', 'plans:write')).toBe(true);
  });
  it('operator no gestiona usuarios, firewall, software, cuentas ni planes', () => {
    expect(can('operator', 'sites:write')).toBe(true);
    expect(can('operator', 'users:write')).toBe(false);
    expect(can('operator', 'users:read')).toBe(false);
    expect(can('operator', 'security:write')).toBe(false);
    expect(can('operator', 'software:write')).toBe(false);
    expect(can('operator', 'backups:restore')).toBe(false);
    expect(can('operator', 'accounts:read')).toBe(false);
    expect(can('operator', 'plans:write')).toBe(false);
  });
  it('viewer solo lectura', () => {
    for (const p of permissionsFor('viewer')) expect(p.endsWith(':read')).toBe(true);
    expect(can('viewer', 'audit:read')).toBe(false);
    expect(can('viewer', 'accounts:read')).toBe(false);
  });
  it('client solo recibe permisos de su propia cuenta y ninguno de administración', () => {
    expect(can('client', 'my:use')).toBe(true);
    expect(can('client', 'sites:write')).toBe(true);
    // Cada cliente arranca y detiene SUS aplicaciones (la API comprueba la propiedad).
    expect(can('client', 'apps:control')).toBe(true);
    for (const p of [
      'dashboard:read', 'users:read', 'users:write', 'accounts:read', 'accounts:write', 'plans:read', 'plans:write',
      'security:read', 'security:write', 'services:read', 'services:control', 'software:read', 'software:write',
      'webserver:read', 'webserver:write', 'logs:read', 'audit:read', 'ssl:renew',
      'backups:restore', 'settings:write',
    ] as const) {
      expect(can('client', p), p).toBe(false);
    }
  });
});
