import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ADMIN_PERMISSIONS, checkPasswordPolicy, PANEL_USER_RE, type AdminDTO, type AdminPermission } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { badRequest, conflict, HttpError, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { confirmPassword } from '../lib/mfa.js';
import { hashPassword } from '../lib/password.js';
import { audit, iso } from '../lib/services.js';
import { router, uuidParam } from './helpers.js';

interface Row {
  id: string;
  username: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  role: 'admin' | 'staff';
  is_active: boolean;
  must_change_password: boolean;
  mfa: boolean;
  permissions: string[];
  created_at: Date;
  last_login_at: Date | null;
}

const SELECT = `SELECT u.id, u.username, u.first_name, u.last_name, u.email, u.role, u.is_active, u.must_change_password,
    u.totp_enabled_at IS NOT NULL AS mfa, u.created_at, u.last_login_at,
    COALESCE((SELECT array_agg(p.permission) FROM admin_permissions p WHERE p.user_id = u.id), '{}') AS permissions
  FROM users u WHERE u.role IN ('admin', 'staff')`;

const dto = (r: Row): AdminDTO => ({
  id: r.id,
  username: r.username,
  firstName: r.first_name,
  lastName: r.last_name,
  email: r.email,
  primary: r.role === 'admin',
  isActive: r.is_active,
  mustChangePassword: r.must_change_password,
  mfaEnabled: r.mfa,
  permissions: r.role === 'admin' ? [...ADMIN_PERMISSIONS] : ADMIN_PERMISSIONS.filter((p) => r.permissions.includes(p)),
  createdAt: iso(r.created_at)!,
  lastLoginAt: iso(r.last_login_at),
});

const name = z.string().trim().min(1, 'Escriba el nombre').max(80);
const lastName = z.string().trim().max(80).nullable();
const email = z.string().trim().email('Correo no válido').max(200);
const permissions = z.array(z.enum(ADMIN_PERMISSIONS as [AdminPermission, ...AdminPermission[]])).max(ADMIN_PERMISSIONS.length);
const currentPassword = z.string().max(256).optional();
const newPassword = z.string().min(1, 'La contraseña no puede estar vacía').max(256);

const createSchema = z
  .object({
    firstName: name,
    lastName: lastName.optional(),
    username: z.string().regex(PANEL_USER_RE, 'Usuario inválido (3-32, letras, números, . _ -)'),
    email,
    password: newPassword,
    passwordConfirm: z.string().max(256),
    isActive: z.boolean().default(true),
    mustChangePassword: z.boolean().default(true),
    permissions: permissions.default([]),
    currentPassword,
  })
  .strict();

const updateSchema = z
  .object({ firstName: name.optional(), lastName: lastName.optional(), email: email.optional(), isActive: z.boolean().optional(), permissions: permissions.optional(), currentPassword })
  .strict();

const passwordSchema = z.object({ password: newPassword, passwordConfirm: z.string().max(256), mustChangePassword: z.boolean().default(true), currentPassword }).strict();

async function setPermissions(db: Db, userId: string, wanted: readonly string[]): Promise<void> {
  await db.query('DELETE FROM admin_permissions WHERE user_id = $1', [userId]);
  for (const p of new Set(wanted)) await db.query('INSERT INTO admin_permissions (user_id, permission) VALUES ($1, $2)', [userId, p]);
}

export async function adminRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  const load = async (id: string): Promise<Row> => {
    const u = (await db.query<Row>(`${SELECT} AND u.id = $1`, [id])).rows[0];
    if (!u) throw notFound('Administrador');
    return u;
  };

  /** Una operación sensible pide otra vez la contraseña: una sesión abierta y olvidada no basta. */
  async function reauthenticate(req: FastifyRequest, value: string | undefined, action: string): Promise<void> {
    if (!value) throw new HttpError(400, 'PASSWORD_REQUIRED', 'Confirme la operación con su contraseña actual');
    try {
      await confirmPassword(db, req.user!.id, value);
    } catch (e) {
      await audit(db, req, action, req.user!.username, false, { reason: 'reautenticación fallida' });
      throw e;
    }
  }

  function checkNewPassword(password: string, confirm: string, username: string): void {
    if (password !== confirm) throw badRequest('La confirmación no coincide con la contraseña');
    const policy = checkPasswordPolicy(password, username);
    if (!policy.ok) throw badRequest(policy.errors.join('. '));
  }

  async function freeEmail(value: string, exceptId: string | null): Promise<void> {
    const taken = await db.query("SELECT 1 FROM users WHERE role IN ('admin', 'staff') AND lower(email) = lower($1) AND id IS DISTINCT FROM $2::uuid", [value, exceptId]);
    if (taken.rows.length) throw conflict('Ese correo ya lo usa otro administrador');
  }

  /** La cuenta principal no se desactiva, no se elimina ni pierde permisos desde el panel. */
  const protectPrimary = (u: Row) => {
    if (u.role === 'admin') throw conflict('La cuenta principal está protegida: no se puede desactivar, eliminar ni cambiar sus permisos');
  };

  r.get('/admins', 'users:read', async (): Promise<AdminDTO[]> => (await db.query<Row>(`${SELECT} ORDER BY u.role, lower(u.username)`)).rows.map(dto));

  r.get('/admins/:id', 'users:read', async (req) => dto(await load(uuidParam(req))));

  r.post('/admins', 'users:write', async (req, reply) => {
    const b = parse(createSchema, req.body);
    await reauthenticate(req, b.currentPassword, 'admins.create');
    checkNewPassword(b.password, b.passwordConfirm, b.username);
    await freeEmail(b.email, null);
    const hash = await hashPassword(b.password);
    let id: string;
    try {
      id = await db.transaction(async (tx) => {
        const u = await tx.query<{ id: string }>(
          `INSERT INTO users (username, email, role, password_hash, is_active, must_change_password, first_name, last_name)
           VALUES ($1,$2,'staff',$3,$4,$5,$6,$7) RETURNING id`,
          [b.username, b.email, hash, b.isActive, b.mustChangePassword, b.firstName, b.lastName || null],
        );
        await setPermissions(tx, u.rows[0]!.id, b.permissions);
        return u.rows[0]!.id;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('El nombre de usuario ya existe');
      throw e;
    }
    await audit(db, req, 'admins.create', b.username, true, { permissions: b.permissions, isActive: b.isActive });
    return reply.status(201).send(dto(await load(id)));
  });

  r.patch('/admins/:id', 'users:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(updateSchema, req.body);
    const u = await load(id);
    const before = dto(u).permissions;
    const permsChange = b.permissions !== undefined && (b.permissions.length !== before.length || b.permissions.some((p) => !before.includes(p)));
    const statusChange = b.isActive !== undefined && b.isActive !== u.is_active;
    if (permsChange || statusChange) {
      protectPrimary(u);
      await reauthenticate(req, b.currentPassword, 'admins.update');
    }
    if (b.email !== undefined) await freeEmail(b.email, id);
    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE users SET first_name = COALESCE($2, first_name), last_name = CASE WHEN $3::boolean THEN $4 ELSE last_name END,
           email = COALESCE($5, email), is_active = COALESCE($6::boolean, is_active), updated_at = now() WHERE id = $1`,
        [id, b.firstName ?? null, b.lastName !== undefined, b.lastName || null, b.email ?? null, b.isActive ?? null],
      );
      if (permsChange) await setPermissions(tx, id, b.permissions!);
    });
    if (statusChange && !b.isActive) await db.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    await audit(db, req, 'admins.update', u.username, true, {
      fields: ['firstName', 'lastName', 'email'].filter((k) => b[k as 'firstName'] !== undefined),
      ...(statusChange ? { isActive: b.isActive } : {}),
      ...(permsChange ? { added: b.permissions!.filter((p) => !before.includes(p)), removed: before.filter((p) => !b.permissions!.includes(p)) } : {}),
    });
    return dto(await load(id));
  });

  r.post('/admins/:id/password', 'users:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(passwordSchema, req.body);
    const u = await load(id);
    if (u.role === 'admin') throw conflict('La contraseña de la cuenta principal solo se cambia desde sus propios ajustes (o, en el servidor, con «dogpanel-cli reset-password»)');
    await reauthenticate(req, b.currentPassword, 'admins.password_reset');
    checkNewPassword(b.password, b.passwordConfirm, u.username);
    await db.query('UPDATE users SET password_hash = $2, must_change_password = $3, failed_attempts = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [
      id,
      await hashPassword(b.password),
      b.mustChangePassword,
    ]);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    await audit(db, req, 'admins.password_reset', u.username);
    return { ok: true };
  });

  r.del('/admins/:id/sessions', 'users:write', async (req) => {
    const u = await load(uuidParam(req));
    protectPrimary(u);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
    await audit(db, req, 'admins.sessions_revoked', u.username);
    return { ok: true };
  });

  r.del('/admins/:id', 'users:write', async (req) => {
    const u = await load(uuidParam(req));
    protectPrimary(u);
    const b = parse(z.object({ currentPassword }).strict(), req.body ?? {});
    await reauthenticate(req, b.currentPassword, 'admins.delete');
    await db.query('DELETE FROM users WHERE id = $1', [u.id]);
    await audit(db, req, 'admins.delete', u.username);
    return { ok: true };
  });
}
