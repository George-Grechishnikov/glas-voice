#!/bin/zsh -f
unsetopt XTRACE VERBOSE
set -eu
umask 077
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

printf '%s\n' \
  "Глас · ElevenLabs" \
  "Для настройки нужны API-ключ с разрешением Text to Speech и Voice ID голоса ElevenLabs." \
  "Ключ вводится только здесь, в Терминале. Не отправляйте его в чат." \
  "" \
  "1. Сохранить ключ и Voice ID на этом Mac" \
  "2. Проверить готовность без сети и расходов" \
  ""
printf 'Выберите 1–2 или нажмите Enter для выхода. '
read -r action || exit 0
case "$action" in
  1)
    if [[ ! -t 0 ]]; then
      printf '%s\n' "Откройте мастер в Терминале для скрытого ввода."
      exit 1
    fi
    mode=save
    if [[ -e .runtime/elevenlabs.key || -e .runtime/elevenlabs.voice ]]; then
      printf 'На этом Mac уже есть настройки. Для замены обоих значений введите ЗАМЕНИТЬ. '
      read -r confirm || exit 0
      [[ "$confirm" == ЗАМЕНИТЬ ]] || exit 0
      mode=replace
    fi
    unset token_input voice_input
    printf 'API-ключ ElevenLabs (ввод скрыт) '
    IFS= read -rs token_input || exit 1
    printf '\nVoice ID ElevenLabs (ввод скрыт) '
    IFS= read -rs voice_input || exit 1
    printf '\n'
    # Shell builtin, no secret in node arguments, command history or exported environment.
    builtin printf '%s\n%s\n' "$token_input" "$voice_input" | node voice/eleven-setup.ts "$mode"
    unset token_input voice_input
    ;;
  2)
    node voice/eleven-setup.ts ready
    printf '%s\n' 'Настройка ElevenLabs найдена. Запрос провайдеру не отправлялся.'
    ;;
  *) exit 0 ;;
esac
