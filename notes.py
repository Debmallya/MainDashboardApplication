from contextlib import closing
import sqlite3

from flask import Blueprint, abort, current_app, redirect, render_template, request, url_for


notes = Blueprint("notes", __name__, url_prefix="/apps/notes")
COLORS = {
    "Ivory": "#fffdf3", "Sand": "#f3e6d2", "Butter": "#fff1b8", "Peach": "#ffe1c9",
    "Apricot": "#ffd4b6", "Blush": "#fce0e3", "Rose": "#f6cbd8", "Lilac": "#eadcf8",
    "Lavender": "#deddfb", "Periwinkle": "#dbe3fa", "Sky": "#d7edfb", "Ice": "#e6f6ff",
    "Aqua": "#d2f1ef", "Mint": "#d9f5e5", "Sage": "#e2ecd7", "Olive": "#edf0c9",
    "Lemon": "#fbf7c8", "Stone": "#ece7df", "Mist": "#e6e9ee", "Slate": "#d7dee7",
}


def initialize_notes(database):
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS note (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                details TEXT NOT NULL,
                color TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        """)


def connect():
    db = sqlite3.connect(current_app.config["STORAGE_DATABASE"])
    db.row_factory = sqlite3.Row
    return db


def find_note(db, note_id):
    note = db.execute("SELECT * FROM note WHERE id = ?", (note_id,)).fetchone()
    if note is None:
        abort(404)
    return note


@notes.get("/")
def index():
    with closing(connect()) as db:
        entries = db.execute("SELECT * FROM note ORDER BY updated_at DESC, id DESC").fetchall()
    return render_template("notes/index.html", entries=entries, colors=COLORS)


@notes.get("/<int:note_id>")
def view(note_id):
    with closing(connect()) as db:
        note = find_note(db, note_id)
    return render_template("notes/view.html", note=note, colors=COLORS)


@notes.route("/new", methods=["GET", "POST"], defaults={"note_id": None})
@notes.route("/<int:note_id>/edit", methods=["GET", "POST"])
def edit(note_id):
    error = None
    with closing(connect()) as db, db:
        if request.method == "POST":
            db.execute("BEGIN IMMEDIATE")
        note = find_note(db, note_id) if note_id is not None else None
        values = note if note is not None else {"title": "", "details": "", "color": "Ivory"}
        if request.method == "POST":
            title = request.form.get("title", "").strip()
            details = request.form.get("details", "")
            color = request.form.get("color", "")
            values = {"title": title, "details": details, "color": color}
            if not title or len(title) > 120:
                error = "Enter a title of up to 120 characters."
            elif len(details) > 50000:
                error = "Keep the note details within 50,000 characters."
            elif color not in COLORS:
                error = "Choose one of the available background colors."
            elif note is None:
                note_id = db.execute(
                    "INSERT INTO note (title, details, color) VALUES (?, ?, ?)",
                    (title, details, color),
                ).lastrowid
            else:
                db.execute(
                    "UPDATE note SET title=?, details=?, color=?, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                    (title, details, color, note_id),
                )
            if error is None:
                if request.headers.get("X-Notes-Overlay") == "1":
                    return redirect(url_for(".index"), code=303)
                return redirect(url_for(".view", note_id=note_id), code=303)
    return render_template("notes/edit.html", note=note, values=values, colors=COLORS, error=error), 400 if error else 200


@notes.route("/<int:note_id>/delete", methods=["GET", "POST"])
def delete(note_id):
    with closing(connect()) as db, db:
        if request.method == "POST":
            if not db.execute("DELETE FROM note WHERE id=?", (note_id,)).rowcount:
                abort(404)
            return redirect(url_for(".index"), code=303)
        note = find_note(db, note_id)
    return render_template("notes/delete.html", note=note)
