#!/usr/bin/env python3
"""Save an individual GigaChat API key locally. No network or calls."""
import base64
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
    if len(sys.argv) != 1 or not sys.stdin.isatty():
        sys.exit("Откройте файл в Терминале без аргументов. Данные не запрашивались.")
    os.umask(0o077)
    directory = Path(__file__).resolve().parent / ".runtime"
    directory.mkdir(mode=0o700, exist_ok=True)
    owner = directory.lstat()
    if not stat.S_ISDIR(owner.st_mode) or owner.st_uid != os.getuid() or owner.st_mode & 0o077:
        raise ValueError()
    destination = directory / "gigachat.json"
    print("Локальная настройка GigaChat 2 Pro без запросов к API и звонков.")
    print("Нужен Authorization Key из настроек API проекта для физлиц (GIGACHAT_API_PERS).")
    if destination.exists() or destination.is_symlink():
        info = destination.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ValueError()
        if input("Заменить сохранённый ключ GigaChat? Введите да для замены. ").strip().lower() != "да":
            return
    warnings.simplefilter("error", getpass.GetPassWarning)
    key = getpass.getpass("Authorization Key без префикса Basic, символы скрыты. Enter для выхода > ").strip()
    if not key:
        return
    if not re.fullmatch(r"[A-Za-z0-9+/]{32,2048}={0,2}", key):
        raise ValueError()
    decoded = base64.b64decode(key, validate=True)
    if not re.fullmatch(rb"[^:\s]+:[^\s]+", decoded) or base64.b64encode(decoded).decode() != key:
        raise ValueError()
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        staged = Path(tmp) / "config"
        with staged.open("x", encoding="utf-8") as file:
            json.dump({"credentials": key, "scope": "GIGACHAT_API_PERS"}, file)
        os.replace(staged, destination)
    print("Ключ сохранён локально с правами 0600. Доступ к модели ещё не проверен.")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        sys.exit(0)
    except (OSError, ValueError, getpass.GetPassWarning):
        sys.exit("Не удалось сохранить данные. Проверьте формат Authorization Key и доступ к папке .runtime.")
