# APIOrbit

Send a spreadsheet to any API. Upload a CSV, write the payload once, and APIOrbit sends **one request per row**. You watch the results arrive and can open the exact request and response for any row.

No Postman, no build step. It runs with **Python** (nothing to install) or **Node.js**, and can also be hosted on **Vercel**.

## Three ways to use it

| Page | Address | Use it to |
|---|---|---|
| **Request** (home) | `/` | Send **one** request and read the response, like Postman. Method, address, params, headers, login, JSON body, then Send. |
| **Runner** | `/runner.html` | Upload a CSV and send **one request per row**. |
| **Sequence** | `/sequence.html` | Run **several APIs one after another** (API 1, then 2, then 3…), each on its own rows, with a wait between them. |

Switch between them with the **Request | Runner | Sequence** buttons at the top of every page.

**Request page:** the Response panel shows **Passed** or **Failed**, the status, time and size, and has Body, Headers and Request tabs. A 2xx is Passed. Any 4xx or 5xx is Failed with the message from the API, and so is a 200 whose body reports failures (a non-empty `failureList`, `failCount` above 0, `success: false`). Copy the body or a cURL command with one click. **History** keeps your last 15 requests on your computer; secrets in the address or headers are never saved. **New** clears everything. Ctrl+Enter sends.

## Sequence (several APIs in a row)

Example: five APIs. Press **Run all** and API 1 sends its rows, then APIOrbit waits (say 30 seconds), then API 2 starts by itself, and so on to API 5.

1. **Shared login** (step 1): the token used by every API. Any API can switch to its own token, its own API key, or no login.
2. **APIs, in order** (step 2): each API is a card with its own method, address, CSV, payload and options, exactly like the Runner.
   - **API name** (click the name in the card header) labels the API, for example "Create orders". The name appears on the card, in the progress list, the results table and filter, and the `api_name` column of the downloaded results. Leave it empty and it shows as "API 1", "API 2"…
   - **From row / To row** picks how much of the CSV to send (presets: All, First 1, 10, 100). With no CSV, the API is called once with the payload as written.
   - Between two cards: **Then wait [30] [seconds/minutes] before the next API** (presets: none, 30 s, 1 min, 5 min).
   - The tick box turns an API off without deleting it. Arrows reorder, the copy icon duplicates.
   - **Save as file / Open file** stores the whole sequence as `sequence.json` to reuse or share (tokens are never included).
3. **How to run** (step 3): choose **Automatic, with the waits** (Run all, described next) or **Manual, one API at a time**. In Manual mode the button reads **Run first API**, then **Run next: <name>**; nothing starts until you press it, the waits are not used, and you can edit the next API between runs. **Start over** clears the results and goes back to the first API. If you Stop an API, the button offers **Run again** for it, and its earlier rows are replaced.
4. **Run the sequence** (step 3): **Run all** (or Ctrl+Enter), **Stop**, and **Skip wait** to start the next API now. The track shows each API's progress and a countdown to the next one. Tick **Stop the sequence if an API has any failed rows** to halt on failures.

Results from every API go in one table (filter by API, passed or failed); click a row for the full request and response. **Download results** saves `sequence-results.csv` with `api_order, api_name, row, method, url, payload, http_status, result, latency_ms, attempts, error`.

The browser runs the sequence, so **keep the tab open** until it finishes. Browsers can slow timers in background tabs, so a long wait may finish a few seconds late if the tab is hidden. The APIs and data are remembered in this browser; tokens only for this tab.

## The payload (Runner)

In step 2 there is a box called **Payload (the JSON body)**. This is the JSON sent for every row. Your CSV columns are the variables.

CSV:

```
name,email,role
Alice,alice@example.com,admin
```

Payload:

```json
{
  "name": "{{name}}",
  "email": "{{email}}",
  "role": "{{role}}",
  "source": "apiorbit-test"
}
```

Row 1 sends `{"name": "Alice", "email": "alice@example.com", "role": "admin", "source": "apiorbit-test"}`.

- Write `{{column}}` wherever a row's value should go. Click a column chip to insert it at the cursor.
- The box fills itself with one field per column when you load a CSV. Edit it freely, add fixed values, nest objects. "Reset from my columns" starts over.
- Keep each `{{column}}` inside quotes. To send a number or true/false instead of text, tick the checkbox under the box. Values such as `01234` stay text.
- A preview under the box shows exactly what row 1 will send. Mistakes (invalid JSON, a name that isn't a CSV column) are explained there and block the run.
- **One column holds the whole JSON?** Write only `{{thatColumn}}` as the payload. Each row's cell is sent as the body exactly as it is (it must be valid JSON; a row with broken JSON is marked failed and not sent). This is filled in automatically when your CSV has a single column of JSON.
- **GET and DELETE have no body.** Columns are added to the address as query parameters automatically, or write `{{column}}` in the address yourself, e.g. `https://api.example.com/users/{{id}}`.

## Run it with Python (no Node needed)

Needs Python 3.8 or newer. Nothing to install.

```bash
cp .env.example .env        # Windows cmd: copy .env.example .env
# optional: edit .env and set ACCESS_PASSWORD (no other setup is needed)
python3 server.py           # Windows: py server.py
```

Open **http://localhost:3000**.

To let your team reach it from a server:

```bash
HOST=0.0.0.0 PORT=3000 python3 server.py
```

Always set `ACCESS_PASSWORD` when you do this, and put it behind HTTPS (for example Caddy or nginx as a reverse proxy), because logins and tokens pass through it. To keep it running after you log out: `nohup python3 server.py &`, or a systemd service.

## Run it with Node (optional)

```bash
npm run dev                 # or: node dev-server.js
```

## Deploy to Vercel (optional)

1. Put this folder in a GitHub repository and import it on vercel.com. Set **Framework Preset** to **Other**, and leave build settings empty.
2. Add the environment variables below under **Settings, Environment Variables**, then redeploy.

On Vercel the browser tab runs the batch and calls the server once per row, so **keep the tab open until the run finishes**.

## Settings (`.env` file, or Vercel environment variables)

| Name | Required | What it does |
|---|---|---|
| `ALLOWED_HOSTS` | No | Optional lock-down. Leave it out and APIOrbit calls any API. If you set it (e.g. `api.example.com,*.example.org`), only those hosts work. |
| `ALLOW_PRIVATE_HOSTS` | No | Set to `1` to let a hosted server call private/internal addresses. See Security. |
| `ACCESS_PASSWORD` | Strongly recommended | Shared team password. Without it, anyone who can open the page can use it. |
| `API_TOKEN` | Optional | A token kept on the server. Teammates tick "Use the shared team token" and never see it. |
| `HOST`, `PORT` | Optional | Python and Node servers only. Defaults: `127.0.0.1` and `3000`. |

## Which file do I edit?

| I want to change | Edit this file |
|---|---|
| The app name | `public/index.html` and `public/runner.html`: the `<title>`, the `<h1>`, and the favicon. Also `package.json` if you like. |
| Colours and look (light and dark) | `public/styles.css`: the two blocks at the very top, `:root` (light) and `[data-theme='dark']`; the rest of the file is layout and effects |
| Fonts | `public/index.html` (the Google Fonts link) and the `--display` / `--sans` lines at the top of `public/styles.css` |
| Wording, labels, layout of the Request page | `public/index.html` (page) and `public/simple.js` (behaviour) |
| Wording, labels, layout of the Runner page | `public/runner.html` |
| What the New button resets | `public/app.js`: `newRequest` (Runner), `public/simple.js`: `newRequest` (Request) |
| Look of the Request page | `public/simple.css` |
| Sequence page: layout / behaviour / look | `public/sequence.html` / `public/sequence.js` / `public/sequence.css` |
| How the payload is filled in | `public/app.js`: `fillText`, `fillValue`, `buildSpec`, `planProblem` |
| What counts as a pass | `public/app.js`: `evaluate` (or the "More options" boxes in the page) |
| Retry behaviour | `public/app.js`: `runRow` |
| Columns in `results.csv` | `public/app.js`: `exportCsv` |
| Password, token, optional host lock-down | `.env` |
| The Python server | `server.py` |
| The Node / Vercel server | `api/proxy.js`, `api/config.js`, `dev-server.js`, `vercel.json` |

## "is a private or internal address"

APIOrbit can call any API with no setup. The one exception: when it runs on a server other people can reach (Vercel, or `HOST=0.0.0.0`), it refuses addresses like `localhost`, `10.x.x.x` and `192.168.x.x`, so nobody can use your server to probe your internal network.

- Running on your own computer (`python3 server.py`): these addresses work, nothing to do.
- Hosted, and you do need an internal API: set `ALLOW_PRIVATE_HOSTS=1` and set `ACCESS_PASSWORD`.

## Results

- **New** (top right) clears the address, login, CSV, payload, options and results so you can start a different API request from scratch. It asks first if there is anything to lose, and keeps your theme and team password.

- **Delay between requests** (in milliseconds) sits right above the Send button, with presets for none, 250 ms, 500 ms, 1 s and 2 s. One at a time, it waits that long after each request. With "Several at once", each parallel lane waits that long between its own requests. A note under the box estimates the total waiting time.
- **Send all rows** (or Ctrl+Enter). **Stop** cancels. **Retry failed** re-sends only the failures.
- Click any row, or any bar on the tape, to see what was sent and what came back. **Copy as cURL** reproduces it.
- **Download results** saves `results.csv` with the columns `row, payload, http_status, result, latency_ms, attempts, error`. `payload` is the filled JSON that was actually sent.
- **More options** holds extra headers, one-at-a-time or several-at-once, retries, timeout, and the pass rule. By default a row passes on status 200 or 201. Any 4xx is shown as `Error 4xx` and any 5xx as `Server error 5xx`, with the message from the response. A 200 whose body reports a failure (a non-empty `failureList`, `failCount` above 0, `success: false`, `status: "error"`) is also marked failed, with the reason from the list; untick "Fail a 200 when the response lists failures" in More options to turn that off. Optionally fill "response contains" (e.g. `id` or `data.order.id`) to also require that field in the JSON response.

## Security

- Any public API can be called. A hosted server refuses private and internal addresses (checked after DNS lookup) unless `ALLOW_PRIVATE_HOSTS=1`. Set `ALLOWED_HOSTS` if you want to lock it to specific APIs.
- Set `ACCESS_PASSWORD` on any server others can reach, otherwise anyone with the link can send requests from it.
- Redirects are not followed, so a redirect cannot lead to an unchecked address.
- Tokens and API keys are replaced with `***` in every address, header and body shown or exported.
- The token lives in the browser tab only. CSV data is never stored on the server.
- Cells in `results.csv` that start with `=`, `+`, `-` or `@` are prefixed so spreadsheets don't run them as formulas.
- The page ships with a strict Content Security Policy.

## Limits

- Each request has a 25 second maximum timeout.
- CSV files up to 5 MB. The table shows the first 1,000 rows at a time; the tape and `results.csv` include every row.
- Response bodies over 200,000 characters are cut in the viewer.

## Files

```
public/index.html   Request page (one request, like Postman)
public/simple.js    Request page behaviour
public/simple.css   Request page look
public/runner.html  Runner page (CSV, one request per row)
public/app.js       Runner behaviour
public/sequence.html Sequence page (several APIs one after another)
public/sequence.js  Sequence behaviour
public/sequence.css Sequence look
public/styles.css   colours and look (both pages)
public/extras.css   extra effects, big-screen layout, Request | Runner switch
public/extras.js    Analytics and server warm-up
public/sample.csv   example data
server.py           Python server (no Node needed)
dev-server.js       Node server (same job)
api/                Vercel versions of the server routes
vercel.json         Vercel settings and security headers
.env.example        copy to .env
```

## Speed (switching pages on Vercel)

- **Files are cached.** Every CSS/JS link in the three `.html` files ends in `?v=20261204`. Vercel tells browsers to keep those files for a year, so switching pages doesn't re-download or re-check them.
  **When you change any `.css` or `.js` file, change that number** (in all three `.html` files, e.g. to `?v=20261204`) so browsers pick up the new version.
- **The next page loads before you click.** `public/speculation-rules.json` (sent with the `Speculation-Rules` header in `vercel.json`) lets Chrome and Edge load a page in the background as you hover its tab, so the switch is instant. Other browsers fetch the page early instead.
- **`/api/config` is cached for 5 minutes** in the browser, and the wake-up ping to `/api/proxy` is sent once per tab every few minutes instead of on every page.

## Remembered logins

Under every token box there is **Remember on this computer** (on by default). When it's on, the token, the team password, each Sequence API's own token and the Request page form are kept in this browser, so a new tab or a new day doesn't ask for them again, and **New** keeps the token. Turn it off on a shared computer: that deletes the saved copies, and logins then last only for the current tab.