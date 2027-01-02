# Actualización

## Desde el panel (recomendado)

En **Actualizar DOGPANEL** (solo administradores) se ve la versión instalada, la publicada, sus cambios y el historial. El panel comprueba cada 6 horas y avisa; **nunca instala sin que un administrador lo autorice**.

Al autorizar:

1. La API vuelve a consultar `release.json` y comprueba versión mínima, Node.js, distribución y arquitectura. Deja de admitir cambios.
2. El agente lanza `self-update.sh` (unidad `dogpanel-selfupdate`), que repite la consulta como root, descarga el paquete de la release oficial y comprueba tamaño, SHA-256 y contenido (sin enlaces, archivos especiales ni rutas inesperadas).
3. El `update.sh` del paquete respalda, aplica, migra, reinicia y verifica. Si algo falla, recupera la versión anterior.

El progreso se ve en la misma página; durante el reinicio deja de responder unos segundos. Registro: `/var/log/dogpanel/update.log`. Historial: `/var/lib/dogpanel-update/`.

Una instalación anterior a esta función necesita actualizarse **una vez** con los tres comandos del [README](../README.md#instalación) para que aparezca la sección.

El panel consulta GitHub una vez por hora; el menú se pone naranja cuando hay una versión nueva. Los paquetes del sistema se consultan una vez al día y nunca se instalan solos.

## Con el instalador

Descargue y ejecute `install.sh` como en el README. Detecta la instalación, mantiene orígenes permitidos, perfil y ajustes, respalda y, si falla, recupera la versión anterior.

## Desde un paquete ya compilado (sin Internet)

```bash
sha256sum -c dogpanel-1.1.0.tar.gz.sha256
tar -xzf dogpanel-1.1.0.tar.gz && cd dogpanel-1.1.0
sudo ./installer/update.sh            # o: sudo dogpanel update "$PWD"
```

Opciones: `--yes` (sin preguntas), `--force` (reinstalar la misma versión o degradar).

## Respaldo y recuperación

Cada actualización crea `/var/backups/dogpanel/panel-upgrade-<fecha>-<versión>/` (solo root): `release.tar.gz` (programa), `etc-dogpanel.tar.gz` (configuración, secretos, certificados), `state.tar.gz`, `system.tar.gz` (unidades, Nginx, utilidades) y `dogpanel.dump` (base de datos). Si no se puede crear, no se cambia nada.

**Si el proceso muere sin poder reaccionar** (`kill -9`, falta de memoria, corte de luz), mientras la actualización no está confirmada existe `dogpanel-recover.service`: se ejecuta al morir la actualización del panel y en el siguiente arranque, y la siguiente instalación o actualización lo ejecuta antes de empezar. La marca pendiente es `/var/lib/dogpanel-update/pending`. El respaldo guarda su propia copia de los scripts, así que no depende de la versión a medias.

El acceso al panel nunca se abre al actualizar: manda la restricción que aplica Nginx en ese momento y, si no hay, la guardada en `install.conf`. Las reparaciones sobre los sitios se hacen solo cuando la actualización ya está confirmada.

La base de datos se restaura en una base nueva que después sustituye a la actual, así que también se deshacen las migraciones. La que se descarta queda como `dogpanel__dp_failed`, para diagnóstico, hasta que una actualización posterior termine bien (entonces se borra).

La recuperación **no** desinstala los paquetes del sistema que la versión nueva haya añadido como dependencia (quedan instalados sin usarse). No restaura archivos ni bases de datos de clientes porque la actualización no los modifica. Los respaldos no se borran solos.

## Qué se conserva siempre

- Usuarios, sitios, bases de datos, backups, certificados (el TLS del panel nunca se regenera en una actualización).
- Drop-ins de systemd (`systemctl edit dogpanel-api`).
- `/etc/dogpanel/nginx-panel-custom.conf`.

## Desde una versión anterior a la 1.0.2

Los dominios existentes siguen funcionando donde están. Para moverlos a `/home/<usuario>/dominios/`, use **Dominios → Trasladar a /home** con las sesiones SFTP cerradas. Cada dominio se detiene unos segundos; si algo falla, se queda como estaba.

## Rollback manual

```bash
B=/var/backups/dogpanel/panel-upgrade-AAAAMMDD-HHMMSS-1.0.0
sudo systemctl stop dogpanel-api dogpanel-agent
sudo tar -xzf $B/release.tar.gz -C /opt/dogpanel/releases
sudo ln -sfn "$(sudo cat $B/release.path)" /opt/dogpanel/current
sudo tar -xzf $B/etc-dogpanel.tar.gz -C /
sudo tar -xzf $B/state.tar.gz -C /
sudo tar -xzf $B/system.tar.gz -C /
sudo -u postgres psql -c "DROP DATABASE dogpanel WITH (FORCE)" -c "CREATE DATABASE dogpanel OWNER dogpanel TEMPLATE template0" -c "REVOKE ALL ON DATABASE dogpanel FROM PUBLIC"
sudo cat $B/dogpanel.dump | sudo -u dogpanel pg_restore -h /var/run/postgresql --no-owner -d dogpanel
sudo systemctl daemon-reload && sudo nginx -t && sudo systemctl reload nginx
sudo systemctl start dogpanel-agent dogpanel-api
```

<a id="publicar"></a>
## Publicar una versión nueva

GitHub genera el paquete, su SHA-256, la Release y `release.json` (`.github/workflows/release.yml`). No hace falta compilar ni adjuntar nada desde su equipo.

1. Suba la versión en `package.json` y en `DOGPANEL_VERSION` (`packages/shared/src/index.ts`), y añada la entrada arriba en `CHANGELOG.md`. Si no se puede saltar desde versiones muy antiguas, ajuste `dogpanel.minimumVersion`. Las migraciones publicadas no se modifican.
2. Commit y push a `main`. Esto ejecuta el CI, **no** publica nada.
3. Con el CI en verde, cree el tag sobre ese commit y súbalo:

```bash
git tag v1.2.3 && git push origin v1.2.3
```

No cree la Release desde la web: el flujo la crea y se niega a sobrescribir una existente.

El flujo comprueba que el tag coincide con la versión, está en `main` y es posterior a la anunciada; ejecuta tipos, lint, pruebas, navegador e instalador; prueba el paquete en x86_64 y ARM64; publica la Release solo con los archivos ya subidos y comprobados, y por último escribe `release.json` en `main`. A partir de ahí los paneles la detectan (hasta 6 horas, o con «Comprobar ahora»).

**Si falla** antes de publicar, no queda ninguna Release. Corrija, y mueva el tag al commit nuevo:

```bash
git push origin :refs/tags/v1.2.3 && git tag -f v1.2.3 && git push origin v1.2.3
```

Si solo falla el último paso (`release.json`), use «Re-run failed jobs»: la Release ya publicada no se toca. Con la rama `main` protegida, permita que GitHub Actions haga push.

La integridad se apoya en HTTPS y en el SHA-256 de `release.json`. Un SHA-256 **no es una firma digital**: los paquetes no van firmados, por lo que quien controle el repositorio controla las actualizaciones. Proteja la cuenta de GitHub con doble factor.

## Al actualizar desde una versión sin aislamiento de `.env`

`update.sh` además: reescribe las unidades de las aplicaciones (lanzador `app-run`, `PATH` del Node.js del panel), unifica el uid de las cuentas SFTP con el de su sitio (cierre antes las sesiones abiertas), restringe los scripts de cron, escapa los `GRANT` de MariaDB e instala `unzip` (y `python3-venv` en Debian).

## Desde una versión sin aislamiento por cuenta

`update.sh` instala `nftables` y, al arrancar, la API vuelve a aplicar una vez todos los sitios: cada sitio PHP pasa de un *pool* compartido a su propio servicio y las tareas cron a unidades aisladas. Conserva archivos, bases de datos y configuración (probado en Ubuntu 24.04). Haga antes una copia de seguridad.
