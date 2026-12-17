// Execute the site's actual submit listener with a small in-memory DOM and network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { setup, input } from './contact-fixture.mjs';

const origin = 'https://form.example.invalid';
const html = readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const js = readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const form = js.slice(js.indexOf('const contactTopic ='),js.indexOf("$$('[data-interest]"));
function client(fetch) {
  const nodes = new Map();
  const $ = selector => {
    if (!nodes.has(selector)) {
      assert.ok(html.includes('id="'+selector.slice(1)+'"'), 'missing '+selector);
      const classes = new Set();
      nodes.set(selector,{
        value:'',checked:false,disabled:false,textContent:'',events:{},
        classList:{add:s=>classes.add(s),remove:s=>classes.delete(s),contains:s=>classes.has(s)},
        focus(){this.focused=true;},
        addEventListener(event,fn){this.events[event]=fn;},
      });
    }
    return nodes.get(selector);
  };
  runInNewContext(form,{$,crypto:{randomUUID},fetch});
  const {name,email,phone,city,message,topic} = input();
  for (const [id,value] of Object.entries({'visitor-name':name,'visitor-email':email,
    'visitor-phone':phone,'visitor-city':city,'join-message':message,interest:topic})) {
    $('#'+id).value=value;
  }
  const submit = () => $('#join-form').events.submit({preventDefault(){}});
  return {submit, $, status:$('#join-status'), button:$('#send-contact')};
}

test('form → Worker → Edge → mock providers: lost reply and retry store and dispatch once', async t => {
  const f = await setup(t,{entrypoint:true});
  const posts = [];
  const c = client(async (path,options) => {
    assert.equal(path,'/api/contact');
    assert.equal(options.method,'POST');
    assert.equal(options.redirect,'error');
    assert.deepEqual(Object.keys(options.headers),['Content-Type']);
    const headers = new Headers(options.headers);
    headers.set('Origin',origin);
    const reply = await f.forward(new Request(origin+path,{...options,headers}));
    posts.push({id:JSON.parse(options.body).id,status:reply.status});
    if (posts.length===1) throw Error('Response lost after commit');
    return reply;
  });
  c.$('#visitor-whatsapp').checked = true;
  const first = c.submit();
  assert.ok(c.button.disabled);
  await c.submit(); // second click while in flight
  await first;
  assert.equal(posts.length,1);
  assert.equal(c.button.disabled,false);
  assert.match(c.status.textContent,/לא הצלחנו/);
  await c.submit();
  assert.match(c.status.textContent,/הפנייה התקבלה/);
  await c.submit(); // already confirmed
  assert.deepEqual(posts.map(p=>p.status),[201,200]);
  assert.equal(posts[0].id,posts[1].id);
  assert.equal(f.contacts.size,1);
  assert.equal(f.deliveries.size,1);
  assert.equal(f.count('api.resend.com','POST'),2);
  assert.equal(f.count('api.twilio.com','POST'),1);
  assert.equal(f.deliveries.get(posts[0].id).whatsapp_status,'accepted');
  c.$('#visitor-whatsapp').checked = false;
  c.$('#join-message').value='בדיקה נוספת';
  await c.submit();
  assert.notEqual(posts[2].id,posts[0].id);
  assert.equal(f.contacts.size,2);
  assert.equal(f.contacts.get(posts[2].id).city,'ראש העין');
  assert.equal(f.deliveries.get(posts[2].id).whatsapp_status,'skipped');
  assert.equal(f.count('api.twilio.com','POST'),1);
});
test('invalid, throttled or missing receipts never display success and allow a retry', async () => {
  const replies = [
    [new Response('',{status:422}),/בדקו שהשם/],
    [new Response('',{status:429,headers:{'Retry-After':'61'}}),/2 דקות/],
    [new Response('',{status:429}),/מאוחר יותר/],
    [new Response('<html>fallback</html>'),/לא הצלחנו/],
    [Response.json({ok:false}),/לא הצלחנו/],
    [Response.json({ok:true},{status:202}),/לא הצלחנו/],
    [new Response('',{status:503}),/לא הצלחנו/],
  ];
  let i=0;
  const c=client(async()=>replies[i++][0]);
  for(const [,expected] of replies){
    await c.submit();
    assert.match(c.status.textContent,expected);
    assert.equal(c.status.classList.contains('contact-received'),false);
    assert.equal(c.button.disabled,false);
  }
  assert.equal(i,replies.length);
});
test('empty message is stopped before any network call', async () => {
  let count=0;
  const c=client(async()=>{count++;});
  c.$('#join-message').value='   ';
  await c.submit();
  assert.equal(count,0);
  assert.equal(c.$('#join-message').focused,true);
  assert.match(c.status.textContent,/כתבו הודעה/);
});
