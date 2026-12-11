from collections import defaultdict
from contextlib import closing
from decimal import Decimal
import re
import sqlite3

from flask import Blueprint, abort, current_app, redirect, render_template, request, url_for


storage = Blueprint("storage", __name__, url_prefix="/apps/storage")
UNITS = {"MB": 10**6, "GB": 10**9, "TB": 10**12}
DRIVE_TYPES = ("HDD", "SSD")
CHART_COLORS = ("#376b57", "#397598", "#8563a4", "#ad573a", "#a37b2e", "#417b83")
UNCLASSIFIED_COLOR = "#849093"
AVAILABLE_COLOR = "#bdcf8d"
USED_COLOR = "#527963"


def connect(database_path):
    db = sqlite3.connect(database_path)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def initialize(database_path, *, seed=False):
    with closing(connect(database_path)) as db, db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS drive (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                type TEXT NOT NULL,
                total_bytes INTEGER NOT NULL CHECK (total_bytes > 0),
                free_bytes INTEGER NOT NULL CHECK (free_bytes BETWEEN 0 AND total_bytes),
                details TEXT NOT NULL DEFAULT '',
                auto_free INTEGER NOT NULL DEFAULT 0 CHECK (auto_free IN (0, 1))
            );
            CREATE TABLE IF NOT EXISTS drive_content (
                id INTEGER PRIMARY KEY,
                drive_id INTEGER NOT NULL REFERENCES drive(id),
                name TEXT NOT NULL,
                category TEXT NOT NULL,
                size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
                details TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS drive_content_drive ON drive_content(drive_id);
            CREATE TABLE IF NOT EXISTS content_type (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                name_key TEXT NOT NULL UNIQUE,
                active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
            );
        """)
        db.execute("BEGIN IMMEDIATE")
        if not any(column["name"] == "auto_free" for column in db.execute("PRAGMA table_info(drive)")):
            db.execute("ALTER TABLE drive ADD COLUMN auto_free INTEGER NOT NULL DEFAULT 0 CHECK (auto_free IN (0, 1))")
        if not any(column["name"] == "active" for column in db.execute("PRAGMA table_info(content_type)")):
            db.execute("ALTER TABLE content_type ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))")
        categories = db.execute("SELECT DISTINCT category FROM drive_content").fetchall()
        db.executemany(
            "INSERT OR IGNORE INTO content_type (name, name_key) VALUES (?, ?)",
            [(row["category"], row["category"].casefold()) for row in categories],
        )
        if seed:
            seed_test_data(db)


def seed_test_data(db):
    db.execute("CREATE TABLE IF NOT EXISTS seed_history (name TEXT PRIMARY KEY)")
    marker = db.execute("INSERT OR IGNORE INTO seed_history VALUES ('sample-drives')")
    if not marker.rowcount:
        return

    mb, gb, tb = (UNITS[unit] for unit in ("MB", "GB", "TB"))
    samples = (
        ("Archive HDD", "HDD", 4 * tb, 1600 * gb, [
            ("Backups", 1500 * gb), ("Photos", 550 * gb), ("Video", 240 * gb),
        ]),
        ("Workstation SSD", "SSD", 1 * tb, 225 * gb, [
            ("Projects", 430 * gb), ("Photos", 85 * gb), ("Backups", 16750 * mb),
        ]),
        ("Travel SSD", "SSD", 500 * gb, 310 * gb, [
            ("Photos", 72 * gb), ("Documents", 850 * mb), ("Video", 110 * gb),
        ]),
    )
    for name, kind, total, free, entries in samples:
        drive_id = db.execute(
            "INSERT INTO drive (name, type, total_bytes, free_bytes) VALUES (?, ?, ?, ?)",
            (name, kind, total, free),
        ).lastrowid
        db.executemany(
            "INSERT OR IGNORE INTO content_type (name, name_key) VALUES (?, ?)",
            [(label, label.casefold()) for label, _ in entries],
        )
        insert_content(db, drive_id, entries)


@storage.app_template_filter("capacity")
def capacity(size):
    unit = next((unit for unit in reversed(UNITS) if size >= UNITS[unit]), "MB")
    amount = f"{Decimal(size) / UNITS[unit]:,.3f}".rstrip("0").rstrip(".")
    return f"{amount} {unit}" if amount != "0" or not size else "<0.001 MB"


@storage.app_template_filter("capacity_share")
def capacity_share(amount, total):
    if not total or not amount:
        return "0%"
    share = Decimal(amount) * 100 / total
    if share < Decimal("0.01"):
        return "<0.01%"
    if Decimal("99.995") <= share < 100:
        return ">99.99%"
    return f"{share:.2f}".rstrip("0").rstrip(".") + "%"


def size_value(form, field, label, *, allow_zero=False):
    raw, unit = form.get(field, "").strip(), form.get(f"{field}_unit")
    if unit not in UNITS or not re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,6})?", raw):
        raise ValueError(f"Enter {label} in MB, GB or TB with up to six decimal places.")
    size = int(Decimal(raw) * UNITS[unit])
    if size > 10**18 or (not allow_zero and size == 0):
        raise ValueError(f"Enter a valid {label} up to 1,000,000 TB.")
    return size


def input_size(size, field):
    unit = next(
        (unit for unit in reversed(UNITS) if size >= UNITS[unit] and size % (UNITS[unit] // 10**6) == 0),
        "MB",
    )
    return {field: format(Decimal(size) / UNITS[unit], "f"), f"{field}_unit": unit}


def record_fields(form, type_key):
    name, kind = form.get("name", "").strip(), form.get(type_key, "").strip()
    details = form.get("details", "").strip()
    if not name or len(name) > 80 or not kind or len(kind) > 60 or len(details) > 4000:
        raise ValueError(f"Enter a name and {type_key}, and keep details under 4,001 characters.")
    return name, kind, details


def get_drive(db, drive_id):
    drive = db.execute("SELECT * FROM drive WHERE id = ?", (drive_id,)).fetchone()
    if drive is None:
        abort(404)
    return drive


def get_content(db, drive_id, item_id):
    item = db.execute(
        "SELECT * FROM drive_content WHERE id = ? AND drive_id = ?", (item_id, drive_id)
    ).fetchone()
    if item is None:
        abort(404)
    return item


def content_capacity(drive):
    return drive["total_bytes"] if drive["auto_free"] else drive["total_bytes"] - drive["free_bytes"]


def update_auto_free(db, drive, recorded):
    if drive["auto_free"]:
        db.execute(
            "UPDATE drive SET free_bytes = ? WHERE id = ?",
            (drive["total_bytes"] - recorded, drive["id"]),
        )


def content_options(db, existing=()):
    recorded = {row["category"].casefold() for row in existing}
    return {
        str(row["id"]): row["name"]
        for row in db.execute("SELECT * FROM content_type WHERE active = 1 ORDER BY name COLLATE NOCASE, id")
        if row["name_key"] not in recorded
    }


def selected_content(values, options, remaining, *, required):
    selected = set(values.getlist("selected"))
    if (required and not selected) or not selected.issubset(options):
        raise ValueError("Select at least one available content type and enter its occupied size.")
    entries = [
        (name, size_value(values, f"size_{key}", f"the occupied size for {name}"))
        for key, name in options.items() if key in selected
    ]
    if sum(size for _, size in entries) > remaining:
        raise ValueError("The selected sizes exceed the space available for content on this drive.")
    return entries


def insert_content(db, drive_id, entries):
    db.executemany(
        "INSERT INTO drive_content (drive_id, name, category, size_bytes) VALUES (?, ?, ?, ?)",
        [(drive_id, name, name, size) for name, size in entries],
    )


@storage.route("/content-types", methods=["GET", "POST"])
def catalog():
    error = None
    name = request.form.get("type_name", "").strip()
    type_id = request.form.get("type_id", "")
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        if request.method == "POST":
            db.execute("BEGIN IMMEDIATE")
        options = content_options(db)
        if request.method == "POST":
            match = db.execute(
                "SELECT id, active FROM content_type WHERE name_key = ?", (name.casefold(),)
            ).fetchone()
            if not name or len(name) > 60:
                error = "Enter a content type name of up to 60 characters."
            elif match and str(match["id"]) != type_id and (match["active"] or type_id):
                error = (
                    "That content type already exists." if match["active"]
                    else "That name belongs to a deleted type. Add it again to restore it."
                )
            elif type_id:
                if type_id not in options:
                    abort(404)
                previous = options[type_id].casefold()
                categories = db.execute("SELECT DISTINCT category FROM drive_content").fetchall()
                db.execute(
                    "UPDATE content_type SET name=?, name_key=? WHERE id=?", (name, name.casefold(), type_id)
                )
                db.executemany(
                    "UPDATE drive_content SET name=CASE WHEN name=category THEN ? ELSE name END, category=? WHERE category=?",
                    [(name, name, row["category"]) for row in categories if row["category"].casefold() == previous],
                )
            else:
                db.execute(
                    "INSERT INTO content_type (name, name_key) VALUES (?, ?) "
                    "ON CONFLICT(name_key) DO UPDATE SET active = 1",
                    (name, name.casefold()),
                )
            if not error:
                return redirect(url_for(".catalog"), code=303)
    return render_template(
        "storage/catalog.html", options=options, error=error, type_name=name, type_id=type_id,
    ), 400 if error else 200


@storage.route("/content-types/<int:type_id>/delete", methods=["GET", "POST"])
def delete_content_type(type_id):
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        if request.method == "POST":
            if not db.execute("UPDATE content_type SET active = 0 WHERE id = ? AND active = 1", (type_id,)).rowcount:
                abort(404)
            return redirect(url_for(".catalog"), code=303)
        item = db.execute("SELECT name FROM content_type WHERE id = ? AND active = 1", (type_id,)).fetchone()
        if item is None:
            abort(404)
    return render_template("storage/confirm_type_removal.html", name=item["name"])


@storage.get("/")
def index():
    view = request.args.get("view", "drives")
    if view not in ("drives", "content"):
        abort(404)
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        db.execute("BEGIN")
        drives = db.execute("SELECT * FROM drive ORDER BY name COLLATE NOCASE, id").fetchall()
        items = db.execute("SELECT drive_id, category, size_bytes FROM drive_content ORDER BY id").fetchall()
    selected_drive = None
    if view == "content" and request.args.get("drive"):
        drive_id = request.args.get("drive", type=int)
        selected_drive = next((drive for drive in drives if drive["id"] == drive_id), None)
        if selected_drive is None:
            abort(404)
    chart_drives = [selected_drive] if selected_drive else drives
    total = sum(drive["total_bytes"] for drive in chart_drives)
    free = sum(drive["free_bytes"] for drive in chart_drives)
    used = total - free
    drive_sizes = defaultdict(lambda: defaultdict(int))
    labels = {}
    for item in items:
        key = item["category"].casefold()
        drive_sizes[item["drive_id"]][key] += item["size_bytes"]
        labels.setdefault(key, item["category"])
    colors = {
        key: CHART_COLORS[index] if index < len(CHART_COLORS) else f"hsl({index * 137 % 360} 40% 40%)"
        for index, key in enumerate(sorted(labels))
    }
    categories = defaultdict(list)
    content_by_drive = {}
    for drive in chart_drives:
        sizes = drive_sizes[drive["id"]]
        content_by_drive[drive["id"]] = [
            (labels[key], colors[key], size) for key, size in sorted(sizes.items())
        ]
        for key, size in sizes.items():
            categories[key].append((drive["name"], size))
    unclassified_by_drive = {
        drive["id"]: drive["total_bytes"] - drive["free_bytes"] - sum(drive_sizes[drive["id"]].values())
        for drive in chart_drives
    }
    breakdown = sorted(
        [
            ("category", labels[key], colors[key], sum(size for _, size in contributors), contributors)
            for key, contributors in categories.items()
        ],
        key=lambda entry: (-entry[3], entry[1].casefold()),
    )
    if unclassified := sum(unclassified_by_drive.values()):
        breakdown.append((
            "unclassified", "Unclassified space", UNCLASSIFIED_COLOR, unclassified,
            [(drive["name"], unclassified_by_drive[drive["id"]]) for drive in chart_drives
             if unclassified_by_drive[drive["id"]]],
        ))
    breakdown.append((
        "available", "Available space", AVAILABLE_COLOR, free,
        [(drive["name"], drive["free_bytes"]) for drive in chart_drives if drive["free_bytes"]],
    ))
    ring_stops = []
    ring_slices = []
    offset = 0
    for index, (_, _, color, size, _) in enumerate(breakdown, start=1):
        if size:
            end = offset + size
            end_share = end / total * 100
            interval = f"{offset / total * 100:.12f}% {end_share:.12f}%"
            ring_stops.append(f"{color} {interval}")
            ring_slices.append({"index": str(index), "color": color, "interval": interval, "end": end_share})
            offset = end
    drive_segments = {
        drive["id"]: [
            *((color, size, f"category:{label}") for label, color, size in content_by_drive[drive["id"]]),
            (UNCLASSIFIED_COLOR, unclassified_by_drive[drive["id"]], "unclassified"),
            (AVAILABLE_COLOR, drive["free_bytes"], "available"),
        ]
        for drive in chart_drives
    }
    return render_template(
        "storage/index.html", drives=drives, view=view, total=total, free=free,
        used=used, breakdown=breakdown, selected_drive=selected_drive,
        ring_gradient=", ".join(ring_stops), ring_slices=ring_slices,
        ring_usage=[
            {
                "ringName": label, "ringValue": capacity(size),
                "ringPercent": capacity_share(size, total), "ringBytes": f"{size:,} B",
            }
            for label, size in (("Used space", used), ("Available space", free))
        ],
        content_by_drive=content_by_drive, unclassified_by_drive=unclassified_by_drive,
        drive_segments=drive_segments, chart_drives=chart_drives,
        capacity_segments=[(USED_COLOR, used, "used"), (AVAILABLE_COLOR, free, "available")],
    )


@storage.get("/<int:drive_id>")
def detail(drive_id):
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        db.execute("BEGIN")
        drive = get_drive(db, drive_id)
        items = db.execute(
            "SELECT * FROM drive_content WHERE drive_id = ? ORDER BY name COLLATE NOCASE, id",
            (drive_id,),
        ).fetchall()
    used = drive["total_bytes"] - drive["free_bytes"]
    return render_template(
        "storage/detail.html", drive=drive, items=items, used=used,
        unclassified=used - sum(item["size_bytes"] for item in items),
    )


@storage.route("/new", methods=["GET", "POST"])
@storage.route("/<int:drive_id>/edit", methods=["GET", "POST"])
def drive_form(drive_id=None):
    error = None
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        if request.method == "POST":
            db.execute("BEGIN IMMEDIATE")
        drive = get_drive(db, drive_id) if drive_id is not None else None
        existing = db.execute(
            "SELECT category, size_bytes FROM drive_content WHERE drive_id = ?", (drive_id,)
        ).fetchall() if drive else []
        options = content_options(db, existing)
        if request.method == "POST":
            values = request.form
            try:
                name, kind, details = record_fields(values, "type")
                if kind not in DRIVE_TYPES:
                    raise ValueError("Choose HDD or SSD as the drive type.")
                total = size_value(values, "total", "total size")
                auto_free = not values.get("free", "").strip()
                free = 0 if auto_free else size_value(values, "free", "available size", allow_zero=True)
                if free > total:
                    raise ValueError("Available size cannot exceed total size.")
                recorded = sum(row["size_bytes"] for row in existing)
                remaining = total - free - recorded
                if remaining < 0:
                    raise ValueError("Used space must cover the sizes of all recorded content.")
                entries = selected_content(values, options, remaining, required=False)
                if auto_free:
                    free = total - recorded - sum(size for _, size in entries)
                if drive:
                    db.execute(
                        "UPDATE drive SET name=?, type=?, total_bytes=?, free_bytes=?, details=?, auto_free=? WHERE id=?",
                        (name, kind, total, free, details, auto_free, drive_id),
                    )
                else:
                    drive_id = db.execute(
                        "INSERT INTO drive (name, type, total_bytes, free_bytes, details, auto_free) VALUES (?, ?, ?, ?, ?, ?)",
                        (name, kind, total, free, details, auto_free),
                    ).lastrowid
                insert_content(db, drive_id, entries)
                return redirect(url_for(".detail", drive_id=drive_id), code=303)
            except ValueError as exc:
                error = str(exc)
        elif drive:
            values = dict(drive) | input_size(drive["total_bytes"], "total")
            if not drive["auto_free"]:
                values.update(input_size(drive["free_bytes"], "free"))
            legacy_type = drive["type"].upper()
            values["type"] = next((kind for kind in DRIVE_TYPES if kind in legacy_type), "")
        else:
            values = {}
    return render_template(
        "storage/form.html", values=values, error=error, drive=drive, units=UNITS,
        heading="Edit drive" if drive else "Add drive", content=False, drive_types=DRIVE_TYPES,
        options=options, selected=request.form.getlist("selected"), selection_required=False,
    ), 400 if error else 200


@storage.route("/<int:drive_id>/content/new", methods=["GET", "POST"])
def add_content(drive_id):
    error = None
    values = request.form
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        if request.method == "POST":
            db.execute("BEGIN IMMEDIATE")
        drive = get_drive(db, drive_id)
        existing = db.execute(
            "SELECT category, size_bytes FROM drive_content WHERE drive_id = ?", (drive_id,)
        ).fetchall()
        recorded = sum(row["size_bytes"] for row in existing)
        remaining = content_capacity(drive) - recorded
        options = content_options(db, existing)
        if request.method == "POST":
            try:
                entries = selected_content(values, options, remaining, required=True)
                insert_content(db, drive_id, entries)
                update_auto_free(db, drive, recorded + sum(size for _, size in entries))
                return redirect(url_for(".detail", drive_id=drive_id), code=303)
            except ValueError as exc:
                error = str(exc)
    return render_template(
        "storage/add_content.html", drive=drive, options=options, selected=values.getlist("selected"),
        values=values, units=UNITS, error=error, remaining=remaining, selection_required=True,
    ), 400 if error else 200


@storage.route("/<int:drive_id>/content/<int:item_id>/edit", methods=["GET", "POST"])
def content_form(drive_id, item_id):
    error = None
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        if request.method == "POST":
            db.execute("BEGIN IMMEDIATE")
        drive = get_drive(db, drive_id)
        item = get_content(db, drive_id, item_id)
        if request.method == "POST":
            values = request.form
            try:
                name, category, details = record_fields(
                    {**values, "category": item["category"]}, "category"
                )
                size = size_value(values, "size", "content size")
                sizes = db.execute(
                    "SELECT size_bytes FROM drive_content WHERE drive_id = ? AND id != ?",
                    (drive_id, item_id),
                )
                recorded = size + sum(row["size_bytes"] for row in sizes)
                if recorded > content_capacity(drive):
                    raise ValueError("Recorded content exceeds the available space for this drive.")
                db.execute(
                    "UPDATE drive_content SET name=?, size_bytes=?, details=? WHERE id=?",
                    (name, size, details, item_id),
                )
                update_auto_free(db, drive, recorded)
                return redirect(url_for(".detail", drive_id=drive_id), code=303)
            except ValueError as exc:
                error = str(exc)
        else:
            values = dict(item) | input_size(item["size_bytes"], "size")
    return render_template(
        "storage/form.html", values=values, error=error, drive=drive, units=UNITS,
        heading="Edit content", content=True, category=item["category"], item_id=item["id"],
    ), 400 if error else 200


@storage.route("/<int:drive_id>/delete", methods=["GET", "POST"])
def delete_drive(drive_id):
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        if request.method == "POST":
            db.execute("BEGIN IMMEDIATE")
        drive = get_drive(db, drive_id)
        if request.method == "POST":
            db.execute("DELETE FROM drive_content WHERE drive_id = ?", (drive_id,))
            db.execute("DELETE FROM drive WHERE id = ?", (drive_id,))
            return redirect(url_for(".index"), code=303)
    return render_template("storage/confirm_removal.html", drive=drive, item=None)


@storage.route("/<int:drive_id>/content/<int:item_id>/remove", methods=["GET", "POST"])
def remove_content(drive_id, item_id):
    with closing(connect(current_app.config["STORAGE_DATABASE"])) as db, db:
        if request.method == "POST":
            db.execute("BEGIN IMMEDIATE")
        drive = get_drive(db, drive_id)
        item = get_content(db, drive_id, item_id)
        if request.method == "POST":
            db.execute("DELETE FROM drive_content WHERE id = ? AND drive_id = ?", (item_id, drive_id))
            update_auto_free(db, drive, drive["total_bytes"] - drive["free_bytes"] - item["size_bytes"])
            return redirect(url_for(".detail", drive_id=drive_id), code=303)
    return render_template("storage/confirm_removal.html", drive=drive, item=item)
