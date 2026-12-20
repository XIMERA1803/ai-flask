from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import sqlite3
import requests

from flask import Flask, jsonify, render_template, request

app = Flask(__name__)

OLLAMA_URL = "http://127.0.0.1:11434/api/chat"
MODEL_NAME = "qwen2.5:3b"

BASE_DIR = Path(__file__).resolve().parent
DATABASE_FILE = BASE_DIR / "history.sqlite3"
LEGACY_HISTORY_FILE = BASE_DIR / "history.json"

# Все операции с историей выполняются последовательно в отдельном потоке.
# Поэтому чтение и запись на диск не задерживают обработчик Flask.
history_executor = ThreadPoolExecutor(
    max_workers=1,
    thread_name_prefix="history-worker",
)


def get_db_connection():
    connection = sqlite3.connect(DATABASE_FILE, timeout=30)
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA busy_timeout=30000")
    return connection


def initialize_history():
    """Создаёт БД и один раз переносит старую историю из JSON."""
    with get_db_connection() as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """
        )

        count = connection.execute(
            "SELECT COUNT(*) FROM messages"
        ).fetchone()[0]

        if count == 0 and LEGACY_HISTORY_FILE.exists():
            try:
                with LEGACY_HISTORY_FILE.open("r", encoding="utf-8") as file:
                    old_history = json.load(file)

                valid_messages = [
                    (item["role"], item["content"])
                    for item in old_history
                    if isinstance(item, dict)
                    and item.get("role") in ("user", "assistant", "system")
                    and isinstance(item.get("content"), str)
                ]

                if valid_messages:
                    connection.executemany(
                        "INSERT INTO messages (role, content) VALUES (?, ?)",
                        valid_messages,
                    )
                    connection.commit()
                    print(
                        f"Перенесено сообщений из history.json: {len(valid_messages)}",
                        flush=True,
                    )
            except (OSError, json.JSONDecodeError, TypeError) as error:
                print(f"Не удалось перенести старую историю: {error}", flush=True)


def _save_message(role, content):
    with get_db_connection() as connection:
        connection.execute(
            "INSERT INTO messages (role, content) VALUES (?, ?)",
            (role, content),
        )


def _read_history():
    with get_db_connection() as connection:
        rows = connection.execute(
            "SELECT role, content FROM messages ORDER BY id"
        ).fetchall()

    return [{"role": role, "content": content} for role, content in rows]


def save_message_async(role, content):
    """Ставит сохранение в очередь и сразу возвращает управление Flask."""
    return history_executor.submit(_save_message, role, content)


def read_history_async():
    """Чтение тоже выполняется в фоновом потоке."""
    return history_executor.submit(_read_history)


@app.route("/")
@app.route("/index")
def main():
    return render_template("main.html")


@app.route("/chat", methods=["POST"])
def chat():
    data = request.get_json(silent=True)

    if not data or not isinstance(data.get("text"), str) or not data["text"].strip():
        return jsonify({"error": "Поле text обязательно"}), 400

    user_text = data["text"].strip()

    # Сначала ставим сообщение пользователя в очередь.
    save_message_async("user", user_text)

    # Эта задача попадёт в ту же очередь после сохранения сообщения.
    # Ожидание результата не блокирует поток, который занимается записью.
    history = read_history_async().result()

    payload = {
        "model": MODEL_NAME,
        "messages": history,
        "stream": False,
        "keep_alive": "10m",
        "options": {
            "temperature": 0.7,
            "num_ctx": 16384,
            "num_thread": 4,
        },
    }

    print("Модель думает...", flush=True)

    try:
        response = requests.post(OLLAMA_URL, json=payload, timeout=600)
        response.raise_for_status()
        result = response.json()
        assistant_text = result["message"]["content"]
    except requests.RequestException as error:
        print(f"Ошибка Ollama: {error}", flush=True)
        return jsonify({"error": "Не удалось связаться с Ollama"}), 502
    except (ValueError, KeyError, TypeError) as error:
        print(f"Некорректный ответ Ollama: {error}", flush=True)
        return jsonify({"error": "Модель вернула некорректный ответ"}), 502

    # Ответ сохраняется в фоне: Flask не ждёт завершения записи на диск.
    save_message_async("assistant", assistant_text)

    return jsonify({"response": assistant_text})


# Инициализация БД и перенос старой истории при запуске приложения.
initialize_history()


if __name__ == "__main__":
    app.run(
        host="0.0.0.0",
        port=8000,
        debug=True,
        threaded=True,
    )
