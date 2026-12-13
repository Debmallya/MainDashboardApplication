import argparse
from datetime import datetime, timedelta, timezone
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import secrets
import time

from colorama import Fore, Style, just_fix_windows_console
from flask import Flask, abort, current_app, g, render_template, request, session
from flask.logging import default_handler
from waitress import create_server

from llm_chat import MAX_REQUEST_BYTES, llm_chat
from storage import initialize, storage
from notes import initialize_notes, notes


INDIA_STANDARD_TIME = timezone(timedelta(hours=5, minutes=30), "IST")
DATABASE_NAMES = ("testdb", "productiondb")


class Workroom(Flask):
    def log_exception(self, exc_info):
        self.logger.error(
            "request.failed | request_id=%s", g.get("request_id", "-"), exc_info=exc_info
        )


class LogFormatter(logging.Formatter):
    def formatTime(self, record, datefmt=None):
        timestamp = datetime.fromtimestamp(record.created, INDIA_STANDARD_TIME)
        day = timestamp.day
        suffix = "th"
        if not 11 <= day <= 13:
            suffix = {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th")
        return timestamp.strftime(f"%d{suffix} %b %Y %H:%M:%S")


class ConsoleLogFormatter(logging.Formatter):
    def __init__(self, *, color):
        super().__init__()
        self.plain = LogFormatter("%(asctime)s  %(levelname)-8s  %(name)-8s  %(message)s")
        self.level_formatters = {}
        if color:
            for level, shade in (
                (logging.DEBUG, Fore.CYAN),
                (logging.INFO, Fore.GREEN),
                (logging.WARNING, Fore.YELLOW),
                (logging.ERROR, Fore.RED),
                (logging.CRITICAL, Fore.LIGHTRED_EX),
            ):
                self.level_formatters[level] = LogFormatter(
                    f"{Style.DIM}%(asctime)s{Style.RESET_ALL}  "
                    f"{shade}{Style.BRIGHT}%(levelname)-8s{Style.RESET_ALL}  "
                    f"{Fore.CYAN}%(name)-8s{Style.RESET_ALL}  %(message)s"
                )

    def format(self, record):
        return self.level_formatters.get(record.levelno, self.plain).format(record)


def configure_logging(app_logger):
    log_dir = Path(__file__).resolve().parent / "logs"
    log_dir.mkdir(exist_ok=True)
    formatter = LogFormatter(
        "%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
    )

    file_handler = RotatingFileHandler(
        log_dir / "workroom.log", maxBytes=5 * 1024 * 1024, backupCount=5, encoding="utf-8"
    )
    file_handler.setFormatter(formatter)
    just_fix_windows_console()
    console_handler = logging.StreamHandler()
    console_handler.setFormatter(ConsoleLogFormatter(
        color=console_handler.stream.isatty() and "NO_COLOR" not in os.environ,
    ))

    app_logger.removeHandler(default_handler)
    for logger in (app_logger, logging.getLogger("waitress")):
        logger.setLevel(logging.INFO)
        logger.propagate = False
        for handler in (file_handler, console_handler):
            logger.addHandler(handler)


def protect_forms():
    g.request_started = time.perf_counter()
    g.request_id = secrets.token_hex(8)
    if "csrf" not in session:
        session["csrf"] = secrets.token_hex(32)
    if request.method == "POST":
        if request.blueprint == "llm_chat":
            request.max_content_length = MAX_REQUEST_BYTES
            provided = request.headers.get("X-CSRF-Token", "")
        else:
            provided = request.form.get("csrf", "")
        if not secrets.compare_digest(provided.encode(), session["csrf"].encode()):
            abort(400, "Invalid form token. Refresh the page and try again.")


def log_request(response):
    if "request_id" not in g:
        return response
    status = response.status_code
    level = logging.INFO
    if status >= 500:
        level = logging.ERROR
    elif status >= 400:
        level = logging.WARNING
    route = request.url_rule.rule if request.url_rule else "<unmatched>"
    response.headers["X-Request-ID"] = g.request_id
    current_app.logger.log(
        level,
        "request.completed | request_id=%s method=%s route=%s status=%d duration_ms=%.2f",
        g.request_id, request.method, route, status,
        (time.perf_counter() - g.request_started) * 1000,
    )
    return response


def home():
    return render_template("home.html")


def render_error(error):
    return render_template("error.html", error=error), error.code


def create_app(database, *, instance_path=None):
    if database not in DATABASE_NAMES:
        raise ValueError("Choose testdb or productiondb.")

    app = Workroom(__name__, instance_path=instance_path)
    data_dir = Path(app.instance_path)
    data_dir.mkdir(parents=True, exist_ok=True)
    key_path = data_dir / f"{database}.session.key"
    try:
        with key_path.open("x", encoding="ascii") as key_file:
            key_file.write(secrets.token_hex(32))
    except FileExistsError:
        pass
    app.secret_key = key_path.read_text(encoding="ascii")
    app.config.update(
        MAX_CONTENT_LENGTH=512 * 1024,
        SESSION_COOKIE_NAME=f"workroom_{database}",
        SESSION_COOKIE_SAMESITE="Lax",
        STORAGE_MODE=database,
        STORAGE_DATABASE=data_dir / f"{database}.sqlite3",
    )
    initialize(app.config["STORAGE_DATABASE"], seed=database == "testdb")
    initialize_notes(app.config["STORAGE_DATABASE"])
    app.register_blueprint(storage)
    app.register_blueprint(llm_chat)
    app.register_blueprint(notes)
    app.before_request(protect_forms)
    app.after_request(log_request)
    app.add_url_rule("/", view_func=home)
    for status in (400, 404, 413):
        app.register_error_handler(status, render_error)
    return app


def main():
    parser = argparse.ArgumentParser(description="Run Workroom on port 4000.")
    parser.add_argument("database", choices=DATABASE_NAMES, help="Select the database for this run.")
    args = parser.parse_args()

    app = create_app(args.database)
    logger = app.logger
    configure_logging(logger)
    host, port = "127.0.0.1", 4000
    try:
        server = create_server(app, host=host, port=port)
    except Exception:
        logger.exception("server.start_failed | host=%s port=%d", host, port)
        raise SystemExit(1)

    logger.info("server.started | database=%s url=http://%s:%d", args.database, host, port)
    try:
        server.run()
    except Exception:
        logger.exception("server.failed")
        raise SystemExit(1)
    finally:
        logger.info("server.stopped")


if __name__ == "__main__":
    main()
