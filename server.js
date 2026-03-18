import Fastify from 'fastify';
import cors from '@fastify/cors';
import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';
import fetch from 'node-fetch';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const PORT = parseInt(process.env.PORT || '3000', 10);

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('Missing required environment variables: SUPABASE_URL, SUPABASE_SERVICE_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

const fastify = Fastify({ logger: true });

await fastify.register(cors, { origin: '*' });

// ── Auth helper ────────────────────────────────────────────────────────────────

async function verifyToken(request, reply) {
  const auth = request.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return reply.code(401).send({ error: 'Missing or invalid Authorization header' });
  }
  const token = auth.slice(7);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) {
    return reply.code(401).send({ error: 'Invalid or expired token' });
  }
  request.user = data.user;
}

// ── Routes ─────────────────────────────────────────────────────────────────────

fastify.get('/health', async () => ({ ok: true, timestamp: new Date() }));

fastify.post('/api/v1/jobs', async (request, reply) => {
  await verifyToken(request, reply);
  if (reply.sent) return;

  const { source_url, figma_token, project_id, auth_cookie, excluded_routes = [] } = request.body || {};

  if (!source_url || !figma_token) {
    return reply.code(400).send({ error: 'source_url and figma_token are required' });
  }

  const { data: job, error } = await supabase
    .from('jobs')
    .insert({
      source_url,
      figma_token,
      project_id: project_id || null,
      auth_cookie: auth_cookie || null,
      excluded_routes,
      status: 'pending',
      user_id: request.user.id,
      created_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error) {
    fastify.log.error(error);
    return reply.code(500).send({ error: 'Failed to create job' });
  }

  // Fire-and-forget
  runJob(job).catch((err) => fastify.log.error({ err, job_id: job.id }, 'Unhandled job error'));

  return reply.code(202).send({ job_id: job.id, status: 'pending' });
});

fastify.get('/api/v1/jobs/:id', async (request, reply) => {
  await verifyToken(request, reply);
  if (reply.sent) return;

  const { data: job, error } = await supabase
    .from('jobs')
    .select('*')
    .eq('id', request.params.id)
    .single();

  if (error || !job) {
    return reply.code(404).send({ error: 'Job not found' });
  }

  return job;
});

// ── Job runner ─────────────────────────────────────────────────────────────────

async function runJob(job) {
  const { id, source_url, figma_token, auth_cookie, excluded_routes = [] } = job;

  const updateJob = (fields) =>
    supabase.from('jobs').update(fields).eq('id', id);

  await updateJob({ status: 'running' });

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();

    // ── 1. Crawl routes ──────────────────────────────────────────────────────
    const baseUrl = new URL(source_url);
    const visited = new Set();
    const queue = [baseUrl.pathname || '/'];
    const routes = [];

    while (queue.length > 0 && routes.length < 50) {
      const route = queue.shift();
      if (visited.has(route)) continue;
      if (excluded_routes.includes(route)) continue;
      visited.add(route);
      routes.push(route);

      try {
        const page = await context.newPage();
        await page.goto(baseUrl.origin + route, { waitUntil: 'networkidle', timeout: 30000 });

        const links = await page.$$eval('a[href]', (anchors) =>
          anchors.map((a) => a.getAttribute('href'))
        );

        for (const href of links) {
          if (!href) continue;
          try {
            let normalized;
            if (href.startsWith('http')) {
              const u = new URL(href);
              if (u.hostname !== baseUrl.hostname) continue;
              normalized = u.pathname;
            } else if (href.startsWith('/')) {
              normalized = href.split('?')[0].split('#')[0];
            } else {
              continue;
            }
            if (!visited.has(normalized) && !excluded_routes.includes(normalized)) {
              queue.push(normalized);
            }
          } catch {
            // ignore bad hrefs
          }
        }

        await page.close();
      } catch (err) {
        fastify.log.warn({ err, route }, 'Failed to crawl route');
      }
    }

    // ── 2. Screenshot each route ─────────────────────────────────────────────
    const screenshots = [];

    for (const route of routes) {
      try {
        const page = await context.newPage();

        if (auth_cookie) {
          const [name, ...rest] = auth_cookie.split('=');
          await context.addCookies([
            { name: name.trim(), value: rest.join('=').trim(), url: baseUrl.origin },
          ]);
        }

        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(baseUrl.origin + route, { waitUntil: 'networkidle', timeout: 30000 });

        const buffer = await page.screenshot({ fullPage: true, type: 'png' });
        const base64 = buffer.toString('base64');
        const height = await page.evaluate(() => document.body.scrollHeight);

        screenshots.push({ route, base64, height });
        await page.close();
      } catch (err) {
        fastify.log.warn({ err, route }, 'Failed to screenshot route');
      }
    }

    await browser.close();
    browser = null;

    if (screenshots.length === 0) {
      throw new Error('No screenshots captured');
    }

    // ── 3. Create Figma file ─────────────────────────────────────────────────
    const createFileRes = await fetch('https://api.figma.com/v1/files', {
      method: 'POST',
      headers: {
        'X-Figma-Token': figma_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'FrameSync Export' }),
    });

    if (!createFileRes.ok) {
      const body = await createFileRes.text();
      throw new Error(`Figma create file failed: ${createFileRes.status} ${body}`);
    }

    const { key: fileKey } = await createFileRes.json();

    // ── 4. Upload images & create frames ────────────────────────────────────
    const children = [];

    for (const { route, base64, height } of screenshots) {
      // Upload image
      const uploadRes = await fetch(`https://api.figma.com/v1/files/${fileKey}/images`, {
        method: 'POST',
        headers: {
          'X-Figma-Token': figma_token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ data: base64, content_type: 'image/png' }),
      });

      if (!uploadRes.ok) {
        fastify.log.warn({ route }, 'Failed to upload image to Figma');
        continue;
      }

      const { hash: imageHash } = await uploadRes.json();

      children.push({
        type: 'FRAME',
        name: route,
        x: 0,
        y: children.length * (height + 40),
        width: 1440,
        height: height || 900,
        fills: [
          {
            type: 'IMAGE',
            scaleMode: 'FILL',
            imageRef: imageHash,
          },
        ],
        children: [],
      });
    }

    // Create nodes via Figma Edit API
    const editRes = await fetch(`https://api.figma.com/v1/files/${fileKey}/nodes`, {
      method: 'POST',
      headers: {
        'X-Figma-Token': figma_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nodes: { '0:1': { document: { children } } } }),
    });

    if (!editRes.ok) {
      const body = await editRes.text();
      fastify.log.warn(`Figma node creation: ${editRes.status} ${body}`);
    }

    // ── 5. Mark complete ─────────────────────────────────────────────────────
    await updateJob({
      status: 'complete',
      figma_url: `https://figma.com/file/${fileKey}`,
      screens_captured: screenshots.length,
      completed_at: new Date().toISOString(),
    });
  } catch (err) {
    fastify.log.error({ err, job_id: id }, 'Job failed');
    if (browser) await browser.close().catch(() => {});
    await updateJob({
      status: 'error',
      error_message: err.message || String(err),
    });
  }
}

// ── Start ──────────────────────────────────────────────────────────────────────

try {
  await fastify.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`FrameSync listening on port ${PORT}`);
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
