# FrameSync

FrameSync is a Node.js backend service that crawls a web app, takes full-page screenshots of every route, and exports them as frames into a Figma file — all triggered via a simple REST API.

---

## What it does

1. Accepts a job request with a site URL and a Figma token.
2. Uses Playwright (headless Chromium) to BFS-crawl all internal routes (up to 50).
3. Takes a full-page 1440 × auto screenshot of each route.
4. Creates a new Figma file named **"FrameSync Export"**.
5. Uploads every screenshot as an image and places it inside a named FRAME node.
6. Reports `status: "complete"` along with the Figma file URL when done.

---

## Setup

### 1. Clone & install

```bash
git clone https://github.com/Patrickjup/lovabletofigma.git
cd lovabletofigma
npm install
npx playwright install chromium
```

### 2. Configure environment variables

```bash
cp .env.example .env
```

Edit `.env`:

```env
SUPABASE_URL=https://xxxx.supabase.co
SUPABASE_SERVICE_KEY=your_supabase_service_role_key
PORT=3000
```

### 3. Run locally

```bash
node server.js
```

The server starts on `http://localhost:3000`.

---

## Supabase table

Create a `jobs` table in your Supabase project with at least these columns:

| Column | Type |
|---|---|
| id | uuid (primary key, default gen_random_uuid()) |
| user_id | uuid |
| source_url | text |
| figma_token | text |
| project_id | text |
| auth_cookie | text |
| excluded_routes | jsonb |
| status | text |
| figma_url | text |
| screens_captured | integer |
| error_message | text |
| created_at | timestamptz |
| completed_at | timestamptz |

---

## API endpoints

### `GET /health`

```bash
curl http://localhost:3000/health
# {"ok":true,"timestamp":"2024-01-01T00:00:00.000Z"}
```

---

### `POST /api/v1/jobs`

Start a new FrameSync export job.

**Headers:**
- `Authorization: Bearer <supabase_jwt>`
- `Content-Type: application/json`

**Body:**

```json
{
  "source_url": "https://your-app.com",
  "figma_token": "figd_xxxxxxxxxxxx",
  "project_id": "optional-supabase-project-id",
  "auth_cookie": "session=abc123",
  "excluded_routes": ["/admin", "/logout"]
}
```

**Example:**

```bash
curl -X POST http://localhost:3000/api/v1/jobs \
  -H "Authorization: Bearer YOUR_SUPABASE_JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "source_url": "https://your-app.com",
    "figma_token": "figd_xxxx",
    "excluded_routes": ["/logout"]
  }'
```

**Response:**

```json
{ "job_id": "uuid-here", "status": "pending" }
```

---

### `GET /api/v1/jobs/:id`

Poll job status.

```bash
curl http://localhost:3000/api/v1/jobs/YOUR_JOB_ID \
  -H "Authorization: Bearer YOUR_SUPABASE_JWT"
```

**Response (complete):**

```json
{
  "id": "uuid",
  "status": "complete",
  "figma_url": "https://figma.com/file/XXXX",
  "screens_captured": 12,
  "completed_at": "2024-01-01T00:01:23.000Z"
}
```

Status values: `pending` → `running` → `complete` | `error`

---

## Deploy to Railway

### 1. Push to GitHub

```bash
git push -u origin main
```

### 2. Create a Railway project

1. Go to [railway.app](https://railway.app) and sign in.
2. Click **New Project** → **Deploy from GitHub repo**.
3. Select `Patrickjup/lovabletofigma`.
4. Railway auto-detects the `railway.json` and starts building.

### 3. Add environment variables

In your Railway project → **Variables** tab, add:

| Key | Value |
|---|---|
| `SUPABASE_URL` | `https://xxxx.supabase.co` |
| `SUPABASE_SERVICE_KEY` | Your Supabase service role key |
| `PORT` | `3000` (Railway sets this automatically, but add it for safety) |

### 4. Get your URL

Railway provides a public URL like:

```
https://lovabletofigma-production.up.railway.app
```

### 5. Set in Lovable

In your Lovable project settings, add an environment variable:

```
VITE_BACKEND_URL=https://lovabletofigma-production.up.railway.app
```

Then in your Lovable frontend code, use:

```js
const API = import.meta.env.VITE_BACKEND_URL;
```
