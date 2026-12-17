#!/usr/bin/env python3
"""Store a dedicated language model credential locally. Never contact an API."""
import getpass
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import warnings


def main():
    os.umask(0o077)
    directory = Path(__file__).resolve().parent / ".runtime"
    directory.mkdir(mode=0o700, exist_ok=True)
    owner = directory.lstat()
    if not stat.S_ISDIR(owner.st_mode) or owner.st_uid != os.getuid() or owner.st_mode & 0o077:
        raise ValueError()
    destination = directory / "yandex-llm.json"
    if len(sys.argv) != 1 or not sys.stdin.isatty():
        print("Откройте файл в Терминале без аргументов. Данные не запрашивались.")
        return 1
    print("Только локальная настройка YandexGPT. Звонков и обращений к Яндексу не будет.")
    print("Нужны ID каталога проекта и ключ сервисного аккаунта с областью yc.ai.foundationModels.execute.")
    if destination.exists() or destination.is_symlink():
        info = destination.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ValueError()
        if input("Заменить сохранённый ключ YandexGPT? Введите да для замены. ").strip().lower() != "да":
            return 0
    folder = input("ID каталога или Enter для выхода > ").strip()
    if not folder:
        return 0
    if not re.fullmatch(r"[a-z0-9-]{8,64}", folder):
        raise ValueError()
    warnings.simplefilter("error", getpass.GetPassWarning)
    key = getpass.getpass("Ключ YandexGPT, символы скрыты > ").strip()
    if not key:
        return 0
    if not re.fullmatch(r"[A-Za-z0-9._-]{20,512}", key) or key.startswith("sk-"):
        raise ValueError()
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        staged = Path(tmp) / "config"
        with staged.open("x", encoding="utf-8") as file:
            json.dump({"folder": folder, "key": key}, file)
        os.replace(staged, destination)
    print("Сохранено локально с правами 0600. Права ключа и грант проверяются отдельно.")
    print("Выбор модели для звонка доступен в разделе «Телефония».")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (KeyboardInterrupt, EOFError):
        sys.exit(0)
    except (OSError, ValueError, getpass.GetPassWarning):
        sys.exit("Не удалось сохранить данные. Проверьте формат и доступ к папке .runtime.")
