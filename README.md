# Workroom

Workroom is a local Python dashboard for purpose-built applications. Its first module is Storage Drives. The home clock shows the browser's local time and date.

## Run on Windows

Use Python 3.11 or later. From the project directory in PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

Open [Workroom](http://127.0.0.1:4000). Stop the server with Ctrl+C.

On macOS or Linux, use `python3 -m venv .venv`, then replace `.\.venv\Scripts\python.exe` with `.venv/bin/python` in the other commands.

## Storage Drives

- Open **Content Types** from Storage Drives to define or rename reusable types such as Photos or Backups.
- Select **Add drive**. Choose **HDD** or **SSD**, enter the drive name and capacities, and select at least one content type with an occupied size. You can record more types later with **Add content** or adjust existing sizes with **Edit**.
- Switch between **By drive** and **By content** to compare drive capacities or review occupied space by category. Unclassified space is used capacity without a recorded content entry.
- Hover, focus, or tap a chart bar to see its capacity breakdown, category sizes, or contributing drives. Press Escape to dismiss the details.
- Sizes accept MB, GB, or TB using decimal units. Workroom stores exact byte counts and uses the capacity values you enter.

## Logging

Workroom writes logs to the console and to `logs/workroom.log`. It creates the folder automatically and keeps up to five archived files, rotating the active file at 5 MiB.

Each request entry records an Indian Standard Time timestamp (IST, UTC+05:30) such as `10th Dec 2026 16:08:03`, plus the HTTP method, route pattern, status, duration in milliseconds, and request ID. Use the `X-Request-ID` response header to find the matching entry and any associated exception traceback. Request entries omit query strings and form contents. Startup, shutdown, and Waitress messages go to the same log.

## Project structure

- pp.py contains the dashboard, shared logging, and Waitress server.
- storage.py contains the Storage Drives blueprint and SQLite schema.
- `templates/` contains the shared shell and application views.
- `static/` contains the shared styles and browser clock.
- `instance/` is created at runtime and contains local data. Back up `dashboard.sqlite3` to preserve your drive inventory.

The server binds to loopback on port 4000 for single-user local use.
