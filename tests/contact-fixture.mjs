// All credentials, contacts and provider responses in this fixture are synthetic.
// No network passthrough. Use the real Worker SQL against an in-memory SQLite database.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { submitContact } from '../worker/contact.ts';

const origin = 'https://form.example.invalid';
export const input = () => ({
  id: randomUUID(), name: 'בדיקה מקומית', phone: '050-000-0000',
  email: 'test@example.invalid', city: 'ראש העין', topic: 'אבות ובנים',
  message: 'בדיקת טופס', website: '', whatsappConsent: false,
});

export async function setup(t, options = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0002_famous_alice.sql',import.meta.url), 'utf8'));
  const DB = {
    prepare(sql) {
      const query = sqlite.prepare(sql.replace(/\?(\d+)/g, ':p$1'));
      return {bind(...args) {
        const params = sql.includes('?1') ? [Object.fromEntries(args.map((v,i)=>['p'+(i+1),v]))] : args;
        return {run: async () => query.run(...params), all: () => query.all(...params)};
      }};
    },
    async batch(queries) { return queries.map(q => ({results:q.all()})); },
  };
  const siteKey = randomBytes(32).toString('hex');
  const env = {DB, DARKEI_SITE_API_KEY:siteKey, CONTACT_RATE_SALT:'test', SUPABASE_ANON_KEY:'test'};
  const values = {
    DARKEI_SITE_API_KEY_SHA256:createHash('sha256').update(siteKey).digest('hex'),
    SUPABASE_URL:'https://db.example.invalid', SUPABASE_SERVICE_ROLE_KEY:'test',
    RESEND_API_KEY:'test', NOTIFY_EMAIL:'office@example.invalid', DARKEI_CONTACT_FROM_EMAIL:'sender@example.invalid',
    TWILIO_ACCOUNT_SID:'test', TWILIO_AUTH_TOKEN:'test', ...options.env,
  };
  const tasks = [], calls = [], unexpected = [];
  const contacts = new Map(), deliveries = new Map();
  const original = {fetch:globalThis.fetch, Deno:globalThis.Deno, EdgeRuntime:globalThis.EdgeRuntime};
  t.after(() => {
    Object.assign(globalThis,original);
    sqlite.close();
    if (unexpected.length) throw Error('Unexpected outbound call blocked in mock');
  });
  globalThis.Deno = {env:{get:key=>values[key]}};
  globalThis.EdgeRuntime = {waitUntil:promise=>tasks.push(promise)};
  let edge;
  if (options.entrypoint) {
    globalThis.Deno.serve = handler => { edge = handler; };
    await import('../supabase/functions/site-contact/index.ts');
  }
  const {handleSiteContact} = await import('../supabase/functions/_shared/site-contacts.ts?test='+randomUUID());
  const sid = 'SM' + '1'.repeat(32);
  globalThis.fetch = async (target, init = {}) => {
    const url = new URL(target);
    const {hostname,pathname,searchParams} = url;
    const method = init.method || 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({hostname,pathname,method,body});
    if (pathname === '/functions/v1/site-contact' && hostname.endsWith('.supabase.co')) {
      if (init.redirect !== 'error') {
        unexpected.push(true);
        throw Error('The Worker must not forward credentials on redirects');
      }
      if (options.upstream) return options.upstream();
      return (options.entrypoint ? edge : handleSiteContact)(new Request(url,init));
    }
    if (hostname === 'db.example.invalid') {
      const isContact = pathname === '/rest/v1/contacts';
      const table = isContact ? contacts : deliveries;
      const field = isContact ? 'id' : 'contact_id';
      if (pathname === '/rest/v1/donors') return Response.json([], {headers:{'content-range':'*/0'}});
      if (isContact || pathname === '/rest/v1/site_contact_delivery') {
        const id = searchParams.get(field)?.slice(3);
        if (method === 'POST' && new Headers(init.headers).get('Prefer')?.includes('ignore-duplicates')) {
          if (table.has(body[field])) return Response.json([]);
          table.set(body[field], {...body});
          return Response.json([body], {status:201});
        }
        if (method === 'GET') return Response.json(id ? [table.get(id)].filter(Boolean) : [...table.values()]);
        if (method === 'PATCH' && table.has(id)) {
          Object.assign(table.get(id),body);
          return new Response(null,{status:204});
        }
      }
    }
    if (hostname === 'api.resend.com') {
      if (method === 'POST') return Response.json({id:randomUUID()});
      return Response.json({last_event:'delivered'});
    }
    if (hostname === 'content.twilio.com') return Response.json({whatsapp:{status:options.approval || 'approved'}});
    if (hostname === 'api.twilio.com') {
      return Response.json({sid,status:method === 'POST' ? 'queued' : 'delivered'});
    }
    if (hostname === 'graph.facebook.com' && options.meta) return options.meta(url,init);
    unexpected.push(true);
    throw Error('Blocked');
  };
  const forward = async request => {
    const result = await submitContact(request, env);
    const done = await Promise.all(tasks.splice(0));
    if (done.flat().some(r => r.status === 'rejected')) throw Error('Background operation failed');
    return result;
  };
  const send = (data, from=origin) => forward(new Request(origin+'/api/contact',{
    method:'POST', headers:{Origin:from,'Content-Type':'application/json'}, body:JSON.stringify(data),
  }));
  const view = (query, auth=true) => handleSiteContact(new Request(origin+'/?'+query,{
    headers:auth ? {'X-Darkei-Site-Key':siteKey} : {},
  }));
  const count = (host,method) => calls.filter(c=>c.hostname===host && (!method || c.method===method)).length;
  return {send,forward,view,count,contacts,deliveries,calls,edge};
}
