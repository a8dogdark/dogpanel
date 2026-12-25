#!/bin/sh
# DOGPANEL — lanzador de aplicaciones: app-run <archivo .env> <programa> [argumentos...]
# Se ejecuta ya con el usuario del sitio, así que el .env (aunque sea un enlace
# simbólico) solo se lee si ese usuario puede leerlo. Formato: CLAVE=valor, líneas
# en blanco o que empiezan por # o ;, y valores entre comillas simples o dobles.
# El contenido nunca se evalúa como código.
_dp_env="$1"
shift

_dp_load() {
  _dp_q=""
  _dp_cr="$(printf '\r')"
  while IFS= read -r _dp_line || [ -n "$_dp_line" ]; do
    _dp_line="${_dp_line%"$_dp_cr"}"
    if [ -z "$_dp_q" ]; then
      _dp_line="${_dp_line#"${_dp_line%%[![:space:]]*}"}"
      case "$_dp_line" in
        ''|'#'*|';'*) continue ;;
        *=*) ;;
        *) continue ;;
      esac
      _dp_key="${_dp_line%%=*}"
      _dp_val="${_dp_line#*=}"
      case "$_dp_key" in
        ''|[0-9]*|*[!A-Za-z0-9_]*|_dp_*) continue ;;
      esac
      _dp_val="${_dp_val#"${_dp_val%%[![:space:]]*}"}"
      _dp_val="${_dp_val%"${_dp_val##*[![:space:]]}"}"
      case "$_dp_val" in
        '"'*) _dp_q='"'; _dp_val="${_dp_val#?}" ;;
        "'"*) _dp_q="'"; _dp_val="${_dp_val#?}" ;;
      esac
    else
      _dp_val="${_dp_val}
${_dp_line}"
    fi
    if [ -n "$_dp_q" ]; then
      case "$_dp_val" in
        *"$_dp_q") _dp_val="${_dp_val%?}"; _dp_q="" ;;
        *) continue ;;
      esac
    fi
    # "command" evita que un nombre de solo lectura aborte el lanzador.
    command export "$_dp_key=$_dp_val" 2>/dev/null || :
  done
}

if [ -f "$_dp_env" ] && [ -r "$_dp_env" ]; then _dp_load <"$_dp_env"; fi
exec "$@"
