"""Bridge between LarkAgentX (larkx) and a Paseo Bots channel.

It doesn't open its own Feishu connection: larkx allows one listener per
account, so it reads what a running `lark listen` (agent backend "none")
stores in messages.db, read-only.

  listen  Streams new messages as JSON lines on stdout:
          kind "command"  - what the owner types starting with "/ai" in their chat with themselves;
          kind "followup" - what the owner types starting with "/ai" in a group or other chat;
          kind "incoming" - what others send the owner (direct messages, and group messages that directly @ the owner, excluding @all / @所有人).
          The owner's other messages (including non-/ai self-chat notes/files) and this bridge's own sends are skipped.
  send    Sends Markdown to a chat as the owner, once per --key.

Run it with the Python that has larkx installed. It never marks messages read
and never replies by itself: the Bots channel decides what is sent.
"""

import argparse
import json
import re
import sqlite3
import sys
import time
from pathlib import Path

from larkx import accounts
from larkx.auth import LarkAuth
from larkx.client import LarkClient

POLL_SECONDS = 1.0
P2P = 1
# "/ai" or "/AI" at the very start, then a space, colon or the end.
FOLLOWUP = re.compile(r"^/ai(?=[\s:：]|$)[\s:：]*", re.IGNORECASE)
ACK_REACTION = "OK"
CONTEXT_MESSAGES = 15


def bridge_dir(account):
    path = accounts.home_of(account) / "paseo-bridge"
    path.mkdir(parents=True, exist_ok=True)
    return path


def read_set(path):
    try:
        return set(path.read_text().split())
    except FileNotFoundError:
        return set()


def append(path, value):
    with path.open("a") as handle:
        handle.write(value + "\n")


def load_auth(account):
    auth = LarkAuth(account)
    if not auth.user_id:
        sys.exit("larkx has no signed-in user for this account. Sign in with: lark auth qr --account <id>")
    return auth


def connect(account):
    db = accounts.db_path(account)
    if not Path(db).exists():
        sys.exit(f"No message store at {db}. Is `lark listen --account {account}` running?")
    conn = sqlite3.connect(f"{Path(db).resolve().as_uri()}?mode=ro", uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    return conn


def at_me(content, content_data, user_id, names):
    """True only when the message directly @-mentions the owner (never @所有人 / @all)."""
    try:
        data = json.loads(content_data or "")
    except Exception:
        return False
    if not isinstance(data, dict):
        return False
    text = content or ""
    rich = data.get("richText") or data.get("richtext") or {}
    ids = {str(x) for x in (rich.get("atIds") or [])} if isinstance(rich, dict) else set()
    if user_id in ids:
        return True
    if ids and any(name and f"@{name}" in text for name in names):
        return True
    if data.get("at_me") and "@所有人" not in text and "@all" not in text.lower():
        return True
    return False


def listen(account):
    auth = load_auth(account)
    user_id = str(auth.user_id)
    client = LarkClient(auth)
    directory = bridge_dir(account)
    cursor_path = directory / "cursor.json"
    sent = directory / "sent_ids.txt"
    conn = connect(account)
    names = {row[0] for row in conn.execute("SELECT DISTINCT sender_name FROM messages WHERE sender_id = ? AND sender_name != ''", (user_id,))}
    self_chats = {}

    try:
        last = json.loads(cursor_path.read_text())["last_id"]
    except Exception:
        # First run: start from now rather than replaying the whole history.
        last = conn.execute("SELECT COALESCE(MAX(id), 0) FROM messages").fetchone()[0]
        cursor_path.write_text(json.dumps({"last_id": last}))
    print(f"[bridge] reading {accounts.db_path(account)} after row {last}", file=sys.stderr, flush=True)

    def is_self_chat(chat_id):
        if chat_id not in self_chats:
            try:
                self_chats[chat_id] = bool(client.is_self_chat(chat_id))
            except Exception as error:
                print(f"[bridge] couldn't tell whether {chat_id} is your own chat: {error!r}", file=sys.stderr, flush=True)
                return False
        return self_chats[chat_id]

    bots = {}

    def is_bot(sender_id):
        # Bots and AI assistants (quota alerts, CI notices) aren't people writing to the owner.
        if sender_id not in bots:
            bots[sender_id] = bool(client.is_bot(sender_id))
        return bots[sender_id]

    def emit(record):
        sys.stdout.write(json.dumps(record, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    while True:
        try:
            rows = conn.execute(
                "SELECT m.id, m.msg_id, m.chat_id, m.chat_type, m.sender_id, m.sender_name, m.content, m.content_data, m.direction, "
                "COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS chat_name "
                "FROM messages m LEFT JOIN chats c ON c.chat_id = m.chat_id WHERE m.id > ? ORDER BY m.id LIMIT 200",
                (last,),
            ).fetchall()
        except sqlite3.OperationalError as error:
            print(f"[bridge] message store busy: {error}", file=sys.stderr, flush=True)
            time.sleep(POLL_SECONDS)
            continue
        if rows:
            ours = read_set(sent)
            for row in rows:
                text = (row["content"] or "").strip()
                own = str(row["sender_id"]) == user_id or row["direction"] == "out"
                chat_id = str(row["chat_id"])
                if not text:
                    pass
                elif own and FOLLOWUP.match(text):
                    if str(row["msg_id"]) in ours:
                        pass
                    elif row["chat_type"] == P2P and is_self_chat(chat_id):
                        # "/ai ..." in self-chat: treat as direct command (ignore non-/ai memos/files).
                        time.sleep(2)
                        ours = read_set(sent)
                        if str(row["msg_id"]) in ours:
                            last = row["id"]
                            continue
                        ask = FOLLOWUP.sub("", text, count=1).strip()
                        if ask:
                            emit({"kind": "command", "message_id": str(row["msg_id"]), "chat_id": chat_id, "sender_id": user_id, "text": ask})
                    else:
                        # "/ai ..." in a group or DM: acknowledge on the message, hand it over with recent talk.
                        try:
                            client.add_reaction(str(row["msg_id"]), ACK_REACTION)
                        except Exception as error:
                            print(f"[bridge] couldn't react to a /ai message: {error!r}", file=sys.stderr, flush=True)
                        chat_name = row["chat_name"] or chat_id
                        ask = FOLLOWUP.sub("", text, count=1).strip() or "跟进这里在说的事"
                        recent = conn.execute(
                            "SELECT sender_name, content FROM messages WHERE chat_id = ? AND id < ? AND content != '' ORDER BY id DESC LIMIT ?",
                            (chat_id, row["id"], CONTEXT_MESSAGES),
                        ).fetchall()
                        context = "\n".join(f"- {r['sender_name'] or '?'}: {(r['content'] or '').strip()[:300]}" for r in reversed(recent))
                        emit({
                            "kind": "followup",
                            "message_id": str(row["msg_id"]),
                            "chat_id": chat_id,
                            "sender_id": user_id,
                            "chat_name": chat_name,
                            "text": f"【{chat_name} · 跟进】\n{ask}" + (f"\n\n最近的消息：\n{context}" if context else ""),
                        })
                elif own:
                    # Non-/ai messages from the owner (including self-chat notes/images/files) are ignored.
                    pass
                elif (row["chat_type"] == P2P or at_me(text, row["content_data"], user_id, names)) and not is_bot(str(row["sender_id"])):
                    emit({
                        "kind": "incoming",
                        "message_id": str(row["msg_id"]),
                        "chat_id": chat_id,
                        "sender_id": str(row["sender_id"]),
                        "sender_name": row["sender_name"] or "",
                        "chat_name": row["chat_name"] or row["sender_name"] or "",
                        "text": text,
                    })
                last = row["id"]
            cursor_path.write_text(json.dumps({"last_id": last}))
        time.sleep(POLL_SECONDS)


def send(account, chat, text, key):
    directory = bridge_dir(account)
    keys = directory / "sent_keys.txt"
    if key in read_set(keys):
        return
    client = LarkClient(load_auth(account))
    msg_id = client.send_msg(text, chat, markdown=True)
    if not msg_id:
        sys.exit("The message wasn't confirmed as sent.")
    append(directory / "sent_ids.txt", str(msg_id))
    append(keys, key)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--account", required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("listen")
    sender = commands.add_parser("send")
    sender.add_argument("--chat", required=True)
    sender.add_argument("--text", required=True)
    sender.add_argument("--key", required=True)
    args = parser.parse_args()
    if args.command == "listen":
        listen(args.account)
    else:
        send(args.account, args.chat, args.text, args.key)


if __name__ == "__main__":
    main()
