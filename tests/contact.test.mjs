import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { setup, input } from './contact-fixture.mjs';

test('homepage parses and uses one same-origin POST without an embedded credential', () => {
  const js = readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
  new Script(js);
  const form = js.slice(js.indexOf("$('#join-form').addEventListener"), js.indexOf("contactTopic.addEventListener"));
  assert.equal(form.match(/\bfetch\(/g)?.length,1);
  assert.match(form,/fetch\('\/api\/contact'/);
  assert.ok(!/Authorization|X-Darkei-Site-Key|apikey|eyJ[\w-]+\./i.test(form));
});
test('one stored contact, both emails, no WhatsApp without explicit consent', async t => {
  const f = await setup(t);
  const data = input();
  const r = await f.send(data);
  assert.equal(r.status,201);
  assert.deepEqual(await r.json(),{ok:true});
  assert.equal(f.contacts.size,1);
  const contact = f.contacts.get(data.id);
  assert.equal(contact.full_name,data.name);
  assert.equal(contact.phone,'0500000000');
  assert.equal(contact.city,data.city);
  assert.equal(contact.notes,'נושא: אבות ובנים\nבדיקת טופס');
  assert.equal(contact.source_detail,'אתר דרכי יורם · טופס באתר');
  assert.equal(contact.wants_updates,false);
  assert.deepEqual(f.calls.filter(c=>c.hostname==='api.resend.com').map(c=>c.body.to[0]).sort(),
    ['office@example.invalid',data.email]);
  assert.equal(f.deliveries.get(data.id).whatsapp_status,'skipped');
  assert.equal(f.count('api.twilio.com')+f.count('content.twilio.com')+f.count('graph.facebook.com'),0);
});
test('opt-in keeps Twilio as default, localizes the phone and verifies historic receipts',async t=>{
  const f=await setup(t), data={...input(),whatsappConsent:true};
  assert.equal((await f.send(data)).status,201);
  assert.equal(f.count('api.twilio.com','POST'),1);
  assert.equal(f.calls.find(c=>c.hostname==='api.twilio.com').body.get('To'),'whatsapp:+972500000000');
  assert.equal(f.deliveries.get(data.id).whatsapp_status,'accepted');
  const res=await f.view('view=deliveries&verify='+data.id);
  assert.equal((await res.json()).template,'approved');
  assert.equal(f.deliveries.get(data.id).whatsapp_status,'delivered');
  assert.equal(f.deliveries.get(data.id).email_status,'delivered');
  assert.equal(f.count('graph.facebook.com'),0);
});
test('replays are harmless even if a reply is lost, changed payload conflicts',async t=>{
  const f=await setup(t), data={...input(),whatsappConsent:true};
  const results=await Promise.all([f.send(data),f.send(data)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);
  assert.equal((await f.send(data)).status,200);
  assert.equal((await f.send({...data,message:'שונה'})).status,409);
  assert.equal(f.deliveries.size,1);
  assert.equal(f.count('api.resend.com'),2);
  assert.equal(f.count('api.twilio.com','POST'),1);
});
test('validation, origin and spam checks reject submissions before forwarding',async t=>{
  const f=await setup(t);
  for (const bad of [{name:''},{message:''},{email:'invalid'},{phone:'50'},{topic:'unknown'}]) {
    assert.equal((await f.send({...input(),...bad})).status,422);
  }
  assert.equal((await f.send(input(),'https://other.example.invalid')).status,403);
  assert.equal((await f.send({...input(),website:'bot'})).status,400);
  assert.equal(f.calls.length,0);
});
test('three submissions per phone per hour, retry window and replay',async t=>{
  const f=await setup(t), data=input();
  for (const item of [data,input(),input()]) assert.equal((await f.send(item)).status,201);
  const r=await f.send(input());
  assert.equal(r.status,429);
  assert.ok(Number(r.headers.get('Retry-After'))>0);
  assert.equal((await f.send(data)).status,200);
  assert.equal(f.contacts.size,3);
});
test('no admin access without the site key, unchanged donor response shape',async t=>{
  const f=await setup(t);
  assert.equal((await f.view('view=donors',false)).status,403);
  assert.equal((await f.view('view=deliveries',false)).status,403);
  assert.equal(f.calls.length,0);
  assert.deepEqual(await (await f.view('view=donors')).json(),{rows:[],total:0});
});
test('unapproved Twilio template skips dispatch but preserves email and contact',async t=>{
  const f=await setup(t,{approval:'pending'}), data={...input(),whatsappConsent:true};
  assert.equal((await f.send(data)).status,201);
  assert.equal(f.deliveries.get(data.id).whatsapp_status,'template_pending');
  assert.equal(f.count('api.twilio.com'),0);
  assert.equal(f.count('api.resend.com'),2);
});
test('malformed success and outages never become cached receipts',async t=>{
  const replies=[new Response('<html>'),Response.json({ok:false}),Response.json({ok:true},{status:202}),
    new Response(null,{status:503}),Response.json({ok:true},{status:201})];
  const f=await setup(t,{upstream:()=>replies.shift()}), data=input();
  for (const status of [503,503,503,503,201,200]) assert.equal((await f.send(data)).status,status);
  assert.equal(replies.length,0);
});
test('public Edge entrypoint rejects GET and unsigned direct submissions', async t => {
  const f = await setup(t, {entrypoint:true});
  const url = 'https://edge.example.invalid/?view=donors';
  assert.equal((await f.edge(new Request(url))).status,405);
  assert.equal((await f.edge(new Request(url,{method:'POST',body:'{}'}))).status,403);
  assert.equal(f.calls.length,0);
  assert.equal((await f.send(input())).status,201);
});
test('browser payload validation precedes storage and dispatch', async t => {
  const f = await setup(t);
  const origin = 'https://form.example.invalid';
  for (const [method, type, body, code] of [
    ['GET','application/json',undefined,405], ['POST','text/plain','{}',415],
    ['POST','application/json','{',400], ['POST','application/json','א'.repeat(4097),413],
  ]) {
    const request = new Request(origin+'/api/contact',{method,headers:{Origin:origin,'Content-Type':type},body});
    assert.equal((await f.forward(request)).status,code);
  }
  assert.equal(f.calls.length,0);
});
