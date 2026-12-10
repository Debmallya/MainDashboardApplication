from datetime import datetime, timedelta, timezone
import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path
import secrets
import time

from flask import Flask, abort, g, render_template, request, session
from flask.logging import default_handler
from waitress import create_server

from storage import initialize, storage


INDIA_STANDARD_TIME = timezone(timedelta(hours=5, minutes=30), "IST")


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


def configure_logging(app_logger):
    log_dir = Path(__file__).resolve().parent / "logs"
    log_dir.mkdir(exist_ok=True)
    formatter = LogFormatter(
        "%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
    )

    file_handler = RotatingFileHandler(
        log_dir / "workroom.log", maxBytes=5 * 1024 * 1024, backupCount=5, encoding="utf-8"
    )
    console_handler = logging.StreamHandler()
    for handler in (file_handler, console_handler):
        handler.setFormatter(formatter)

    app_logger.removeHandler(default_handler)
    for logger in (app_logger, logging.getLogger("waitress")):
        logger.setLevel(logging.INFO)
        logger.propagate = False
        for handler in (file_handler, console_handler):
            logger.addHandler(handler)


app = Workroom(__name__)
logger = app.logger
configure_logging(logger)
data_dir = Path(app.instance_path)
data_dir.mkdir(exist_ok=True)
key_path = data_dir / "session.key"
try:
    with key_path.open("x", encoding="ascii") as key_file:
        key_file.write(secrets.token_hex(32))
except FileExistsError:
    pass
app.secret_key = key_path.read_text(encoding="ascii")
app.config.update(MAX_CONTENT_LENGTH=512 * 1024, SESSION_COOKIE_SAMESITE="Lax")

initialize(app.instance_path)
app.register_blueprint(storage)


@app.before_request
def protect_forms():
    g.request_started = time.perf_counter()
    g.request_id = secrets.token_hex(8)
    if "csrf" not in session:
        session["csrf"] = secrets.token_hex(32)
    if request.method == "POST":
        provided = request.form.get("csrf", "")
        if not secrets.compare_digest(provided.encode(), session["csrf"].encode()):
            abort(400, "Invalid form token. Refresh the page and try again.")


@app.after_request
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
    logger.log(
        level,
        "request.completed | request_id=%s method=%s route=%s status=%d duration_ms=%.2f",
        g.request_id, request.method, route, status,
        (time.perf_counter() - g.request_started) * 1000,
    )
    return response


@app.get("/")
def home():
    return render_template('home.html')


@app.errorhandler(400)
@app.errorhandler(404)
@app.errorhandler(413)
def render_error(error):
    return render_template("error.html", error=error), error.code


if __name__ == "__main__":
    host, port = "127.0.0.1", 4000
    try:
        server = create_server(app, host=host, port=port)
    except Exception:
        logger.exception("server.start_failed | host=%s port=%d", host, port)
        raise SystemExit(1)

    logger.info("server.started | url=http://%s:%d", host, port)
    try:
        server.run()
    except Exception:
        logger.exception("server.failed")
        raise SystemExit(1)
    finally:
        logger.info("server.stopped")
