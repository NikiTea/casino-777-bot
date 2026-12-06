"""Запуск КАЗИНО 777 без установки библиотек в систему.

Подключает локальную папку .libs ( туда уже распакованы все зависимости )
и запускает бота из bot.py.

Запуск:  python run_bot.py
( если python не в PATH — используй полный путь к python.exe )
"""
import os
import sys

# На Windows консоль часто в cp866/1251 — принудительно utf-8, чтобы
# эмодзи и сообщения бота печатались без ошибок.
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".libs"))

import bot  # noqa: E402

if __name__ == "__main__":
    bot.main()