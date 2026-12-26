import type { OperationEvent, OperationStage } from '@dogpanel/shared';
import type { Operation } from './operations.js';

/**
 * Interpreta la salida real de APT, DNF y installer/component.sh. Solo asigna etapa y
 * porcentaje cuando la propia línea lo dice: no se estima nada.
 */
export interface ParsedLine {
  message: string;
  level: OperationEvent['level'];
  stage?: OperationStage;
  percent?: number;
}

export function parseLine(raw: string): ParsedLine | null {
  const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '').trimEnd();
  if (!line.trim()) return null;
  const as = (stage?: OperationStage, level: OperationEvent['level'] = 'output', message = line): ParsedLine => ({ message, level, ...(stage ? { stage } : {}) });

  // APT::Status-Fd: porcentajes que calcula el propio APT.
  const status = /^(dlstatus|pmstatus|pmerror|pmconffile):([^:]*(?::[a-z0-9]+)?):(\d+(?:\.\d+)?):(.*)$/.exec(line);
  if (status) {
    const [, kind, , percent, text] = status as unknown as [string, string, string, string, string];
    const stage: OperationStage = kind === 'dlstatus' ? 'downloading' : /^(Configuring|Preparing to configure|Installed|Running)/.test(text) ? 'configuring' : 'installing';
    if (kind === 'pmerror') return { message: text, level: 'error' };
    return { message: text, level: 'info', stage, percent: Math.min(100, Math.floor(Number(percent))) };
  }

  // Órdenes y avisos de component.sh.
  if (line.startsWith('+ ')) {
    const cmd = line.slice(2);
    if (/^(env .* )?(dnf|apt-get)\b/.test(cmd)) return as('installing', 'info');
    if (/^curl\b/.test(cmd)) return as('downloading', 'info');
    if (/^systemctl (enable|start|restart|reload)\b/.test(cmd)) return as('starting', 'info');
    return as('configuring', 'info');
  }
  if (line.startsWith('✖')) return as(undefined, 'error');
  if (line.startsWith('⚠')) return as(undefined, 'warn');
  if (line.startsWith('›') || line.startsWith('✔')) return as(undefined, 'info');

  // Errores de APT, dpkg, DNF y rpm.
  if (/^(E: |dpkg: error|Error:|error:)|scriptlet failed|failed to exec scriptlet|No match for argument|Unable to find a match/.test(line)) return as(undefined, 'error');
  if (/^(W: |dpkg: warning|warning:)/.test(line)) return as(undefined, 'warn');

  if (/Waiting for process with pid|Waiting for cache lock/.test(line)) return as('waiting', 'warn');
  if (/^(Get:\d+ |Hit:\d+ |Ign:\d+ |Downloading Packages|\(\d+\/\d+\): |\[(MIRROR|FAILED)\])/.test(line)) return as('downloading');
  if (/^(Unpacking |Selecting previously|Preparing to unpack|Running transaction|\s+(Installing|Upgrading|Reinstalling|Obsoleting|Erasing|Preparing)\s*:)/.test(line)) return as('installing');
  if (/^(Setting up |Processing triggers|Created symlink|\s+Running scriptlet\s*:)/.test(line)) return as('configuring');
  if (/^\s+Verifying\s*:/.test(line)) return as('verifying');
  return as();
}

/** Paquete o componente al que apunta un mensaje de error, si lo nombra. */
export function failedPackage(line: string): string | null {
  const patterns = [
    /error processing package ([^\s:]+)/,
    /scriptlet failed.*?in rpm package (\S+)/,
    /%\w+\(([^)]+)\) scriptlet failed/,
    /scriptlet in rpm package (\S+)/,
    /Unable to locate package (\S+)/,
    /No match for argument: (\S+)/,
    /Unable to find a match: (.+)$/,
  ];
  for (const p of patterns) {
    const m = p.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

/** Anota en la operación una línea de salida real, con la etapa y el porcentaje que ella misma indique. */
export function emitLine(op: Operation, raw: string): void {
  const p = parseLine(raw);
  if (!p) return;
  if (p.level === 'error') op.errors.push(p.message);
  op.emit(p.message, { level: p.level, ...(p.stage ? { stage: p.stage } : {}), percent: p.percent ?? null });
}

/** Texto de una orden para mostrar: sin las opciones internas que solo estorban. */
export function describeCommand(bin: string, args: readonly string[]): string {
  if (bin === '/usr/bin/env' && args[0] === 'bash') return `component.sh ${args.slice(2).join(' ')}`;
  const shown = args.filter((a, i) => !(a === '-o' && /^(APT|DPkg|Dpkg)::/.test(args[i + 1] ?? '')) && !/^(APT|DPkg|Dpkg)::/.test(a));
  return [bin, ...shown].join(' ');
}
