# Workroom

Workroom is a local Python dashboard for launching and creating independent Notes and Checklist applications. Each application gets its own tile and a shared interface. The home clock shows the browser's local time and date. SQLite stores applications, notes, and tasks between restarts.

## Run on Windows

Use Python 3.11 or later. From the project directory in PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

Open [Workroom](http://127.0.0.1:4000). Stop the server with Ctrl+C.

On macOS or Linux, use `python3 -m venv .venv`, then replace `.\.venv\Scripts\python.exe` with `.venv/bin/python` in the other commands.

## Use the dashboard

- Open a tile to enter its application. Select **Overview** to return to the dashboard.
- Select **New application** to create a separate Notes or Checklist workspace. Its tile appears on the dashboard.
- Save notes from the editor. In a checklist, add tasks, check them off, or remove them.

## Logging

Workroom writes logs to the console and to `logs/workroom.log`. It creates the folder automatically and keeps up to five archived files, rotating the active file at 5 MiB.

Each request entry records an Indian Standard Time timestamp (IST, UTC+05:30) such as `10th Dec 2026 16:08:03`, plus the HTTP method, route pattern, status, duration in milliseconds, and request ID. Use the `X-Request-ID` response header to find the matching entry and any associated exception traceback. Request entries omit query strings and form contents. Startup, shutdown, and Waitress messages go to the same log.

## Project structure

- `app.py` contains the Flask routes, SQLite storage, and Waitress server.
- `templates/` contains the shared shell and application views.
- `static/` contains the shared styles and browser clock.
- `instance/` is created at runtime and contains local data. Back up `dashboard.sqlite3` to preserve your workspaces.

The server binds to loopback on port 4000 for single-user local use. To add a new application type, add its metadata to `KINDS`, handle its actions in the workspace route, and extend the workspace template.
