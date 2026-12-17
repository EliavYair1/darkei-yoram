// Generate an isolated fixture in a NEW directory outside public/ and serve it on localhost.
import { readFileSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const output = process.argv[2];
if (!output) throw new Error('Supply a new directory for this offline test');
mkdirSync(output);
const html = readFileSync('public/index.html', 'utf8');
for (const [, path] of html.matchAll(/(?:href|src)="(?:\.\/|\/)?([\w-]+\.(?:css|js))(?:\?[^"]*)?"/g)) {
  copyFileSync(join('public', path), join(output, path));
}
const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; form-action 'none'; base-uri 'none'; connect-src 'none'">`;
const mock = `<script>
window.pageErrors = 0;
window.addEventListener('error', () => window.pageErrors++);
window.fetch = () => { throw Error('Network disabled'); };
if (!window.crypto.randomUUID) window.crypto.randomUUID = () => '00000000-0000-4000-8000-' + String(++window.counter).padStart(12,'0');
window.counter = 0;
</script>`;
writeFileSync(join(output, 'home.html'), html.replace('<head>', '<head>'+csp+mock));

async function exercise(frame) {
  const w = frame.contentWindow;
  const byId = id => w.document.getElementById(id);
  const check = (condition, label) => { if (!condition) throw Error(label); };
  const form = byId('join-form'), button = byId('send-contact'), message = byId('join-message');
  const status = byId('join-status'), consent = byId('visitor-whatsapp');
  const posts = [];
  let resolve;
  const submit = () => form.requestSubmit(button);
  const wait = () => new Promise((done, reject) => {
    if (!button.disabled) return done();
    const observer = new MutationObserver(() => {
      if (button.disabled) return;
      observer.disconnect();
      clearTimeout(timer);
      done();
    });
    const timer = setTimeout(() => { observer.disconnect(); reject(Error('stuck button')); }, 3000);
    observer.observe(button, {attributes:true, attributeFilter:['disabled']});
  });
  w.fetch = (path, options) => {
    check(path === '/api/contact' && options.method === 'POST' && options.redirect === 'error', 'route');
    check(Object.keys(options.headers).length === 1 && options.headers['Content-Type'] === 'application/json', 'headers');
    posts.push(JSON.parse(options.body));
    return new Promise(done => { resolve = done; });
  };
  check(!w.pageErrors && !consent.checked && button.getBoundingClientRect().width > 0, 'initialization');
  submit();
  check(!posts.length, 'required fields');
  byId('visitor-name').value = 'בדיקה מקומית';
  byId('visitor-phone').value = '050-000-0000';
  byId('visitor-email').value = 'test@example.invalid';
  byId('interest').value = 'אבות ובנים';
  byId('visitor-city').value = 'ראש העין';
  message.value = '  ';
  submit();
  check(!posts.length && status.textContent.includes('כתבו הודעה'), 'empty message');
  message.value = 'בדיקת טופס';
  submit();
  submit();
  check(posts.length === 1 && button.disabled, 'single request');
  check(!posts[0].whatsappConsent && posts[0].city === 'ראש העין' && posts[0].topic === 'אבות ובנים' && posts[0].id, 'payload');
  resolve(Response.json({ok:true}, {status:201}));
  await wait();
  submit();
  check(!button.disabled && posts.length === 1 && status.textContent.includes('הפנייה התקבלה'), 'receipt');
  consent.checked = true;
  submit();
  check(posts.length === 2 && posts[1].whatsappConsent && posts[1].id !== posts[0].id, 'opt in');
  resolve(Response.json({ok:true}));
  await wait();
  check(status.textContent.includes('הפנייה התקבלה'), 'duplicate receipt');
  for (const [reply, expected] of [
    [new Response('', {status:422}), 'בדקו שהשם'],
    [new Response('', {status:429, headers:{'Retry-After':'61'}}), '2 דקות'],
    [new Response('', {status:503}), 'לא הצלחנו'],
    [new Response('<html>Fallback</html>'), 'לא הצלחנו'],
    [Response.json({ok:true}, {status:202}), 'לא הצלחנו'],
    [Response.json({ok:false}), 'לא הצלחנו'],
    [null, 'לא הצלחנו'],
  ]) {
    message.value += '.';
    const before = posts.length;
    submit();
    resolve(reply ?? Promise.reject(new Error('offline')));
    await wait();
    check(posts.length === before+1 && !button.disabled && status.textContent.includes(expected) &&
      !status.classList.contains('contact-received'), 'error handling ' + before);
  }
  const id = posts.at(-1).id;
  submit();
  resolve(Response.json({ok:true}));
  await wait();
  check(posts.length === 10 && posts.at(-1).id === id && status.textContent.includes('הפנייה התקבלה'), 'retry');
  check(!w.pageErrors, 'script errors');
  return posts.length;
}
writeFileSync(join(output,'index.html'),`<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8">
<title>בדיקת טופס צור קשר</title>
<style>body{font:20px Arial,sans-serif;padding:2em;color:#102d43;background:#fbf8f2}iframe{border:0;position:absolute;left:-3000px}p{border-right:4px solid #bb9657;padding:.7em}</style>
<h1>דרכי יורם · בדיקת טופס צור קשר</h1>
<div>סביבת ניסיון מבודדת · כל הפניות מדומות</div>
<script>
const exercise = ${exercise};
for (const [width,height] of [[390,844],[1440,960]]) {
  const frame = document.createElement('iframe');
  const report = document.createElement('p');
  frame.width = width;
  frame.height = height;
  report.textContent = width + 'px · בודק';
  frame.onload = async () => {
    try {
      const count = await exercise(frame);
      report.textContent = width + 'px · עבר בהצלחה · ' + count + ' בקשות מדומות';
    } catch (error) {
      report.textContent = width + 'px · נכשל · ' + error.message;
    }
  };
  frame.src = 'home.html#join';
  document.body.append(report, frame);
}
</script></html>`);
