// Sends one build job to a running editor, without the page: the service nfgames.code-model/model, action build, as
// step 3's button will call it. For the first real build by hand, before the page has the button.
//
//   node scripts/send-build.mjs --draft <name> --length <metres> [--url http://127.0.0.1:8793/] [--replace]
//
// The draft's views must be approved, the img2threejs folder set in Settings and an agent watching the inbox: the
// service says what is missing. Prints the job's id. This spends your agent's tokens once a session takes the job.
const args = process.argv.slice(2), flag = (k) => { const i = args.indexOf(`--${k}`); return i < 0 ? undefined : args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : true; };
const die = (text, code = 1) => { console.error(`send-build: ${text}`); process.exit(code); };
const draft = flag('draft'), length = Number(flag('length')), origin = new URL(typeof flag('url') === 'string' ? flag('url') : 'http://127.0.0.1:8793/').origin;
if (typeof draft !== 'string' || !(length > 0)) die('usage: node scripts/send-build.mjs --draft <name> --length <metres> [--url <editor>] [--replace]', 2);
const call = async (action, input) => {
  let r; try { r = await fetch(`${origin}/api/services/call`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'nfgames.code-model/model', action, input, confirmed: true }) }); } catch (e) { die(`no editor answers at ${origin} (${e.cause?.code || e.message})`); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) die(body.error || `the editor answered ${r.status}`);
  return body.result;
};
const status = await call('status', {});
for (const c of status.checks) console.error(`  ${c.ok ? '✓' : '✕'} ${c.text}${c.ok ? '' : ` ${c.help}`}`);
const { job } = await call('build', { draft, length, replace: flag('replace') === true });
console.log(job);
