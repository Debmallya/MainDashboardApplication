# Workroom

Workroom is a local Python dashboard for External Storage Manager, Local LLM Chat, and Notes Manager. The navigation clock shows the browser's local time and date.

## Run on Windows

Use Python 3.11 or later. From the project directory in PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

Choose which database to use each time you start Workroom:

```powershell
.\.venv\Scripts\python.exe app.py testdb
.\.venv\Scripts\python.exe app.py productiondb
```

- `testdb` creates `instance/testdb.sqlite3` and populates it once with sample HDD and SSD records and content sizes. Your changes to the test records persist between runs.
- `productiondb` creates `instance/productiondb.sqlite3` empty on its first run. Drives and content entered in this mode are stored there.

The database argument is required. Run one mode at a time because both use port 4000.

Open [Workroom](http://127.0.0.1:4000). Stop the server with Ctrl+C.

On macOS or Linux, use `python3 -m venv .venv`, then replace `.\.venv\Scripts\python.exe` with `.venv/bin/python` in the other commands.

## External Storage Manager

The desktop overview places the breakdown and drive inventory side by side. On small screens or long lists, the content area scrolls beneath the fixed navigation.

- Open **Content Types** from External Storage Manager to add, rename, or delete types. Deleting a type hides it from new selections while preserving existing entries and chart totals. Add the same name again to restore it.
- Select **Add drive**. Choose **HDD** or **SSD** and enter the drive name and total size. Content types are optional. Leave available size blank to calculate it from recorded content, or enter an available size to keep a manual reading. You can add types later with **Add content** or adjust their sizes with **Edit**.
- **By drive** shows the percentage of each drive occupied by content types and unclassified usage, plus the percentage available. Each bar represents 100% of its own drive. **By content** shows the overall capacity mix and ranked content types, with a filter for individual drives. Unclassified space is used capacity without a recorded content entry.
- Hover, focus, or tap a chart bar to see its capacity breakdown and exact byte counts. Press Escape to dismiss the details.
- The **Capacity split** bar shows the used and available shares for the current view. Select a legend item in **By drive** to highlight it across all drives, or choose **All** to reset.
- In **By content**, hover over either ring to see a slice's size, percentage, and byte count. Select a category to highlight its slice and show its size and share in the center. **Show all** resets the ring.
- On a drive page, choose **Delete drive** or **Delete** beside a content entry, then confirm. You can also delete an entry from its edit form. Deleting a drive removes its entries from the inventory and charts. Deleting an entry returns its size to available space on an automatically calculated drive, or to unclassified usage on a manually measured drive. These actions update Workroom records only.
- Sizes accept MB, GB, or TB using decimal units. Workroom stores exact byte counts and uses the capacity values you enter.

## Local LLM Chat

Start Ollama and install a chat model, then open **Local LLM Chat** from Workroom. The model picker lists installed chat models. Workroom connects to Ollama at `http://127.0.0.1:11434` by default. Set `OLLAMA_HOST` to use a different Ollama instance.

- To install from Workroom, select **Install model**, enter an Ollama model name such as `qwen3:4b`, and choose **Install**. Ollama downloads the model to its storage and Workroom refreshes the picker when the install completes.
- Responses stream as Markdown with highlighted code. Reasoning and image attachments depend on the selected model.
- Attach PDF, DOCX, text, or code files as context. Voice input uses local Whisper and may download its speech model on first use. Set `WHISPER_MODEL` to choose the speech model or `SUGGEST_MODEL` to choose the follow-up model.
- Conversations are stored in this browser separately for each Workroom database mode. You can import Markdown exports from the previous demo.

## Notes Manager

Select **New note** to save a title, plain-text details, and one of 20 background colors without leaving the grid. Each card has **View**, **Edit**, and **Delete** actions that use the same overlay. Deletion requires confirmation. Notes are stored separately in `testdb` and `productiondb`.

## Logging

Workroom writes logs to the console and to `logs/workroom.log`. It creates the folder automatically and keeps up to five archived files, rotating the active file at 5 MiB.

Interactive terminals show aligned timestamp, level, and source columns with color-coded severity. Set `NO_COLOR` to disable terminal colors. Redirected output and log files use plain text.

Each request entry records an Indian Standard Time timestamp (IST, UTC+05:30) such as `10th Dec 2026 16:08:03`, plus the HTTP method, route pattern, status, duration in milliseconds, and request ID. Use the `X-Request-ID` response header to find the matching entry and any associated exception traceback. Request entries omit query strings and form contents. Startup, shutdown, and Waitress messages go to the same log.

## Project structure

- `app.py` contains the dashboard, shared logging, and Waitress server.
- `storage.py` contains the External Storage Manager blueprint and SQLite schema.
- `templates/` contains the shared shell and application views.
- `static/` contains the shared styles and browser clock.
- `static/fonts/` contains Roboto for the interface, Bitcount Grid Double for the clock digits, and their open font licenses.
- `instance/` contains local databases and session keys. Back up `productiondb.sqlite3` to preserve your production inventory. Any existing `dashboard.sqlite3` from an earlier version is left in place.

The server binds to loopback on port 4000 for single-user local use.
