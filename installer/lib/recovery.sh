# shellcheck shell=bash
# shellcheck disable=SC2034  # variables usadas por los scripts que cargan esta biblioteca
# =============================================================================
# DOGPANEL — respaldo, recuperación y bloqueo de actualizaciones
# Lo usan install.sh (actualizando), update.sh y self-update.sh.
# Requiere: common.sh y configure.sh (pg_psql, health_check) cargados.
# =============================================================================

DP_LOCK_FILE="${DP_LOCK_FILE:-/run/dogpanel-update.lock}"
# Actualización aplicándose sin confirmar: si el proceso muere, dogpanel-recover la revierte.
DP_SU_DIR="/var/lib/dogpanel-update"
DP_PENDING="${DP_SU_DIR}/pending"
DP_ROLLBACK_BK=""
DP_API_STOPPED=0

# Una sola instalación o actualización a la vez. Los scripts hijos heredan el bloqueo.
update_lock() {
  [[ "${DP_LOCK_HELD:-0}" == 1 ]] && return 0
  have flock || return 0
  exec 9>"$DP_LOCK_FILE"
  flock -n 9 || die "Ya hay otra instalación o actualización de DOGPANEL en curso."
  export DP_LOCK_HELD=1
  # Antes de empezar otra, se recupera la que hubiera quedado a medias.
  if [[ -s "$DP_PENDING" ]]; then
    local bk
    bk="$(<"$DP_PENDING")"
    [[ ! -f "${bk}/installer/recover.sh" ]] || bash "${bk}/installer/recover.sh" || die "Hay una actualización interrumpida que no se pudo recuperar. Ver ${DP_LOGDIR}/update.log"
  fi
}

# Etapa visible en el panel (solo si la actualización se lanzó desde él).
progress() {
  [[ -n "${DP_STAGE_FILE:-}" ]] || return 0
  printf '%s\n' "$1" >"$DP_STAGE_FILE" 2>/dev/null || true
}

# Sin la API escribiendo, el volcado es exactamente lo que se restaurará.
stop_api_for_backup() {
  systemctl is-active --quiet dogpanel-api.service || return 0
  run systemctl stop dogpanel-api.service || die "No se pudo detener la API antes del respaldo."
  DP_API_STOPPED=1
}

# Archivos del panel fuera de /etc/dogpanel, /opt y /var/lib (rutas relativas a /).
_system_files() {
  local f
  for f in "$DP_UNIT_DIR"/dogpanel-* "$DP_NGINX_PANEL" "$DP_NGINX_SITES" "$DP_NGINX_GUARD" "$DP_NGINX_PUBLIC" \
    /etc/nginx/conf.d/dogpanel-dbadmin.conf "$DP_NGINX_SITES_DIR" /etc/logrotate.d/dogpanel "$DP_CLI" "$DP_LIBEXEC" \
    /etc/ssh/sshd_config /etc/fstab /etc/fail2ban/jail.d/dogpanel*.conf /etc/fail2ban/filter.d/dogpanel-auth.conf \
    /etc/fail2ban/filter.d/dogpanel-web.conf /etc/fail2ban/jail.d/zz-dogpanel-trusted.conf \
    /etc/letsencrypt/renewal-hooks/deploy/dogpanel-reload-nginx; do
    [[ ! -e "$f" ]] || printf '%s\n' "${f#/}"
  done
}

# Respalda el programa, la configuración, el estado, las unidades, Nginx y la base de datos del panel.
# Si algo no se puede copiar, aborta antes de modificar nada.
backup_panel() {
  local bk="$1" release files
  install -d -m 0700 "$bk"
  tar -czf "${bk}/etc-dogpanel.tar.gz" -C / "${DP_ETC#/}" 2>>"$DP_LOG_FILE" ||
    die "No se pudo respaldar ${DP_ETC}; actualización abortada sin cambios."
  release="$(readlink -f "${DP_PREFIX}/current" 2>/dev/null || true)"
  if [[ -d "$release" ]]; then
    tar -czf "${bk}/release.tar.gz" -C "${release%/*}" "${release##*/}" 2>>"$DP_LOG_FILE" ||
      die "No se pudo respaldar el programa instalado; actualización abortada sin cambios."
    printf '%s\n' "$release" >"${bk}/release.path"
  fi
  # Un Node.js privado demasiado antiguo se sustituye al actualizar: hay que poder volver a él.
  if [[ -x "${DP_PREFIX}/node/bin/node" ]] && ! ver_ge "$("${DP_PREFIX}/node/bin/node" -v | sed 's/^v//')" "${NODE_MIN:-0}"; then
    tar -czf "${bk}/node.tar.gz" -C "$DP_PREFIX" node 2>>"$DP_LOG_FILE" ||
      die "No se pudo respaldar Node.js; actualización abortada sin cambios."
  fi
  if [[ -d "$DP_STATE" ]]; then
    tar -czf "${bk}/state.tar.gz" -C / "${DP_STATE#/}" 2>>"$DP_LOG_FILE" ||
      die "No se pudo respaldar ${DP_STATE}; actualización abortada sin cambios."
  fi
  mapfile -t files < <(_system_files)
  if (( ${#files[@]} )); then
    tar -czf "${bk}/system.tar.gz" -C / "${files[@]}" 2>>"$DP_LOG_FILE" ||
      die "No se pudieron respaldar las unidades y Nginx; actualización abortada sin cambios."
  fi
  run_quiet systemctl start postgresql
  (cd / && runuser -u "$DP_USER" -- pg_dump -h /var/run/postgresql -Fc -d "$DP_USER") >"${bk}/dogpanel.dump" 2>>"$DP_LOG_FILE" ||
    die "No se pudo respaldar la base de datos del panel; actualización abortada sin cambios."
  [[ -s "${bk}/dogpanel.dump" ]] && pg_restore -l "${bk}/dogpanel.dump" >/dev/null 2>>"$DP_LOG_FILE" ||
    die "El volcado de la base de datos no es legible; actualización abortada sin cambios."
  chmod 0600 "$bk"/*
  ok "Respaldo en ${bk} (programa, configuración, estado, servicios, Nginx y base de datos)"
}

# Restaura la base de datos en una nueva y la intercambia: también deshace las migraciones
# (tablas nuevas incluidas) y, si la restauración falla, la actual queda intacta.
restore_database() {
  local dump="$1" new="${DP_USER}__dp_restore" old="${DP_USER}__dp_failed"
  pg_psql -c "DROP DATABASE IF EXISTS ${new} WITH (FORCE)" >>"$DP_LOG_FILE" 2>&1 &&
    pg_psql -c "CREATE DATABASE ${new} OWNER ${DP_USER} ENCODING 'UTF8' TEMPLATE template0" >>"$DP_LOG_FILE" 2>&1 ||
    return 1
  # La copia solo la puede leer root: se entrega por la entrada estándar.
  (cd / && runuser -u "$DP_USER" -- pg_restore -h /var/run/postgresql --exit-on-error --no-owner -d "$new") <"$dump" >>"$DP_LOG_FILE" 2>&1 ||
    return 1
  pg_psql -c "DROP DATABASE IF EXISTS ${old} WITH (FORCE)" >>"$DP_LOG_FILE" 2>&1 || return 1
  pg_psql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DP_USER}' AND pid <> pg_backend_pid()" >>"$DP_LOG_FILE" 2>&1
  pg_psql -c "ALTER DATABASE ${DP_USER} RENAME TO ${old}" >>"$DP_LOG_FILE" 2>&1 || return 1
  if ! pg_psql -c "ALTER DATABASE ${new} RENAME TO ${DP_USER}" >>"$DP_LOG_FILE" 2>&1; then
    pg_psql -c "ALTER DATABASE ${old} RENAME TO ${DP_USER}" >>"$DP_LOG_FILE" 2>&1
    return 1
  fi
  pg_psql -c "REVOKE ALL ON DATABASE ${DP_USER} FROM PUBLIC" >>"$DP_LOG_FILE" 2>&1
}

# Vuelve al estado del respaldo. Intenta todos los pasos aunque alguno falle; 0 = recuperado.
restore_panel() {
  # Lo escribe el agente de la versión que se retira; la recuperada no lo actualizaría.
  rm -f /etc/security/limits.d/90-dogpanel-sftp.conf
  local bk="$1" release staging failed=0
  set +e
  progress rollback
  error "Recuperando la versión anterior desde ${bk}…"
  systemctl stop dogpanel-api.service dogpanel-agent.service >>"$DP_LOG_FILE" 2>&1
  if [[ -s "${bk}/release.path" ]]; then
    release="$(<"${bk}/release.path")"
    # Se extrae aparte y solo entonces sustituye a la carpeta actual.
    staging="${release%/*}/.restore.tmp"
    rm -rf -- "$staging"
    if mkdir -p "$staging" && tar -xzf "${bk}/release.tar.gz" -C "$staging" >>"$DP_LOG_FILE" 2>&1; then
      rm -rf -- "${release:?}"
      mv "${staging}/${release##*/}" "$release" && ln -sfn "$release" "${DP_PREFIX}/current" || failed=1
    else
      error "No se pudo restaurar el programa"
      failed=1
    fi
    rm -rf -- "$staging"
  fi
  if [[ -f "${bk}/node.tar.gz" ]]; then
    rm -rf -- "${DP_PREFIX}/node"
    tar -xzf "${bk}/node.tar.gz" -C "$DP_PREFIX" >>"$DP_LOG_FILE" 2>&1 || failed=1
  fi
  tar -xzf "${bk}/etc-dogpanel.tar.gz" -C / >>"$DP_LOG_FILE" 2>&1 || { error "No se pudo restaurar ${DP_ETC}"; failed=1; }
  [[ ! -f "${bk}/state.tar.gz" ]] || tar -xzf "${bk}/state.tar.gz" -C / >>"$DP_LOG_FILE" 2>&1 || failed=1
  if [[ -f "${bk}/system.tar.gz" ]]; then
    # Los archivos de Nginx que no existían antes romperían la versión anterior.
    rm -f -- "$DP_NGINX_PANEL" "$DP_NGINX_SITES" "$DP_NGINX_PUBLIC"
    tar -xzf "${bk}/system.tar.gz" -C / >>"$DP_LOG_FILE" 2>&1 || { error "No se pudieron restaurar las unidades y Nginx"; failed=1; }
    [[ -f "$DP_NGINX_PUBLIC" ]] || restore_stock_default_site
    remove_new_units "${bk}/system.tar.gz"
  fi
  run_quiet systemctl start postgresql
  if restore_database "${bk}/dogpanel.dump"; then
    ok "Base de datos restaurada"
  else
    error "No se pudo restaurar la base de datos; el volcado está en ${bk}/dogpanel.dump"
    failed=1
  fi
  systemctl daemon-reload >>"$DP_LOG_FILE" 2>&1
  nginx -t >>"$DP_LOG_FILE" 2>&1 && systemctl reload nginx >>"$DP_LOG_FILE" 2>&1
  systemctl start dogpanel-agent.service dogpanel-api.service >>"$DP_LOG_FILE" 2>&1 || failed=1
  health_check || { error "La versión restaurada no responde correctamente"; failed=1; }
  return "$failed"
}

# Unidades dogpanel-* que creó la versión nueva y no existían antes.
remove_new_units() {
  local list unit name
  list="$(tar -tzf "$1")" || return 0
  for unit in "$DP_UNIT_DIR"/dogpanel-*.service "$DP_UNIT_DIR"/dogpanel-*.timer "$DP_UNIT_DIR"/dogpanel-*.slice; do
    name="${unit##*/}"
    [[ -f "$unit" && "$name" != dogpanel-recover.service ]] || continue
    grep -qxF "${unit#/}" <<<"$list" && continue
    run_quiet systemctl disable --now "$name"
    rm -f -- "$unit"
  done
}

# La copia de una base fallida solo interesa hasta que otra actualización salga bien.
drop_failed_database() {
  run_quiet runuser -u postgres -- psql -X -q -c "DROP DATABASE IF EXISTS ${DP_USER}__dp_failed WITH (FORCE)"
}

# Guarda lo necesario para revertir aunque este proceso desaparezca, y activa la red de seguridad.
rollback_arm() {
  local bk="$1" unit="${DP_UNIT_DIR}/dogpanel-recover.service"
  DP_ROLLBACK_BK="$bk"
  install -d -m 0700 "${bk}/installer" "$DP_SU_DIR"
  cp -a "${SCRIPT_DIR}/." "${bk}/installer/"
  printf 'API_PORT=%q\nPANEL_PORT=%q\nPUBLIC_DEFAULT_DISABLED=%q\n' \
    "$API_PORT" "$PANEL_PORT" "$(conf_get DP_PUBLIC_DEFAULT_DISABLED || echo 0)" >"${bk}/recover.env"
  printf '%s\n' "$bk" >"$DP_PENDING"
  cat >"$unit" <<UNIT
# DOGPANEL — solo existe mientras hay una actualización sin confirmar.
[Unit]
Description=DOGPANEL: recuperar una actualización interrumpida
ConditionPathExists=${DP_PENDING}
After=network.target postgresql.service

[Service]
Type=oneshot
ExecStart=/bin/bash ${bk}/installer/recover.sh

[Install]
WantedBy=multi-user.target
UNIT
  run systemctl daemon-reload
  run_quiet systemctl enable dogpanel-recover.service
}

rollback_disarm() {
  DP_ROLLBACK_BK=""
  DP_API_STOPPED=0
  rm -f -- "$DP_PENDING"
  if [[ -f "${DP_UNIT_DIR}/dogpanel-recover.service" ]]; then
    run_quiet systemctl disable dogpanel-recover.service
    rm -f -- "${DP_UNIT_DIR}/dogpanel-recover.service"
    run_quiet systemctl daemon-reload
  fi
}

# Se llama desde la trampa EXIT: cubre errores, «die» e interrupciones.
rollback_on_exit() {
  local code="$1" bk="$DP_ROLLBACK_BK"
  (( code != 0 )) || return 0
  DP_ROLLBACK_BK=""
  if [[ -z "$bk" ]]; then
    # Falló antes de cambiar nada: basta con volver a arrancar la API.
    [[ "$DP_API_STOPPED" != 1 ]] || systemctl start dogpanel-api.service >>"$DP_LOG_FILE" 2>&1 || true
    return 0
  fi
  trap '' INT TERM HUP
  trap - ERR
  local restored=0
  restore_panel "$bk" || restored=1
  # Recuperada o no, no se reintenta sola: podría pisar lo que se arregle a mano.
  rollback_disarm
  if (( restored == 0 )); then
    progress rolled_back
    error "Rollback completado: se recuperó la versión anterior. Registro: ${DP_LOG_FILE}"
  else
    progress rollback_failed
    error "El rollback quedó incompleto. Respaldo: ${bk}. Registro: ${DP_LOG_FILE}. Ver docs/UPDATE.md."
  fi
}
