#!/bin/zsh
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

printf '%s\n' \
  "SIP · один внутренний звонок на labuser" \
  "1. Глас" \
  "2. Ева"
printf 'Выберите голос 1–2. Enter для выхода. '
read -r choice
case "$choice" in
  1) voice=omni ;;
  2) voice=eva ;;
  *) exit 0 ;;
esac
printf '%s\n' "Сначала прогреется OmniVoice. В звонке OpenAI получает речь с микрофона и отвечает текстом по тарифу API. Образец голоса остаётся на Mac."
printf '1 — проверка без звонка, 2 — один звонок до 3 минут, Enter — выход. '
read -r action
case "$action" in
  1) exec node control.ts probe "$voice" ;;
  2) exec node control.ts realtime "$voice" ;;
  *) exit 0 ;;
esac
