"""One-shot lab for outreach to a consenting test contact after no_answer."""
import argparse
import asyncio
from contextlib import closing
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
import sys

IDENT = re.compile(r"[A-Za-z0-9_-]{1,100}\Z")
USERNAME = re.compile(r"@[A-Za-z][A-Za-z0-9_]{3,31}\Z")
STATE = Path.home() / ".local" / "state" / "glas-telegram-lab"

class Stop(Exception):
    pass

def plan(data):
    contact_id = data.get("contact_id")
    episode_id = data.get("episode_id")
    if not all(isinstance(v, str) and IDENT.fullmatch(v) for v in (contact_id, episode_id)):
        raise Stop("Нужны contact_id и episode_id.")
    if data.get("status") != "no_answer":
        raise Stop("Только подтверждённый статус no_answer.")
    if any(data.get(k) is not False for k in ("do_not_contact", "wrong_number", "responded", "callback_scheduled")):
        raise Stop("Есть ответ, запрет или недостаточно данных для отправки.")
    company = data.get("sender_company")
    if not isinstance(company, str) or not 1 <= len(company.strip()) <= 80 or any(
        not ch.isprintable() for ch in company
    ):
        raise Stop("Нужно название компании-отправителя.")
    return contact_id, episode_id, (
        f"Здравствуйте! Это отдел закупок «{company.strip()}». "
        "Не дозвонились до вас. Если вы продаёте зерно, подскажите, "
        "когда удобно коротко созвониться? Если неактуально, так и напишите."
    )

def approved(entry, sender_id, contact_id, now):
    if not isinstance(entry, dict):
        raise Stop("Нет разрешения на тест.")
    if entry.get("contact_id") != contact_id or entry.get("sender_user_id") != sender_id:
        raise Stop("Разрешение выдано не этому контакту или аккаунту.")
    if entry.get("test_opt_in") is not True or not isinstance(entry.get("consent_ref"), str) or not entry["consent_ref"].strip():
        raise Stop("Нужна отметка подтверждённого согласия на тест.")
    try:
        expiry = datetime.fromisoformat(entry["expires_at"].replace("Z", "+00:00"))
        if expiry.tzinfo is None or not now < expiry:
            raise ValueError
    except (KeyError, TypeError, ValueError, AttributeError):
        raise Stop("Срок разрешения истёк или задан неверно.") from None
    peer = entry.get("telegram_user_id")
    username = entry.get("telegram_username")
    if type(peer) is not int or peer <= 0 or not isinstance(username, str) or not USERNAME.fullmatch(username):
        raise Stop("Укажи подтверждённые @username и числовой ID пользователя.")
    if peer == sender_id:
        raise Stop("Для «Избранного» есть отдельная команда.")
    return peer, username

def reserve(db, sender, contact, episode):
    db.execute("""CREATE TABLE IF NOT EXISTS sends(
      sender INTEGER NOT NULL, contact TEXT NOT NULL, episode TEXT NOT NULL,
      state TEXT NOT NULL, PRIMARY KEY(sender,contact,episode))""")
    with db:
        try:
            db.execute("INSERT INTO sends VALUES(?,?,?,'uncertain')", (sender, contact, episode))
        except sqlite3.IntegrityError:
            raise Stop("Событие уже обрабатывалось. Автоматического повтора нет.") from None

async def send_once(client, db, data, entry=None, saved=False, now=None):
    contact, episode, message = plan(data)
    me = await client.get_me()
    if not me or getattr(me, "bot", False):
        raise Stop("Нужен обычный Telegram-аккаунт.")
    if saved:
        if contact != "self-test":
            raise Stop("Для «Избранного» contact_id должен быть self-test.")
        dest = "me"
        message = "[Тест «Гласа»] " + message
    else:
        if contact == "self-test":
            raise Stop("Тестовый self-test нельзя отправлять другому.")
        peer, username = approved(entry, me.id, contact, now or datetime.now(timezone.utc))
        dest = await client.get_entity(username)
        if (getattr(dest, "id", None) != peer or getattr(dest, "bot", True)
            or getattr(dest, "deleted", False)):
            raise Stop("Профиль изменился или не совпадает с разрешением.")
        message = "[Согласованный тест «Гласа»] " + message
    reserve(db, me.id, contact, episode)
    try:
        result = await client.send_message(dest, message, link_preview=False, parse_mode=None)
        if not isinstance(getattr(result, "id", None), int):
            raise RuntimeError("No message acknowledgement")
    except Exception:
        raise Stop("Telegram не подтвердил отправку. Проверь чат вручную; повтор выключен.") from None
    with db:
        db.execute("UPDATE sends SET state='sent' WHERE sender=? AND contact=? AND episode=?",
                   (me.id, contact, episode))
    return result.id

def read_object(file):
    with open(file, encoding="utf-8") as stream:
        raw = stream.read(65537)
    if len(raw) > 65536:
        raise Stop("Тестовый JSON слишком большой.")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise Stop("Ожидается один JSON-объект, не список.")
    return data

def prepare_state():
    os.umask(0o077)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid != os.getuid() or STATE.stat().st_mode & 0o077:
        raise Stop("Каталог Telegram-сессии должен принадлежать вам и иметь права 700.")
    for name in ("test-account.session", "journal.sqlite3", "run.lock"):
        p = STATE / name
        if p.is_symlink() or (p.exists() and (not p.is_file() or p.stat().st_uid != os.getuid() or p.stat().st_mode & 0o077)):
            raise Stop("Небезопасный файл тестовой сессии или журнала.")

async def online(args, event=None, entry=None):
    import fcntl
    from telethon import TelegramClient
    try:
        api_id = int(os.environ["GLAS_TG_API_ID"])
        api_hash = os.environ["GLAS_TG_API_HASH"]
        if api_id <= 0 or not re.fullmatch(r"[a-fA-F0-9]{32}", api_hash):
            raise ValueError
    except (KeyError, ValueError):
        raise Stop("Задай GLAS_TG_API_ID и GLAS_TG_API_HASH в своём терминале.") from None
    prepare_state()
    logging.getLogger("telethon").setLevel(logging.CRITICAL)
    with open(STATE / "run.lock", "a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("Другая тестовая операция уже выполняется.") from None
        client = TelegramClient(str(STATE / "test-account"), api_id, api_hash,
                                request_retries=0, connection_retries=0,
                                auto_reconnect=False, flood_sleep_threshold=0,
                                receive_updates=False, raise_last_call_error=True)
        try:
            if args.mode == "login":
                if not sys.stdin.isatty():
                    raise Stop("Вход только в вашем интерактивном Терминале.")
                await client.start()
                me = await client.get_me()
                if not me or me.bot:
                    await client.log_out()
                    raise Stop("Войди как обычный пользователь, не как бот.")
                print(f"Аккаунт подключён. ID отправителя: {me.id}. Сообщений не отправлено.")
                return
            await asyncio.wait_for(client.connect(), timeout=30)
            if not await asyncio.wait_for(client.is_user_authorized(), timeout=15):
                raise Stop("Сначала выполни login в Терминале.")
            if args.mode == "logout":
                await client.log_out()
                print("Тестовая Telegram-сессия отозвана.")
                return
            with closing(sqlite3.connect(STATE / "journal.sqlite3")) as db:
                mid = await asyncio.wait_for(send_once(client, db, event, entry, args.mode == "send-saved"),
                                             timeout=40)
            print(f"Telegram подтвердил одно тестовое сообщение: ID {mid}.")
        finally:
            await client.disconnect()

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="mode", required=True)
    sub.add_parser("login")
    sub.add_parser("logout")
    preview = sub.add_parser("preview")
    preview.add_argument("event")
    preview.add_argument("--channel", choices=("telegram", "max"), default="telegram")
    for mode in ("send-saved", "send-test"):
        p = sub.add_parser(mode)
        p.add_argument("event")
        p.add_argument("--confirm", required=True, metavar="EPISODE_ID")
        if mode == "send-test":
            p.add_argument("--approved", required=True, metavar="FILE")
    args = ap.parse_args()
    try:
        event = read_object(args.event) if hasattr(args, "event") else None
        if args.mode == "preview":
            message = plan(event)[2]
            if args.channel == "max":
                print("MAX: вручную проверь согласованный номер и профиль. Если совпадение подтверждено, вставь текст ниже. Ничего не отправлено.", file=sys.stderr)
            print(message)
            return 0
        if args.mode.startswith("send"):
            _, episode, _ = plan(event)
            if args.confirm != episode:
                raise Stop("Подтверждение не совпадает с episode_id.")
        entry = read_object(args.approved) if hasattr(args, "approved") else None
        asyncio.run(online(args, event, entry))
    except Stop as e:
        print(f"Стоп: {e}", file=sys.stderr)
        return 2
    except ModuleNotFoundError:
        print("Установи зависимости из requirements.txt в отдельное окружение.", file=sys.stderr)
        return 2
    except asyncio.TimeoutError:
        print("Таймаут. Если это была отправка, сначала проверь чат; не создавай новое событие вслепую.", file=sys.stderr)
        return 2
    except (ValueError, OSError) as e:
        print(f"Локальная ошибка ({type(e).__name__}). Проверь входные файлы или окружение.", file=sys.stderr)
        return 2
    except Exception as e:
        print(f"Telegram или окружение вернули ошибку ({type(e).__name__}). Автоповтора нет.", file=sys.stderr)
        return 2
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
