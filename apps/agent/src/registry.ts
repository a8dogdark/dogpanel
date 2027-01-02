import type { AgentAction, AgentParsedParams } from '@dogpanel/shared';
import type { Ctx } from './context.js';
import * as guard from './sftp-guard.js';
import * as system from './handlers/system.js';
import * as services from './handlers/services.js';
import * as sites from './handlers/sites.js';
import * as runtime from './handlers/runtime.js';
import * as versions from './handlers/versions.js';
import * as dnsmail from './handlers/dnsmail.js';
import * as transfer from './handlers/dbtransfer.js';
import * as db from './handlers/databases.js';
import * as files from './handlers/files.js';
import * as ss from './handlers/ssl-sftp.js';
import * as backups from './handlers/backups.js';
import * as cl from './handlers/cron-logs.js';
import * as sec from './handlers/security-software.js';
import * as php from './handlers/php.js';
import * as updates from './handlers/updates.js';
import * as panel from './handlers/panel.js';
import * as webapps from './handlers/webapps.js';
import { deleteEvents, readEvents } from './operations.js';
import * as bans from './handlers/security-bans.js';

type Handler<A extends AgentAction> = (ctx: Ctx, params: AgentParsedParams<A>) => Promise<unknown>;
type Registry = { [A in AgentAction]: Handler<A> };

/**
 * Tabla de despacho: cada acción permitida → su manejador.
 * El tipo `Registry` obliga a que TODAS las acciones del protocolo estén
 * implementadas y a que no exista ninguna adicional.
 */
export const HANDLERS: Registry = {
  'agent.ping': async (ctx) => ({ pong: true, mode: ctx.config.mode, time: new Date().toISOString() }),
  'system.info': (ctx) => system.info(ctx),
  'system.metrics': () => system.metrics(),
  'services.list': (ctx) => services.list(ctx),
  'services.control': (ctx, p) => services.control(ctx, p),
  'services.diagnose': (ctx, p) => services.diagnose(ctx, p),
  'sites.apply': (ctx, p) => sites.apply(ctx, p),
  'sites.remove': (ctx, p) => sites.remove(ctx, p),
  'sites.status': (ctx, p) => sites.status(ctx, p),
  'sites.usage': (ctx, p) => sites.usage(ctx, p),
  'sites.traffic': (ctx, p) => sites.traffic(ctx, p),
  'account.apply': (ctx, p) => runtime.applySlice(ctx, p.account).then(() => ({ applied: true })),
  'dns.sync': (ctx, p) => dnsmail.dnsSync(ctx, p),
  'mail.hash': (ctx, p) => dnsmail.mailHash(ctx, p),
  'mail.sync': (ctx, p) => dnsmail.mailSync(ctx, p),
  'versions.status': (ctx) => versions.status(ctx),
  'versions.nodeInstall': (ctx, p) => versions.nodeInstall(ctx, p),
  'versions.phpInstall': (ctx, p) => versions.phpInstall(ctx, p),
  'nginx.test': (ctx) => sites.nginxTest(ctx),
  'nginx.reload': (ctx) => sites.nginxReload(ctx),
  'nginx.status': (ctx) => sites.nginxStatus(ctx),
  'sites.migrate': (ctx, p) => sites.migrate(ctx, p),
  'apps.control': (ctx, p) => sites.appControl(ctx, p),
  'updates.check': (ctx) => updates.check(ctx),
  'updates.preview': (ctx, p) => updates.preview(ctx, p),
  'updates.apply': (ctx, p) => updates.apply(ctx, p),
  'panel.status': (ctx) => panel.status(ctx),
  'panel.update': (ctx, p) => panel.update(ctx, p),
  'webapps.versions': (ctx, p) => webapps.versions(ctx, p),
  'webapps.install': (ctx, p) => webapps.install(ctx, p),
  'webapps.status': (ctx, p) => webapps.status(ctx, p),
  'webapps.update': (ctx, p) => webapps.update(ctx, p),
  'webapps.remove': (ctx, p) => webapps.remove(ctx, p),
  'php.extensions': (ctx, p) => php.extensions(ctx, p),
  'php.extensionInstall': (ctx, p) => php.extensionInstall(ctx, p),
  'php.probe': (ctx, p) => php.probe(ctx, p),
  'db.tableCount': (ctx, p) => db.tableCount(ctx, p),
  'files.fixPermissions': (ctx, p) => files.fixPermissions(ctx, p),
  'apps.install': (ctx, p) => sites.appInstall(ctx, p),
  'apps.build': (ctx, p) => sites.appBuild(ctx, p),
  'db.status': (ctx) => db.status(ctx),
  'db.list': (ctx, p) => db.list(ctx, p),
  'db.create': (ctx, p) => db.create(ctx, p),
  'db.drop': (ctx, p) => db.drop(ctx, p),
  'db.userCreate': (ctx, p) => db.userCreate(ctx, p),
  'db.userDrop': (ctx, p) => db.userDrop(ctx, p),
  'db.userPassword': (ctx, p) => db.userPassword(ctx, p),
  'db.grant': (ctx, p) => db.grant(ctx, p),
  'db.revoke': (ctx, p) => db.revoke(ctx, p),
  'db.export': (ctx, p) => transfer.exportFile(ctx, p),
  'db.import': (ctx, p) => transfer.importFile(ctx, p),
  'files.list': (ctx, p) => files.list(ctx, p),
  'files.read': (ctx, p) => files.read(ctx, p),
  'files.write': (ctx, p) => files.write(ctx, p),
  'files.probe': (ctx, p) => files.probe(ctx, p),
  'files.measure': (ctx, p) => files.measure(ctx, p),
  'files.mkdir': (ctx, p) => files.mkdir(ctx, p),
  'files.rename': (ctx, p) => files.rename(ctx, p),
  'files.delete': (ctx, p) => files.remove(ctx, p),
  'files.chmod': (ctx, p) => files.chmod(ctx, p),
  'files.copy': (ctx, p) => files.copy(ctx, p),
  'files.move': (ctx, p) => files.move(ctx, p),
  'files.extract': (ctx, p) => files.extract(ctx, p),
  'files.extractProgress': (ctx, p) => files.extractProgress(ctx, p),
  'files.save': (ctx, p) => files.save(ctx, p),
  'ssl.issue': (ctx, p) => ss.sslIssue(ctx, p),
  'ssl.renew': (ctx) => ss.sslRenew(ctx),
  'ssl.status': (ctx, p) => ss.sslStatus(ctx, p),
  'ssl.custom': (ctx, p) => ss.sslCustom(ctx, p),
  'sftp.create': (ctx, p) => ss.sftpCreate(ctx, p),
  'sftp.delete': (ctx, p) => ss.sftpDelete(ctx, p),
  'sftp.password': (ctx, p) => ss.sftpPassword(ctx, p),
  'sftp.setEnabled': (ctx, p) => ss.sftpSetEnabled(ctx, p),
  'sftp.guard': (ctx, p) => guard.configure(ctx, p),
  'backup.create': (ctx, p) => backups.create(ctx, p),
  'backup.verify': (ctx, p) => backups.verify(ctx, p),
  'backup.restore': (ctx, p) => backups.restore(ctx, p),
  'backup.delete': (ctx, p) => backups.remove(ctx, p),
  'cron.sync': (ctx, p) => cl.cronSync(ctx, p),
  'cron.history': (ctx, p) => cl.cronHistory(ctx, p),
  'logs.sources': (ctx) => cl.logSources(ctx),
  'logs.read': (ctx, p) => cl.logRead(ctx, p),
  'security.firewall': (ctx) => sec.firewall(ctx),
  'security.firewallAllow': (ctx, p) => sec.firewallAllow(ctx, p),
  'security.firewallRemove': (ctx, p) => sec.firewallRemove(ctx, p),
  'security.ports': (ctx) => sec.ports(ctx),
  'security.fail2ban': (ctx) => bans.state(ctx),
  'security.ban': (ctx, p) => bans.ban(ctx, p),
  'security.unban': (ctx, p) => bans.unban(ctx, p),
  'security.trusted': (ctx, p) => bans.setTrusted(ctx, p),
  'security.blocks': (ctx, p) => bans.blocks(ctx, p),
  'logs.clear': (ctx, p) => cl.logTruncate(ctx, p),
  'logs.deleteLines': (ctx, p) => cl.logDeleteLines(ctx, p),
  'ops.delete': (ctx, p) => deleteEvents(ctx.config.stateDir, p.operationIds),
  'system.boot': (ctx) => system.boot(ctx),
  'system.reboot': (ctx) => system.reboot(ctx),
  'software.detect': (ctx) => sec.softwareDetect(ctx),
  'ops.read': (ctx, p) => readEvents(ctx.config.stateDir, p.operationId, p.after),
  'software.install': (ctx, p) => sec.softwareInstall(ctx, p),
};

/** Acciones de solo lectura (no se registran en auditoría para no saturarla). */
export const READ_ONLY_ACTIONS = new Set<AgentAction>([
  'agent.ping', 'panel.status', 'updates.check', 'updates.preview', 'webapps.versions', 'webapps.status', 'php.extensions', 'php.probe', 'db.tableCount', 'system.info', 'system.metrics', 'services.list', 'services.diagnose', 'sites.status', 'sites.usage', 'sites.traffic', 'versions.status', 'mail.hash',
  'nginx.test', 'nginx.status', 'db.status', 'db.list', 'files.list', 'files.read', 'files.probe', 'files.measure', 'files.extractProgress', 'sftp.guard', 'ssl.status',
  'backup.verify', 'cron.history', 'logs.sources', 'logs.read', 'security.firewall', 'security.ports',
  'security.fail2ban', 'security.blocks', 'system.boot', 'software.detect', 'ops.read',
]);
