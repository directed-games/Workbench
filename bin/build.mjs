#!/usr/bin/env node
// build <command> --project <dir> <job id> ...   A build job, for the session that carries it out (a job whose kind is
// "build": make a draft's model in code; see skills/model-review/SKILL.md). The editor checks, saves and scores the
// model here: the session never judges its own result, and never writes status.json itself for a build job.
//
//   build.mjs start  --project <dir> <job id>                                  take the job: working
//   build.mjs status --project <dir> <job id> [--step <text>] [--state working|needs-input] [--question <text>]
//                                                                              where you are (the page shows it), or a question for the user
//   build.mjs finish --project <dir> <job id> --glb <file> [--source <file>]... [--summary <text>]
//                                                                              hand over the model: its size and origin are checked, it is saved as
//                                                                              models/<name>/<name>.glb with its references and its source, and scored
//   build.mjs fail   --project <dir> <job id> --summary <why>                   give the job up
//
// Each prints the job's status as JSON. A refusal is "build: <why>" on stderr with exit 1 (2 for a command that cannot be read).
// A job the user stopped refuses status and finish: stop working on it.
import { loadProject } from '../src/project.mjs';
import { createMatcher } from '../src/match.mjs';
import { buildStatus, failBuild, finishBuild, startBuild } from '../src/builds.mjs';

const args = process.argv.slice(2), command = args.shift();
const flags = {}, rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) { const k = args[i].slice(2), v = args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[++i] : true; (flags[k] ||= []).push(v); } else rest.push(args[i]);
}
const one = (k) => (flags[k] ? flags[k][flags[k].length - 1] : undefined);
const text = (k) => (typeof one(k) === 'string' ? one(k) : undefined);
const out = (o) => console.log(JSON.stringify(o, null, 2));
const die = (why, code = 1) => { console.error(`build: ${why}`); process.exit(code); };
if (!['start', 'status', 'finish', 'fail'].includes(command)) die('commands: start, status, finish, fail (see the top of bin/build.mjs)', 2);
const id = rest[0];
if (!id) die(`${command} needs a job id`, 2);
if (command === 'finish' && !text('glb')) die('finish needs --glb <the exported model>', 2);
const sources = (flags.source || []).filter((v) => typeof v === 'string');
let project; try { project = await loadProject({ root: text('project') || process.cwd(), config: text('config') }); } catch (e) { die(e.message); }
try {
  if (command === 'start') out(startBuild(project, id));
  else if (command === 'status') out(buildStatus(project, id, { state: text('state') || 'working', step: text('step'), question: text('question') || '' }));
  else if (command === 'fail') out(failBuild(project, id, { summary: text('summary') || '' }));
  else out(await finishBuild(project, id, { glb: text('glb'), sources, summary: text('summary') || '', matcher: createMatcher(project), onProgress: ({ done, total, text: t }) => process.stderr.write(`  ${done}/${total} ${t}\n`) }));
} catch (e) { die(e.message); }
