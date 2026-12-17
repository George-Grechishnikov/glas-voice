#!/bin/zsh
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

printf '%s\n' \
  "Linphone · один внутренний звонок на labuser" \
  "1. OpenAI · Marin, основной голос" \
  "2. OpenAI · Marin, короткие реплики" \
  "3. OpenAI · Cedar, короткие реплики" \
  "4. Яндекс · Денис, разговорный" \
  "5. Яндекс · Вера, разговорный" \
  "6. Яндекс · Софья, разговорный" \
  "7. Локальный голос · Глас · OmniVoice на этом Mac" \
  "8. OpenAI Realtime + ElevenLabs · потоковая озвучка"
printf 'Выберите голос 1–8. Enter для выхода. '
read -r choice
case "$choice" in
  1) voice=original ;;
  2) voice=marin ;;
  3) voice=cedar ;;
  4) voice=denis ;;
  5) voice=vera ;;
  6) voice=sofia ;;
  7) voice=omni ;;
  8) voice=elevenlabs ;;
  *) exit 0 ;;
esac
if [[ "$voice" == elevenlabs ]]; then
  if ! node --input-type=module -e "import {elevenConfig} from './voice/eleven.ts';try{elevenConfig()}catch{process.exit(1)}"; then
    echo 'Укажите ключ и Voice ID через «Настроить ElevenLabs.command». Звонок не запускался.'
    exit 1
  fi
  printf '%s\n' "Проверка откроет сессию OpenAI без аудио и проверит наличие настроек ElevenLabs. Для проверки синтеза используйте «Настроить ElevenLabs.command»." \
    "При звонке OpenAI получает речь, а ElevenLabs — текст ответов робота. Применяются тарифы обоих API."
elif [[ "$voice" == omni ]]; then
  printf '%s\n' "Сначала прогреется OmniVoice. В звонке OpenAI получает речь с микрофона и отвечает текстом по тарифу API. Образец голоса остаётся на Mac."
else
  printf '%s\n' "Проверка откроет сессию без аудио. При звонке голос передаётся выбранному сервису и применяется его тариф."
fi
printf '1 — проверка без звонка, 2 — один звонок до 3 минут, Enter — выход. '
read -r action
case "$action" in
  1) exec node control.ts probe "$voice" ;;
  2) exec node control.ts realtime "$voice" ;;
  *) exit 0 ;;
esac
